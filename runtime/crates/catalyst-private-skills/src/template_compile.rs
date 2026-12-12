//! Fixed deterministic PPT template entrypoint, using the same authorized private
//! payload and cancellable process tree as other document operations. No model.
use crate::session::OperationLease;
use crate::{MaterializeRequest, PrivateSkillMaterializer, PrivateSkillProvider};
use catalyst_document_runtime::{
    CancellationFuture, ProcessCancellation, ProcessRequest, ProcessRunner, SystemProcessRunner,
};
use std::{collections::BTreeMap, path::Path, sync::Arc, time::Duration};

pub struct TemplateCompiler {
    provider: Arc<PrivateSkillProvider>,
    materializer: PrivateSkillMaterializer,
    admission: tokio::sync::Semaphore,
}

impl std::fmt::Debug for TemplateCompiler {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TemplateCompiler").finish_non_exhaustive()
    }
}

impl TemplateCompiler {
    pub fn new(
        provider: Arc<PrivateSkillProvider>,
        temp_root: std::path::PathBuf,
    ) -> Result<Self, crate::MaterializeError> {
        Ok(Self {
            materializer: PrivateSkillMaterializer::new(Arc::clone(&provider), temp_root)?,
            provider,
            admission: tokio::sync::Semaphore::new(1),
        })
    }

    /// Paths come from the trusted Local Backend, never directly from a model.
    /// Output must be an absent child of an existing canonical workspace.
    pub async fn compile(
        &self,
        version: &str,
        source: &Path,
        output: &Path,
        authorize_account: impl std::future::Future<Output = bool> + Send,
    ) -> Result<(), &'static str> {
        let _permit = self
            .admission
            .try_acquire()
            .map_err(|_| "template_compiler_busy")?;
        let lease = self
            .provider
            .acquire_operation()
            .map_err(|_| "template_compile_unavailable")?;
        let authorized = tokio::select! {
            result = tokio::time::timeout(Duration::from_secs(15), authorize_account) => result.unwrap_or(false),
            _ = lease.cancelled() => false,
        };
        if !authorized {
            return Err("template_compile_account_changed");
        }
        self.provider
            .entry_for_runtime_package("catalyst-ppt-pro")
            .filter(|entry| entry.version == version)
            .ok_or("template_compile_release_invalid")?;
        let python = std::env::var_os("CATALYST_PYTHON_PATH")
            .map(std::path::PathBuf::from)
            .filter(|path| path.is_absolute() && path.is_file())
            .ok_or("template_compile_python_unavailable")?;
        let source = source
            .canonicalize()
            .map_err(|_| "template_compile_input_invalid")?;
        let parent = output.parent().ok_or("template_compile_output_invalid")?;
        let parent = parent
            .canonicalize()
            .map_err(|_| "template_compile_output_invalid")?;
        if output.file_name() != Some(std::ffi::OsStr::new("frame-pack"))
            || output.exists()
            || output.symlink_metadata().is_ok()
        {
            return Err("template_compile_output_invalid");
        }
        let output = parent.join("frame-pack");
        let inventory = parent.join("inventory");
        let materialized = self
            .materializer
            .materialize(MaterializeRequest {
                package: "catalyst-ppt-pro".to_owned(),
            })
            .await
            .map_err(|_| "template_compile_unavailable")?;
        let cleanup = MaterializedCleanup {
            materializer: &self.materializer,
            root: Some(materialized.cleanup_root().to_owned()),
        };
        let entrypoint = materialized
            .root
            .join("scripts/presentation_engine/template_frame_compile.py");
        let result = SystemProcessRunner
            .run_cancellable(
                ProcessRequest {
                    executable: python,
                    args: vec![
                        "-B".into(),
                        entrypoint.into_os_string(),
                        "auto".into(),
                        source.into_os_string(),
                        "--inventory".into(),
                        inventory.into_os_string(),
                        "-o".into(),
                        output.into_os_string(),
                    ],
                    cwd: parent,
                    env: BTreeMap::from([("PYTHONNOUSERSITE".into(), "1".into())]),
                    timeout: Duration::from_secs(135),
                },
                &LeaseCancellation(&lease),
            )
            .await;
        // Always remove decrypted material before releasing the account operation.
        cleanup.finish()?;
        let result = result.map_err(|_| "template_compile_failed")?;
        if !result.success {
            return Err("template_compile_failed");
        }
        let report: serde_json::Value = serde_json::from_slice(&result.stdout)
            .map_err(|_| "template_compile_output_invalid")?;
        if report["status"] != "compiled" {
            return Err("template_compile_output_invalid");
        }
        Ok(())
    }
}

struct MaterializedCleanup<'a> {
    materializer: &'a PrivateSkillMaterializer,
    root: Option<std::path::PathBuf>,
}
impl MaterializedCleanup<'_> {
    fn finish(mut self) -> Result<(), &'static str> {
        if let Some(root) = self.root.as_ref() {
            self.materializer
                .cleanup_root(root)
                .map_err(|_| "template_compile_cleanup_failed")?;
        }
        self.root = None;
        Ok(())
    }
}
impl Drop for MaterializedCleanup<'_> {
    fn drop(&mut self) {
        if let Some(root) = &self.root {
            let _ = self.materializer.cleanup_root(root);
        }
    }
}

struct LeaseCancellation<'a>(&'a OperationLease);
impl ProcessCancellation for LeaseCancellation<'_> {
    fn is_cancelled(&self) -> bool {
        self.0.is_closing()
    }
    fn cancelled(&self) -> CancellationFuture<'_> {
        Box::pin(self.0.cancelled())
    }
}

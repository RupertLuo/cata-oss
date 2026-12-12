use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fmt;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::Mutex;

use crate::DocumentRuntimeCode;
use crate::DocumentRuntimeError;
use crate::DocumentRuntimePaths;
use crate::ProcessCancellation;
use crate::ProcessRequest;
use crate::ProcessResult;
use crate::ProcessRunner;
use crate::SystemProcessRunner;

const PREFLIGHT_TIMEOUT: Duration = Duration::from_secs(60);
const PREFLIGHT_ATTEMPTS: usize = 2;
const MAX_RENDERER_OUTPUT_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug)]
pub struct DocumentExecutionRequest {
    pub entrypoint: PathBuf,
    pub working_directory: PathBuf,
    pub arguments: Vec<OsString>,
    pub timeout: Duration,
}

#[derive(Debug)]
pub struct DocumentExecutionResult {
    pub renderer_result: serde_json::Value,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DocumentRuntimeReadiness {
    Ready,
    Missing,
    Invalid,
    Unsupported,
}

#[derive(Clone)]
pub struct DocumentRuntimeService {
    root: PathBuf,
    runner: Arc<dyn ProcessRunner>,
    state: Arc<Mutex<PreflightState>>,
}

impl fmt::Debug for DocumentRuntimeService {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("DocumentRuntimeService")
            .field("root", &"[DOCUMENT RUNTIME]")
            .finish_non_exhaustive()
    }
}

#[derive(Debug)]
enum PreflightState {
    Pending,
    Ready(DocumentRuntimePaths),
}

impl DocumentRuntimeService {
    pub fn new(root: PathBuf) -> Self {
        Self::with_runner(root, Arc::new(SystemProcessRunner))
    }

    pub fn with_runner(root: PathBuf, runner: Arc<dyn ProcessRunner>) -> Self {
        Self {
            root,
            runner,
            state: Arc::new(Mutex::new(PreflightState::Pending)),
        }
    }

    pub async fn readiness(&self) -> DocumentRuntimeReadiness {
        if !target_is_supported() {
            return DocumentRuntimeReadiness::Unsupported;
        }
        if !self.root.join("runtime-manifest.json").is_file() {
            return DocumentRuntimeReadiness::Missing;
        }
        match self.ready_paths(None).await {
            Ok(_) => DocumentRuntimeReadiness::Ready,
            Err(_) => DocumentRuntimeReadiness::Invalid,
        }
    }

    pub async fn execute(
        &self,
        request: DocumentExecutionRequest,
    ) -> Result<DocumentExecutionResult, DocumentRuntimeError> {
        self.execute_inner(request, None).await
    }

    pub async fn execute_cancellable(
        &self,
        request: DocumentExecutionRequest,
        cancellation: &dyn ProcessCancellation,
    ) -> Result<DocumentExecutionResult, DocumentRuntimeError> {
        self.execute_inner(request, Some(cancellation)).await
    }

    async fn execute_inner(
        &self,
        request: DocumentExecutionRequest,
        cancellation: Option<&dyn ProcessCancellation>,
    ) -> Result<DocumentExecutionResult, DocumentRuntimeError> {
        let paths = self.ready_paths(cancellation).await?;
        if cancellation.is_some_and(ProcessCancellation::is_cancelled) {
            return Err(DocumentRuntimeError::new(
                DocumentRuntimeCode::DocumentRenderFailed,
            ));
        }
        if !request.entrypoint.is_file() || !request.working_directory.is_dir() {
            return Err(DocumentRuntimeError::new(
                DocumentRuntimeCode::DocumentRenderFailed,
            ));
        }

        let mut arguments = Vec::with_capacity(request.arguments.len() + 3);
        arguments.push(node_entrypoint_argument(request.entrypoint));
        arguments.extend(request.arguments);
        arguments.push(OsString::from("--pandoc"));
        arguments.push(paths.pandoc_exe().as_os_str().to_owned());
        let process = ProcessRequest {
            executable: paths.node_exe().to_path_buf(),
            args: arguments,
            cwd: request.working_directory,
            env: BTreeMap::new(),
            timeout: request.timeout,
        };
        let result = match cancellation {
            Some(cancellation) => self.runner.run_cancellable(process, cancellation).await?,
            None => self.runner.run(process).await?,
        };
        if !result.success {
            return Err(match structured_renderer_code(&result.stderr) {
                Some((renderer_code, renderer_message)) => {
                    DocumentRuntimeError::with_renderer_code(
                        DocumentRuntimeCode::DocumentRenderFailed,
                        renderer_code,
                        renderer_message,
                    )
                }
                None => DocumentRuntimeError::new(DocumentRuntimeCode::DocumentRenderFailed),
            });
        }
        if result.stdout.len() > MAX_RENDERER_OUTPUT_BYTES {
            return Err(DocumentRuntimeError::new(
                DocumentRuntimeCode::DocumentRenderValidationFailed,
            ));
        }
        let renderer_result = serde_json::from_slice(&result.stdout).map_err(|_| {
            DocumentRuntimeError::new(DocumentRuntimeCode::DocumentRenderValidationFailed)
        })?;
        Ok(DocumentExecutionResult { renderer_result })
    }

    async fn ready_paths(
        &self,
        cancellation: Option<&dyn ProcessCancellation>,
    ) -> Result<DocumentRuntimePaths, DocumentRuntimeError> {
        let mut state = self.state.lock().await;
        match &*state {
            PreflightState::Ready(paths) => return Ok(paths.clone()),
            PreflightState::Pending => {}
        }

        let paths = DocumentRuntimePaths::load(&self.root)?;
        let mut last_error = None;
        for _ in 0..PREFLIGHT_ATTEMPTS {
            match self.preflight(paths.clone(), cancellation).await {
                Ok(paths) => {
                    *state = PreflightState::Ready(paths.clone());
                    return Ok(paths);
                }
                Err(error) => {
                    if cancellation.is_some_and(ProcessCancellation::is_cancelled) {
                        return Err(error);
                    }
                    last_error = Some(error);
                }
            }
        }
        Err(last_error.expect("preflight attempts must be non-zero"))
    }

    async fn preflight(
        &self,
        paths: DocumentRuntimePaths,
        cancellation: Option<&dyn ProcessCancellation>,
    ) -> Result<DocumentRuntimePaths, DocumentRuntimeError> {
        let node_version = self
            .preflight_command(
                paths.node_exe().to_path_buf(),
                vec![OsString::from("--version")],
                paths.root().to_path_buf(),
                BTreeMap::new(),
                DocumentRuntimeCode::NodeRuntimeInvalid,
                cancellation,
            )
            .await?;
        if String::from_utf8_lossy(&node_version.stdout).trim()
            != format!("v{}", paths.node_version())
        {
            return Err(DocumentRuntimeError::new(
                DocumentRuntimeCode::NodeRuntimeInvalid,
            ));
        }
        let pandoc_version = self
            .preflight_command(
                paths.pandoc_exe().to_path_buf(),
                vec![OsString::from("--version")],
                paths.root().to_path_buf(),
                BTreeMap::new(),
                DocumentRuntimeCode::PandocRuntimeInvalid,
                cancellation,
            )
            .await?;
        if String::from_utf8_lossy(&pandoc_version.stdout)
            .lines()
            .next()
            .map(str::trim)
            != Some(format!("pandoc {}", paths.pandoc_version()).as_str())
        {
            return Err(DocumentRuntimeError::new(
                DocumentRuntimeCode::PandocRuntimeInvalid,
            ));
        }
        Ok(paths)
    }

    async fn preflight_command(
        &self,
        executable: PathBuf,
        args: Vec<OsString>,
        cwd: PathBuf,
        env: BTreeMap<String, String>,
        failure_code: DocumentRuntimeCode,
        cancellation: Option<&dyn ProcessCancellation>,
    ) -> Result<ProcessResult, DocumentRuntimeError> {
        let request = ProcessRequest {
            executable,
            args,
            cwd,
            env,
            timeout: PREFLIGHT_TIMEOUT,
        };
        let result = match cancellation {
            Some(cancellation) => self.runner.run_cancellable(request, cancellation).await,
            None => self.runner.run(request).await,
        };
        match result {
            Ok(result) if result.success => Ok(result),
            Ok(_) | Err(_) => Err(DocumentRuntimeError::new(failure_code)),
        }
    }
}

const fn target_is_supported() -> bool {
    cfg!(all(target_os = "windows", target_arch = "x86_64"))
        || cfg!(all(
            target_os = "macos",
            any(target_arch = "aarch64", target_arch = "x86_64")
        ))
}

fn structured_renderer_code(stderr: &[u8]) -> Option<(String, Option<String>)> {
    let value: serde_json::Value = serde_json::from_slice(stderr).ok()?;
    if value.get("status")?.as_str()? != "failure" {
        return None;
    }
    let error = value.get("errors")?.as_array()?.first()?;
    let code = error.get("code")?.as_str()?;
    let mut bytes = code.bytes();
    if code.len() > 64 || !bytes.next().is_some_and(|byte| byte.is_ascii_uppercase()) {
        return None;
    }
    if !bytes.all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_') {
        return None;
    }
    // Renderer messages can contain decrypted private paths or document
    // contents. Only the stable, validated code crosses the runtime boundary.
    Some((code.to_string(), None))
}

#[cfg(windows)]
fn node_entrypoint_argument(path: PathBuf) -> OsString {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::ffi::OsStringExt;

    const VERBATIM_PREFIX: &[u16] = &[b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
    const VERBATIM_UNC_PREFIX: &[u16] = &[
        b'\\' as u16,
        b'\\' as u16,
        b'?' as u16,
        b'\\' as u16,
        b'U' as u16,
        b'N' as u16,
        b'C' as u16,
        b'\\' as u16,
    ];
    let wide = path.as_os_str().encode_wide().collect::<Vec<_>>();
    if wide.starts_with(VERBATIM_UNC_PREFIX) {
        let mut normalized = vec![b'\\' as u16, b'\\' as u16];
        normalized.extend_from_slice(&wide[VERBATIM_UNC_PREFIX.len()..]);
        return OsString::from_wide(&normalized);
    }
    if wide.starts_with(VERBATIM_PREFIX)
        && wide.get(VERBATIM_PREFIX.len() + 1) == Some(&(b':' as u16))
    {
        return OsString::from_wide(&wide[VERBATIM_PREFIX.len()..]);
    }
    path.into_os_string()
}

#[cfg(not(windows))]
fn node_entrypoint_argument(path: PathBuf) -> OsString {
    path.into_os_string()
}

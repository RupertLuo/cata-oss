//! App Server composition: shared Runtime services, native extensions and RPC registration.

use std::sync::Arc;

use crate::turn_context_extension::{NativeThreadActivityRegistry, ThreadActivityRuntimeExtension};
use catalyst_runtime::bootstrap::product_runtime::ProductRuntime;
use catalyst_runtime::error::CatalystError;
use catalyst_runtime::error::MODEL_UNAVAILABLE;
use catalyst_runtime::model_tasks::background_usage::{
    BackgroundUsageDraft, BackgroundUsageRecordError, BackgroundUsageRecorder,
};
use catalyst_runtime::model_tasks::schedule_parsing_service::CatalystScheduleParser;
use catalyst_runtime::model_tasks::title_generation_service::CatalystTitleGenerator;
use codex_app_server::AppServerProcessOverrides;
use codex_core::ThreadManagerRuntimeOptions;

#[derive(Debug, Default)]
struct NoopBackgroundUsageRecorder;

impl BackgroundUsageRecorder for NoopBackgroundUsageRecorder {
    fn record(&self, _draft: BackgroundUsageDraft) -> Result<(), BackgroundUsageRecordError> {
        Ok(())
    }
}

pub fn process_overrides(
    runtime: &ProductRuntime,
    workspace_path: impl AsRef<std::path::Path>,
) -> Result<AppServerProcessOverrides, CatalystError> {
    let catalog = runtime.catalog.clone().ok_or_else(|| {
        CatalystError::new(
            MODEL_UNAVAILABLE,
            "The Catalyst model catalog is unavailable.",
            Some("Enable at least one production provider adapter.".to_string()),
        )
    })?;
    let workspace_path = workspace_path.as_ref().to_path_buf();
    let thread_activity = Arc::new(NativeThreadActivityRegistry::default());
    let thread_activity_extension = Arc::new(ThreadActivityRuntimeExtension::new(Arc::clone(
        &thread_activity,
    )));
    let mut thread_options = ThreadManagerRuntimeOptions::default()
        .with_required_base_instructions(runtime.base_instructions.to_string())
        .with_http_transport(runtime.http_transport.clone())
        .with_model_catalog(catalog)
        .with_skill_provider(runtime.private_skill_source.clone())
        .with_runtime_extension(runtime.private_skills_extension.clone())
        .with_runtime_extension(runtime.search_extension.clone());
    let task_data_sources_enabled = false;
    for (model, policy) in runtime.model_runtime_policies.clone() {
        thread_options = thread_options.with_model_runtime_policy(model, policy);
    }
    if let Some(browser_extension) = &runtime.browser_extension {
        thread_options = thread_options.with_runtime_extension(browser_extension.clone());
    }
    let usage_recorder: Arc<dyn BackgroundUsageRecorder> =
        Arc::new(NoopBackgroundUsageRecorder);
    let schedule_parser = CatalystScheduleParser::with_usage_recorder(
        runtime.http_transport.clone(),
        runtime.schedule_text_model.clone(),
        runtime.schedule_vision_model.clone(),
        usage_recorder.clone(),
    );
    let structured_analyzer =
        catalyst_runtime::model_tasks::structured_analysis::CatalystStructuredAnalyzer::new(
            runtime.http_transport.clone(),
            usage_recorder.clone(),
        );
    let workspace = super::workspace::WorkspaceResources::open(&workspace_path, thread_activity)
        .map_err(|error| {
            CatalystError::new(
                "desktop_workspace_unavailable",
                format!("Catalyst workspace storage could not be opened: {error}"),
                Some("Check the Catalyst application data directory.".to_string()),
            )
        })?;
    let artifact_root = workspace_path
        .parent()
        .unwrap_or_else(|| std::path::Path::new("."))
        .join("artifacts");
    let artifact_capture =
        super::artifacts::build_artifact_capture(workspace.database(), artifact_root);
    let thread_options = thread_options
        .with_runtime_extension(Arc::new(artifact_capture))
        .with_runtime_extension(thread_activity_extension)
        .with_title_generator(Arc::new(CatalystTitleGenerator::with_usage_recorder(
            runtime.http_transport.clone(),
            runtime.title_model.clone(),
            usage_recorder,
        )));
    let rpc = {
        let managed_config_enabled = false;
        super::rpc_extension::build_rpc_extension(
            runtime.control_service.clone(),
            runtime.auth_client.clone(),
            runtime.managed_credentials.clone(),
            managed_config_enabled,
            runtime.private_skill_provider.clone(),
            runtime.private_skill_readiness.clone(),
            runtime.session_manager.clone(),
            runtime.document_runtime.clone(),
            schedule_parser,
            structured_analyzer,
            workspace,
            task_data_sources_enabled,
            true,
        )
    };

    Ok(AppServerProcessOverrides::default()
        .with_thread_manager_options(thread_options)
        .with_rpc_extension(Arc::new(rpc)))
}

//! Adapts host-owned completion facts to bounded immutable output capture.
use crate::application::artifacts::completed_output_capture::{
    CompletedOutputCapture, MAX_OUTPUT_BYTES,
};
use codex_core::config::Config;
use codex_extension_api::{
    ExtensionData, ExtensionFuture, ExtensionMetrics, ExtensionRegistryBuilder, RuntimeExtension,
    TurnInputContext, TurnInputContributor, TurnLifecycleContributor, TurnStopInput,
};
use std::sync::Arc;

struct NativeTurnDirectory(String);

pub(crate) struct ArtifactCaptureExtension {
    capture: Arc<CompletedOutputCapture>,
}
impl std::fmt::Debug for ArtifactCaptureExtension {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("ArtifactCaptureExtension")
    }
}
impl ArtifactCaptureExtension {
    pub(crate) fn new(capture: Arc<CompletedOutputCapture>) -> Self {
        Self { capture }
    }
}
impl RuntimeExtension<Config> for ArtifactCaptureExtension {
    fn install(&self, builder: &mut ExtensionRegistryBuilder<Config>) {
        let extension = Arc::new(Self::new(Arc::clone(&self.capture)));
        builder.turn_input_contributor(extension.clone());
        builder.turn_lifecycle_contributor(extension);
    }
}
impl TurnInputContributor for ArtifactCaptureExtension {
    fn contribute<'a>(
        &'a self,
        input: TurnInputContext<'a>,
        _metrics: Option<Arc<dyn ExtensionMetrics>>,
        _session_store: &'a ExtensionData,
        _thread_store: &'a ExtensionData,
        turn_store: &'a ExtensionData,
    ) -> ExtensionFuture<'a, Vec<Box<dyn codex_extension_api::ContextualUserFragment + Send>>> {
        Box::pin(async move {
            if let Some(environment) = input
                .environments
                .iter()
                .find(|environment| environment.is_primary)
                && let Ok(path) = environment.cwd.to_abs_path()
                && let Some(path) = path.as_path().to_str()
            {
                turn_store.insert(NativeTurnDirectory(path.to_string()));
            }
            Vec::new()
        })
    }
}
impl TurnLifecycleContributor for ArtifactCaptureExtension {
    fn on_turn_stop<'a>(&'a self, input: TurnStopInput<'a>) -> ExtensionFuture<'a, ()> {
        Box::pin(async move {
            if input.error.is_some() {
                return;
            }
            let Some(text) = input
                .last_agent_message
                .filter(|text| text.len() <= MAX_OUTPUT_BYTES)
            else {
                return;
            };
            let Some(directory) = input.turn_store.get::<NativeTurnDirectory>() else {
                return;
            };
            let text = text.to_string();
            let thread_id = input.thread_store.level_id().to_string();
            let turn_id = input.turn_store.level_id().to_string();
            let capture = Arc::clone(&self.capture);
            // Await before Core emits TurnComplete, so the matching catalog is ready for the UI.
            let result = tokio::task::spawn_blocking(move || {
                capture.capture(&thread_id, &turn_id, &directory.0, &text)
            })
            .await;
            if !matches!(result, Ok(0)) {
                tracing::warn!(
                    code = "completed_artifact_capture_failed",
                    thread_id = input.thread_store.level_id(),
                    turn_id = input.turn_store.level_id(),
                    "Some declared deliverables could not be captured; live file links remain available"
                );
            }
        })
    }
}

#[cfg(test)]
#[path = "artifact_capture_extension_tests.rs"]
mod tests;

use catalyst_app_server_protocol::DESKTOP_HANDSHAKE_METHOD;
use catalyst_app_server_protocol::DesktopHandshakeRequest;
use catalyst_app_server_protocol::DesktopHandshakeResponse;
use catalyst_app_server_protocol::DocumentRuntimeReadinessSnapshot;
use catalyst_app_server_protocol::PRIVATE_PROTOCOL_VERSION;
use catalyst_app_server_protocol::PrivateSkillReadinessSnapshot;
use catalyst_app_server_protocol::RUNTIME_READ_METHOD;
use catalyst_app_server_protocol::RuntimeCapabilities;
use catalyst_app_server_protocol::RuntimeReadResponse;
use catalyst_document_runtime::DocumentRuntimeReadiness;
use catalyst_document_runtime::DocumentRuntimeService;
use catalyst_runtime::private_skill_session::PrivateSkillSessionManager;
use catalyst_runtime::private_skills::PrivateSkillReadiness;
use std::sync::Arc;

use super::router::CatalystRpcFuture;
use super::router::CatalystRpcHandler;
use super::support::ensure_no_params;
use super::support::parse_params;
use super::support::serialize;

const METHODS: &[&str] = &[DESKTOP_HANDSHAKE_METHOD, RUNTIME_READ_METHOD];

#[derive(Debug)]
pub(crate) struct RuntimeController {
    document_runtime: Arc<DocumentRuntimeService>,
    /// Live reference: `session_readiness()` is evaluated at request time so
    /// it reflects background arming that completes after process startup.
    session_manager: Option<Arc<PrivateSkillSessionManager>>,
    /// Fallback for test constructors that don't have a session manager.
    static_readiness: PrivateSkillReadiness,
    task_data_sources_enabled: bool,
    completed_artifact_capture_enabled: bool,
}

impl RuntimeController {
    pub(crate) fn new(
        document_runtime: Arc<DocumentRuntimeService>,
        session_manager: Arc<PrivateSkillSessionManager>,
    ) -> Self {
        Self {
            document_runtime,
            session_manager: Some(session_manager),
            static_readiness: PrivateSkillReadiness::AuthorizationUnavailable,
            task_data_sources_enabled: false,
            completed_artifact_capture_enabled: false,
        }
    }

    pub(crate) fn with_static_readiness(
        document_runtime: Arc<DocumentRuntimeService>,
        readiness: PrivateSkillReadiness,
    ) -> Self {
        Self {
            document_runtime,
            session_manager: None,
            static_readiness: readiness,
            task_data_sources_enabled: false,
            completed_artifact_capture_enabled: false,
        }
    }

    pub(crate) fn with_task_data_sources(mut self, enabled: bool) -> Self {
        self.task_data_sources_enabled = enabled;
        self
    }

    pub(crate) fn with_completed_artifact_capture(mut self, enabled: bool) -> Self {
        self.completed_artifact_capture_enabled = enabled;
        self
    }

    fn private_skill_readiness(&self) -> PrivateSkillReadiness {
        self.session_manager
            .as_ref()
            .map(|m| m.session_readiness())
            .unwrap_or_else(|| self.static_readiness.clone())
    }
}

impl CatalystRpcHandler for RuntimeController {
    fn methods(&self) -> &'static [&'static str] {
        METHODS
    }

    fn handle<'a>(
        &'a self,
        _context: &'a codex_app_server::AppServerRpcContext,
        method: &'a str,
        params: Option<serde_json::Value>,
    ) -> CatalystRpcFuture<'a> {
        Box::pin(async move {
            match method {
                DESKTOP_HANDSHAKE_METHOD => {
                    let _request: DesktopHandshakeRequest = parse_params(params)?;
                    serialize(DesktopHandshakeResponse {
                        app_server_version: env!("CARGO_PKG_VERSION").to_string(),
                        codex_revision: env!("CATALYST_CODEX_REVISION").to_string(),
                        minimum_protocol_version: PRIVATE_PROTOCOL_VERSION,
                        maximum_protocol_version: PRIVATE_PROTOCOL_VERSION,
                        capabilities: [
                            "nativeCodexThreads".to_string(),
                            "catalystPrivateRpc".to_string(),
                            "desktopProtocolExport".to_string(),
                            "scheduleUpdateV1".to_string(),
                        ]
                        .into_iter()
                        .chain(
                            self.task_data_sources_enabled
                                .then(|| "taskDataSourceGateV1".to_string()),
                        )
                        .chain(
                            self.completed_artifact_capture_enabled
                                .then(|| "completedArtifactCaptureV1".to_string()),
                        )
                        .chain(
                            self.completed_artifact_capture_enabled
                                .then(|| "inlineEvidenceLinksV1".to_string()),
                        )
                        .chain(
                            self.completed_artifact_capture_enabled
                                .then(|| "calculationEvidenceV1".to_string()),
                        )
                        .collect(),
                        schema_digest: crate::schema::current_protocol_schema_digest(),
                    })
                }
                RUNTIME_READ_METHOD => {
                    ensure_no_params(params)?;
                    let document_runtime =
                        readiness_snapshot(self.document_runtime.readiness().await);
                    serialize(RuntimeReadResponse {
                        product: "Catalyst".to_string(),
                        version: env!("CARGO_PKG_VERSION").to_string(),
                        private_protocol_version: PRIVATE_PROTOCOL_VERSION,
                        capabilities: RuntimeCapabilities {
                            provider_registry: true,
                            credential_management: true,
                            tavily_web_run: true,
                            document_runtime,
                            private_skills: private_skill_readiness_snapshot(
                                &self.private_skill_readiness(),
                            ),
                        },
                    })
                }
                _ => unreachable!("router dispatched an unregistered runtime method"),
            }
        })
    }
}

fn private_skill_readiness_snapshot(
    readiness: &PrivateSkillReadiness,
) -> PrivateSkillReadinessSnapshot {
    match readiness {
        PrivateSkillReadiness::Ready {
            release_id,
            release_sequence,
        } => PrivateSkillReadinessSnapshot::Ready {
            release_id: release_id.clone(),
            release_sequence: *release_sequence,
        },
        PrivateSkillReadiness::Missing => PrivateSkillReadinessSnapshot::Missing,
        PrivateSkillReadiness::Invalid => PrivateSkillReadinessSnapshot::Invalid,
        PrivateSkillReadiness::Incompatible => PrivateSkillReadinessSnapshot::Incompatible,
        PrivateSkillReadiness::RollbackRejected => PrivateSkillReadinessSnapshot::RollbackRejected,
        PrivateSkillReadiness::AuthorizationUnavailable => {
            PrivateSkillReadinessSnapshot::AuthorizationUnavailable
        }
    }
}

fn readiness_snapshot(readiness: DocumentRuntimeReadiness) -> DocumentRuntimeReadinessSnapshot {
    match readiness {
        DocumentRuntimeReadiness::Ready => DocumentRuntimeReadinessSnapshot::Ready,
        DocumentRuntimeReadiness::Missing => DocumentRuntimeReadinessSnapshot::Missing,
        DocumentRuntimeReadiness::Invalid => DocumentRuntimeReadinessSnapshot::Invalid,
        DocumentRuntimeReadiness::Unsupported => DocumentRuntimeReadinessSnapshot::Unsupported,
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use catalyst_app_server_protocol::RUNTIME_READ_METHOD;
    use catalyst_document_runtime::DocumentRuntimeService;
    use catalyst_runtime::private_skills::PrivateSkillReadiness;
    use codex_app_server::AppServerRpcContext;
    use codex_app_server::AppServerRpcTransportContext;

    use super::CatalystRpcHandler;
    use super::RuntimeController;

    #[tokio::test]
    async fn completed_capture_handshake_is_absent_without_the_installed_extension() {
        let runtime = tempfile::tempdir().unwrap();
        let context = AppServerRpcContext::new(AppServerRpcTransportContext::Stdio);
        for installed in [None, Some(false), Some(true)] {
            let enabled = installed.unwrap_or(false);
            let handler = RuntimeController::with_static_readiness(
                Arc::new(DocumentRuntimeService::new(runtime.path().to_path_buf())),
                PrivateSkillReadiness::Missing,
            );
            let handler = match installed {
                Some(enabled) => handler.with_completed_artifact_capture(enabled),
                None => handler,
            };
            let response = handler.handle(&context, catalyst_app_server_protocol::DESKTOP_HANDSHAKE_METHOD, Some(serde_json::json!({
                "desktopVersion":"test", "protocolVersion":catalyst_app_server_protocol::PRIVATE_PROTOCOL_VERSION,
                "platform":"macos", "arch":"arm64", "capabilities":[], "schemaDigest":"test"
            }))).await.unwrap();
            assert!(
                response["capabilities"]
                    .as_array()
                    .unwrap()
                    .contains(&serde_json::json!("scheduleUpdateV1"))
            );
            assert_eq!(
                response["capabilities"]
                    .as_array()
                    .unwrap()
                    .contains(&serde_json::json!("completedArtifactCaptureV1")),
                enabled
            );
            assert_eq!(
                response["capabilities"]
                    .as_array()
                    .unwrap()
                    .contains(&serde_json::json!("inlineEvidenceLinksV1")),
                enabled
            );
            assert_eq!(
                response["capabilities"]
                    .as_array()
                    .unwrap()
                    .contains(&serde_json::json!("calculationEvidenceV1")),
                enabled
            );
        }
    }

    #[tokio::test]
    async fn runtime_read_reports_missing_document_runtime_without_exposing_paths() {
        let runtime = tempfile::tempdir().unwrap();
        let handler = RuntimeController::with_static_readiness(
            Arc::new(DocumentRuntimeService::new(runtime.path().to_path_buf())),
            PrivateSkillReadiness::Invalid,
        );
        let context = AppServerRpcContext::new(AppServerRpcTransportContext::Stdio);

        let response = handler
            .handle(&context, RUNTIME_READ_METHOD, None)
            .await
            .unwrap();

        assert_eq!(response["capabilities"]["documentRuntime"], "missing");
        assert_eq!(
            response["capabilities"]["privateSkills"],
            serde_json::json!({ "status": "invalid" })
        );
        assert!(
            !response
                .to_string()
                .contains(&runtime.path().to_string_lossy().to_string())
        );
    }

    #[tokio::test]
    async fn runtime_read_reports_private_skill_authorization_unavailable() {
        let runtime = tempfile::tempdir().unwrap();
        let handler = RuntimeController::with_static_readiness(
            Arc::new(DocumentRuntimeService::new(runtime.path().to_path_buf())),
            PrivateSkillReadiness::AuthorizationUnavailable,
        );
        let context = AppServerRpcContext::new(AppServerRpcTransportContext::Stdio);

        let response = handler
            .handle(&context, RUNTIME_READ_METHOD, None)
            .await
            .unwrap();

        assert_eq!(
            response["capabilities"]["privateSkills"],
            serde_json::json!({ "status": "authorizationUnavailable" })
        );
    }
}

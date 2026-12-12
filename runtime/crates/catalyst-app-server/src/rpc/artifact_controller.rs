use crate::application::artifacts::artifact_application_service::ArtifactApplicationService;
use base64::Engine;
use catalyst_app_server_protocol::{
    ARTIFACT_CONTENT_METHOD, ARTIFACT_COPY_METHOD, ARTIFACT_DELETE_METHOD, ARTIFACT_GET_METHOD,
    ARTIFACT_LIST_METHOD, ArtifactCaptureKindSnapshot, ArtifactCompletionStatusSnapshot,
    ArtifactConflictStrategySnapshot, ArtifactContentResponse, ArtifactCopyParams,
    ArtifactCopyResponse, ArtifactDeleteResponse, ArtifactGetResponse, ArtifactIdParams,
    ArtifactListResponse, ArtifactProvenanceSnapshot, ArtifactSnapshot,
};
use catalyst_desktop_core::application::artifact_copy_service::{
    ArtifactConflictStrategy, ArtifactCopyError, CopyArtifactCommand,
};
use catalyst_desktop_core::application::artifact_service::ArtifactServiceError;
use catalyst_desktop_core::domain::artifacts::Artifact;
use catalyst_desktop_core::domain::artifacts::{ArtifactCaptureKind, ArtifactCompletionStatus};

use super::router::{CatalystRpcFuture, CatalystRpcHandler};
use super::support::{ensure_no_params, parse_params, serialize};

const METHODS: &[&str] = &[
    ARTIFACT_CONTENT_METHOD,
    ARTIFACT_COPY_METHOD,
    ARTIFACT_LIST_METHOD,
    ARTIFACT_GET_METHOD,
    ARTIFACT_DELETE_METHOD,
];

pub(crate) struct ArtifactController {
    service: ArtifactApplicationService,
}

impl ArtifactController {
    pub(crate) fn new(service: ArtifactApplicationService) -> Self {
        Self { service }
    }
}

impl std::fmt::Debug for ArtifactController {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ArtifactController")
            .finish_non_exhaustive()
    }
}

impl CatalystRpcHandler for ArtifactController {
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
            let service = self.service.open().map_err(|_| artifact_error())?;
            match method {
                ARTIFACT_CONTENT_METHOD => {
                    let request: ArtifactIdParams = parse_params(params)?;
                    let Some(content) = service
                        .content(&request.artifact_id)
                        .map_err(artifact_content_error)?
                    else {
                        return Err(artifact_not_found());
                    };
                    serialize(ArtifactContentResponse {
                        artifact_id: content.artifact.id,
                        digest: content.artifact.digest,
                        mime_type: content.artifact.mime_type,
                        content_base64: base64::engine::general_purpose::STANDARD
                            .encode(content.bytes),
                    })
                }
                ARTIFACT_COPY_METHOD => {
                    let request: ArtifactCopyParams = parse_params(params)?;
                    let result = service
                        .copy(CopyArtifactCommand {
                            client_request_id: request.client_request_id,
                            artifact_id: request.artifact_id,
                            project_id: request.project_id,
                            relative_destination: request.relative_destination,
                            conflict: match request.conflict {
                                ArtifactConflictStrategySnapshot::Fail => {
                                    ArtifactConflictStrategy::Fail
                                }
                                ArtifactConflictStrategySnapshot::Rename => {
                                    ArtifactConflictStrategy::Rename
                                }
                                ArtifactConflictStrategySnapshot::Overwrite => {
                                    ArtifactConflictStrategy::Overwrite
                                }
                            },
                            copied_at: unix_timestamp(),
                        })
                        .map_err(artifact_copy_error)?;
                    serialize(ArtifactCopyResponse {
                        artifact_id: result.artifact_id,
                        project_id: result.project_id,
                        relative_path: result.relative_path,
                    })
                }
                ARTIFACT_LIST_METHOD => {
                    ensure_no_params(params)?;
                    serialize(ArtifactListResponse {
                        artifacts: service
                            .list()
                            .map_err(|_| artifact_error())?
                            .into_iter()
                            .map(snapshot)
                            .collect(),
                    })
                }
                ARTIFACT_GET_METHOD => {
                    let request: ArtifactIdParams = parse_params(params)?;
                    let artifact = service
                        .get(&request.artifact_id)
                        .map_err(|_| artifact_error())?
                        .map(snapshot);
                    serialize(ArtifactGetResponse { artifact })
                }
                ARTIFACT_DELETE_METHOD => {
                    let request: ArtifactIdParams = parse_params(params)?;
                    let deleted = service
                        .delete(&request.artifact_id)
                        .map_err(|_| artifact_error())?;
                    serialize(ArtifactDeleteResponse { deleted })
                }
                _ => unreachable!("router dispatched an unregistered Artifact method"),
            }
        })
    }
}

fn snapshot(artifact: Artifact) -> ArtifactSnapshot {
    ArtifactSnapshot {
        id: artifact.id,
        digest: artifact.digest,
        name: artifact.name,
        size: artifact.size,
        mime_type: artifact.mime_type,
        materialized_path: artifact.materialized_path.to_string_lossy().into_owned(),
        source_relative_path: artifact.source_relative_path,
        capture_kind: match artifact.capture_kind {
            ArtifactCaptureKind::AutoCreated => ArtifactCaptureKindSnapshot::AutoCreated,
            ArtifactCaptureKind::ExplicitModified => ArtifactCaptureKindSnapshot::ExplicitModified,
            ArtifactCaptureKind::LegacyImported => ArtifactCaptureKindSnapshot::LegacyImported,
        },
        completion_status: match artifact.completion_status {
            ArtifactCompletionStatus::Complete => ArtifactCompletionStatusSnapshot::Complete,
            ArtifactCompletionStatus::Incomplete => ArtifactCompletionStatusSnapshot::Incomplete,
        },
        created_at: artifact.created_at,
        finalized_at: artifact.finalized_at,
        provenance: ArtifactProvenanceSnapshot {
            thread_id: artifact.provenance.thread_id,
            turn_id: artifact.provenance.turn_id,
            quickstart_id: artifact.provenance.quickstart_id,
            config_version: artifact.provenance.config_version,
            skill_releases: artifact.provenance.skill_releases,
        },
    }
}

fn artifact_error() -> codex_app_server_protocol::JSONRPCErrorError {
    codex_app_server_protocol::JSONRPCErrorError {
        code: -32000,
        message: "Artifact storage is unavailable.".to_string(),
        data: Some(serde_json::json!({"code": "artifact_storage_unavailable"})),
    }
}

fn artifact_copy_error(error: ArtifactCopyError) -> codex_app_server_protocol::JSONRPCErrorError {
    let mut response = artifact_error();
    if matches!(error, ArtifactCopyError::OutcomeUnknown) {
        response.data.as_mut().expect("artifact error data")["outcome"] =
            serde_json::json!("unknown");
        response.message = "Artifact copy outcome is unknown; the destination may already have been written. Verify the destination before another copy; do not automatically repeat it with a new request ID.".to_string();
    }
    response
}

fn artifact_not_found() -> codex_app_server_protocol::JSONRPCErrorError {
    codex_app_server_protocol::JSONRPCErrorError {
        code: -32000,
        message: "Artifact does not exist.".to_string(),
        data: Some(serde_json::json!({"code": "artifact_not_found"})),
    }
}

fn artifact_content_error(
    error: ArtifactServiceError,
) -> codex_app_server_protocol::JSONRPCErrorError {
    let code = match error {
        ArtifactServiceError::TooLarge => "artifact_content_too_large",
        ArtifactServiceError::DigestMismatch => "artifact_content_integrity_failed",
        _ => "artifact_storage_unavailable",
    };
    codex_app_server_protocol::JSONRPCErrorError {
        code: -32000,
        message: "Artifact content is unavailable.".to_string(),
        data: Some(serde_json::json!({"code": code})),
    }
}

fn unix_timestamp() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

#[cfg(test)]
#[path = "artifact_controller_tests.rs"]
mod tests;

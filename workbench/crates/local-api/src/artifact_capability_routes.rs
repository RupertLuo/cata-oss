//! Read-only Desktop negotiation for completed immutable artifact capture.
use crate::{ApiState, StableErrorBody, stable_error};
use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};

pub(crate) fn routes() -> Router<ApiState> {
    Router::new().route("/v1/desktop/artifacts/capability", get(capability))
}

async fn capability(State(state): State<ApiState>, headers: HeaderMap) -> Response {
    if !state.desktop_host_request_is_authorized(&headers) {
        return stable_error(
            StatusCode::FORBIDDEN,
            StableErrorBody::new("desktop_host_required", "Desktop Host is required.", None),
        )
        .into_response();
    }
    // A protocol capability is not an account entitlement or a file-read grant.
    let supported = state
        .command_port()
        .is_some_and(|port| port.supports_completed_artifact_capture());
    let inline_links = supported
        && state
            .command_port()
            .is_some_and(|port| port.supports_inline_evidence_links());
    let calculation_evidence = inline_links
        && state
            .command_port()
            .is_some_and(|port| port.supports_calculation_evidence());
    Json(serde_json::json!({
        "completedArtifactCaptureV1": supported,
        "inlineEvidenceLinksV1": inline_links,
        "calculationEvidenceV1": calculation_evidence,
    }))
    .into_response()
}

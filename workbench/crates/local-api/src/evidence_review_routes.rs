//! Human attestation is a Desktop Host mutation, never a model-owned citation field.
use super::*;
use crate::{EvidenceReviewOperation, EvidenceReviewWrite};

pub(super) fn routes() -> Router<ApiState> {
    Router::new()
        .route(
            "/v1/desktop/threads/{thread_id}/artifacts/{artifact_id}/review",
            get(read).post(write),
        )
        .layer(axum::extract::DefaultBodyLimit::max(4096))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReviewQuery {
    digest: String,
}

fn require_host(state: &ApiState, headers: &HeaderMap) -> Result<(), Response> {
    if state.desktop_host_request_is_authorized(headers) {
        return Ok(());
    }
    Err(stable_error(
        StatusCode::FORBIDDEN,
        StableErrorBody::new(
            "desktop_host_required",
            "Evidence reviews require the Desktop Host.",
            None,
        ),
    )
    .into_response())
}

async fn read(
    State(state): State<ApiState>,
    Path((thread_id, artifact_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(request): Query<ReviewQuery>,
) -> Response {
    if let Err(response) = require_host(&state, &headers) {
        return response;
    }
    query(
        &state,
        ApiCommand::EvidenceReview {
            thread_id,
            artifact_id,
            digest: request.digest,
            operation: EvidenceReviewOperation::Read,
        },
    )
    .await
}

async fn write(
    State(state): State<ApiState>,
    Path((thread_id, artifact_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(request): Json<EvidenceReviewWrite>,
) -> Response {
    if let Err(response) = require_host(&state, &headers) {
        return response;
    }
    let Some(request_id) = request_id(&headers) else {
        return request_id_required();
    };
    let fingerprint = serde_json::to_string(&request).expect("serializable evidence review");
    mutation_with_fingerprint(
        &state,
        &headers,
        &format!("evidence.review:{thread_id}:{artifact_id}"),
        &fingerprint,
        ApiCommand::EvidenceReview {
            thread_id,
            artifact_id,
            digest: request.digest,
            operation: EvidenceReviewOperation::Write {
                request_id,
                expected_revision: request.expected_revision,
                reviewed: request.reviewed,
            },
        },
    )
    .await
}

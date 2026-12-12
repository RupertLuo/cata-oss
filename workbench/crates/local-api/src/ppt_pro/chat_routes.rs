//! Managed tool transport. Neither model arguments nor renderer state authorize a thread.
use super::PptProChatRequest;
use crate::{ApiState, StableErrorBody, stable_error};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};

pub(super) fn routes() -> Router<ApiState> {
    Router::new()
        .route("/v1/desktop/ppt-pro/chat", post(chat))
        .layer(DefaultBodyLimit::max(64 * 1024))
}
async fn chat(
    State(state): State<ApiState>,
    headers: HeaderMap,
    payload: Result<Json<PptProChatRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if !state.desktop_host_request_is_authorized(&headers) {
        return error(StatusCode::FORBIDDEN, "desktop_host_required");
    }
    let Some((authority, _)) = state.capture_active_mutation_authority() else {
        return error(StatusCode::CONFLICT, "account_changed");
    };
    let Some(expected) = authority.expected_account_authority() else {
        return error(StatusCode::CONFLICT, "account_changed");
    };
    if state.product_authority_is_degraded() {
        return error(StatusCode::CONFLICT, "account_changed");
    }
    let Ok(Json(request)) = payload else {
        return error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    if ![&request.thread_id, &request.turn_id, &request.item_id]
        .iter()
        .all(|id| {
            !id.is_empty()
                && id.len() <= 256
                && id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        })
    {
        return error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let Some(commands) = state.command_port() else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "ppt_pro_unavailable");
    };
    if !commands
        .authorize_thread_read(request.thread_id.clone(), expected.clone())
        .await
    {
        return error(StatusCode::FORBIDDEN, "ppt_pro_thread_unavailable");
    }
    if !state.mutation_authority_is_current(&authority) {
        return error(StatusCode::CONFLICT, "account_changed");
    }
    let Some(port) = state.ppt_pro_port() else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "ppt_pro_unavailable");
    };
    let result = port.chat_operation(expected, request).await;
    if !state.mutation_authority_is_current(&authority) || state.product_authority_is_degraded() {
        return error(StatusCode::CONFLICT, "account_changed");
    }
    match result {
        Ok(result) => Json(result).into_response(),
        Err(reason) => stable_error(
            StatusCode::CONFLICT,
            StableErrorBody::new(
                reason.to_string(),
                "PPT Pro operation could not complete.",
                None,
            ),
        )
        .into_response(),
    }
}
fn error(status: StatusCode, code: &'static str) -> Response {
    stable_error(
        status,
        StableErrorBody::new(code, "PPT Pro chat operation is unavailable.", None),
    )
    .into_response()
}

use axum::body::Bytes;
use axum::extract::rejection::BytesRejection;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};

use crate::conversation_routes::request_id;
use crate::{
    ApiState, MeetingTranscriptionPortError, MeetingTranscriptionStartRequest, StableErrorBody,
    stable_error,
};

const MAX_REQUEST_BYTES: usize = 16 * 1024;

pub(crate) fn meeting_transcription_routes() -> Router<ApiState> {
    Router::new()
        .route("/v1/meeting-transcription", get(status))
        .route(
            "/v1/meeting-transcription/start",
            axum::routing::post(start),
        )
        .route("/v1/meeting-transcription/stop", axum::routing::post(stop))
        .route(
            "/v1/meeting-transcription/pause",
            axum::routing::post(pause),
        )
        .route(
            "/v1/meeting-transcription/resume",
            axum::routing::post(resume),
        )
        .route(
            "/v1/meeting-transcription/abort",
            axum::routing::post(abort),
        )
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
}

async fn status(State(state): State<ApiState>) -> Response {
    let Some(port) = state.meeting_transcription_port() else {
        return port_error(MeetingTranscriptionPortError::unavailable());
    };
    match port.status().await {
        Ok(resource) => Json(resource).into_response(),
        Err(error) => port_error(error),
    }
}

async fn start(
    State(state): State<ApiState>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    if request_id(&headers).is_none() {
        return stable_error(
            StatusCode::BAD_REQUEST,
            StableErrorBody::new(
                "request_id_required",
                "A stable request ID is required.",
                Some("Retry with a new request ID."),
            ),
        );
    }
    let Ok(body) = body else {
        return invalid_request();
    };
    let Ok(request) = serde_json::from_slice::<MeetingTranscriptionStartRequest>(&body) else {
        return invalid_request();
    };
    if !request.is_valid() {
        return invalid_request();
    }
    let Some(port) = state.meeting_transcription_port() else {
        return port_error(MeetingTranscriptionPortError::unavailable());
    };
    match port.start(request).await {
        Ok(resource) => Json(resource).into_response(),
        Err(error) => port_error(error),
    }
}

async fn stop(State(state): State<ApiState>, headers: HeaderMap) -> Response {
    if request_id(&headers).is_none() {
        return stable_error(
            StatusCode::BAD_REQUEST,
            StableErrorBody::new(
                "request_id_required",
                "A stable request ID is required.",
                Some("Retry with a new request ID."),
            ),
        );
    }
    let Some(port) = state.meeting_transcription_port() else {
        return port_error(MeetingTranscriptionPortError::unavailable());
    };
    match port.stop().await {
        Ok(resource) => Json(resource).into_response(),
        Err(error) => port_error(error),
    }
}

async fn pause(State(state): State<ApiState>, headers: HeaderMap) -> Response {
    control(state, headers, |port| port.pause()).await
}

async fn resume(State(state): State<ApiState>, headers: HeaderMap) -> Response {
    control(state, headers, |port| port.resume()).await
}

async fn control<F>(state: ApiState, headers: HeaderMap, operation: F) -> Response
where
    F: for<'a> FnOnce(
        &'a dyn crate::MeetingTranscriptionPort,
    ) -> crate::MeetingTranscriptionPortFuture<
        'a,
        crate::MeetingTranscriptionResource,
    >,
{
    if request_id(&headers).is_none() {
        return stable_error(
            StatusCode::BAD_REQUEST,
            StableErrorBody::new(
                "request_id_required",
                "A stable request ID is required.",
                Some("Retry with a new request ID."),
            ),
        );
    }
    let Some(port) = state.meeting_transcription_port() else {
        return port_error(MeetingTranscriptionPortError::unavailable());
    };
    match operation(port.as_ref()).await {
        Ok(resource) => Json(resource).into_response(),
        Err(error) => port_error(error),
    }
}

async fn abort(State(state): State<ApiState>, headers: HeaderMap) -> Response {
    if request_id(&headers).is_none() {
        return stable_error(
            StatusCode::BAD_REQUEST,
            StableErrorBody::new(
                "request_id_required",
                "A stable request ID is required.",
                Some("Retry with a new request ID."),
            ),
        );
    }
    let Some(port) = state.meeting_transcription_port() else {
        return port_error(MeetingTranscriptionPortError::unavailable());
    };
    match port.abort().await {
        Ok(resource) => Json(resource).into_response(),
        Err(error) => port_error(error),
    }
}

fn invalid_request() -> Response {
    port_error(MeetingTranscriptionPortError::invalid_request())
}

fn port_error(error: MeetingTranscriptionPortError) -> Response {
    stable_error(
        StatusCode::from_u16(error.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        StableErrorBody::new(error.code(), error.message(), Some(error.action())),
    )
}

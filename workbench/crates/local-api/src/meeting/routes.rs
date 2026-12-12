use std::collections::HashSet;
use std::path::Path as FilePath;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::rejection::{BytesRejection, QueryRejection};
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::{
    MeetingAccountScope, MeetingAddSourcesRequest, MeetingCommand, MeetingDetailResource,
    MeetingEditRequest, MeetingGenerateRequest, MeetingImportRequest, MeetingJobReplyRequest,
    MeetingLifecycleAction, MeetingListQuery, MeetingLiveAction, MeetingLiveStartRequest,
    MeetingLiveTranscriptQuery, MeetingPort, MeetingPortError, MeetingPortFuture,
    MeetingRenameRequest, MeetingSourcesRequest,
};
use crate::conversation_routes::{CachedCommandResponse, request_id, request_id_required};
use crate::{ApiState, BeginMutation, StableErrorBody, stable_error};

const MAX_REQUEST_BYTES: usize = 128 * 1024;
const MAX_QUERY_BYTES: usize = 256;
const MAX_TITLE_BYTES: usize = 256;
const MAX_PROMPT_BYTES: usize = 65_536;
const MAX_MODEL_BYTES: usize = 160;
const MAX_PATH_BYTES: usize = 4_096;
const MAX_SOURCE_NAME_BYTES: usize = 512;
const MAX_SOURCES: usize = 32;

pub(crate) fn routes() -> Router<ApiState> {
    Router::new()
        .route("/v1/meetings", get(list))
        .route("/v1/meetings/import", post(import))
        .route("/v1/meetings/live/start", post(live_start))
        .route(
            "/v1/meetings/{meeting_id}",
            get(detail).delete(permanent_delete),
        )
        .route(
            "/v1/meetings/{meeting_id}/live-transcript",
            get(live_transcript),
        )
        .route("/v1/meetings/{meeting_id}/rename", post(rename))
        .route(
            "/v1/meetings/{meeting_id}/sources",
            post(add_sources).put(confirm_sources),
        )
        .route(
            "/v1/meetings/{meeting_id}/sources/{source_id}",
            axum::routing::delete(remove_source),
        )
        .route("/v1/meetings/{meeting_id}/live/pause", post(live_pause))
        .route("/v1/meetings/{meeting_id}/live/resume", post(live_resume))
        .route("/v1/meetings/{meeting_id}/live/stop", post(live_stop))
        .route(
            "/v1/meetings/{meeting_id}/live/retry-save",
            post(live_retry_save),
        )
        .route("/v1/meetings/{meeting_id}/generate", post(generate))
        .route(
            "/v1/meetings/{meeting_id}/jobs/{job_id}/continue",
            post(continue_job),
        )
        .route(
            "/v1/meetings/{meeting_id}/jobs/{job_id}/stop",
            post(stop_job),
        )
        .route(
            "/v1/meetings/{meeting_id}/jobs/{job_id}/reply",
            post(reply_job),
        )
        .route(
            "/v1/meetings/{meeting_id}/jobs/{job_id}/abandon",
            post(abandon_job),
        )
        .route(
            "/v1/meetings/{meeting_id}/minutes/{version_id}/edit",
            post(edit_minutes),
        )
        .route("/v1/meetings/{meeting_id}/trash", post(trash))
        .route("/v1/meetings/{meeting_id}/restore", post(restore))
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
}

async fn list(
    State(state): State<ApiState>,
    query: Result<Query<MeetingListQuery>, QueryRejection>,
) -> Response {
    let Ok(Query(query)) = query else {
        return invalid_request();
    };
    if query.query.len() > MAX_QUERY_BYTES || query.query.contains('\0') {
        return invalid_request();
    }
    let Some((account_id, port)) = ready_port(&state) else {
        return unavailable(&state);
    };
    port_result(port.list(account_id, query).await)
}

async fn detail(State(state): State<ApiState>, Path(meeting_id): Path<String>) -> Response {
    if !valid_generated_id(&meeting_id) {
        return invalid_id("meeting_id_invalid");
    }
    let Some((account_id, port)) = ready_port(&state) else {
        return unavailable(&state);
    };
    match port.detail(account_id, meeting_id).await {
        Ok(resource) => Json(sanitize_detail(resource)).into_response(),
        Err(error) => port_error(error),
    }
}

async fn live_transcript(
    State(state): State<ApiState>,
    Path(meeting_id): Path<String>,
    query: Result<Query<MeetingLiveTranscriptQuery>, QueryRejection>,
) -> Response {
    if !valid_generated_id(&meeting_id) {
        return invalid_id("meeting_id_invalid");
    }
    let Ok(Query(query)) = query else {
        return invalid_request();
    };
    if query
        .cursor
        .as_ref()
        .is_some_and(|cursor| cursor.is_empty() || cursor.len() > 4_096)
        || query.limit.is_some_and(|limit| limit == 0 || limit > 200)
    {
        return invalid_request();
    }
    let Some((scope, port)) = ready_live_transcript_port(&state) else {
        return unavailable(&state);
    };
    port_result(port.live_transcript(scope, meeting_id, query).await)
}

async fn rename(
    State(state): State<ApiState>,
    Path(meeting_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    if request_id(&headers).is_none() {
        return request_id_required();
    }
    let Some(request) = parse_body::<MeetingRenameRequest>(body) else {
        return invalid_request();
    };
    if !valid_generated_id(&meeting_id) {
        return invalid_id("meeting_id_invalid");
    }
    if !valid_title(&request.title) {
        return invalid_request();
    }
    command_mutation(
        state,
        headers,
        &meeting_id,
        "rename",
        MeetingCommand::Rename {
            meeting_id: meeting_id.clone(),
            request,
        },
    )
    .await
}

async fn import(
    State(state): State<ApiState>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let Some(request_id) = request_id(&headers) else {
        return request_id_required();
    };
    let Some(request) = parse_body::<MeetingImportRequest>(body) else {
        return invalid_request();
    };
    if !valid_import(&request) {
        return invalid_request();
    }
    let Some((account_id, port)) = ready_port(&state) else {
        return unavailable(&state);
    };
    let scope = format!("meeting:{account_id}:import");
    let Ok(fingerprint) = fingerprint(&request) else {
        return port_error(MeetingPortError::failed());
    };
    meeting_mutation(&state, &scope, request_id, &fingerprint, move || {
        port.import(account_id, request)
    })
    .await
}

async fn confirm_sources(
    State(state): State<ApiState>,
    Path(meeting_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    if request_id(&headers).is_none() {
        return request_id_required();
    }
    let Some(request) = parse_body::<MeetingSourcesRequest>(body) else {
        return invalid_request();
    };
    if !valid_generated_id(&meeting_id) {
        return invalid_id("meeting_id_invalid");
    }
    if !valid_source_assignments(&request) {
        return invalid_request();
    }
    command_mutation(
        state,
        headers,
        &meeting_id,
        "sources",
        MeetingCommand::ConfirmSources {
            meeting_id: meeting_id.clone(),
            request,
        },
    )
    .await
}

async fn add_sources(
    State(state): State<ApiState>,
    Path(meeting_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    if request_id(&headers).is_none() {
        return request_id_required();
    }
    let Some(request) = parse_body::<MeetingAddSourcesRequest>(body) else {
        return invalid_request();
    };
    if !valid_generated_id(&meeting_id) {
        return invalid_id("meeting_id_invalid");
    }
    if !valid_import_sources(&request.sources) {
        return invalid_request();
    }
    command_mutation(
        state,
        headers,
        &meeting_id,
        "sources.add",
        MeetingCommand::AddSources {
            meeting_id: meeting_id.clone(),
            request,
        },
    )
    .await
}

async fn remove_source(
    State(state): State<ApiState>,
    Path((meeting_id, source_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    if request_id(&headers).is_none() {
        return request_id_required();
    }
    if !empty_body(body) {
        return invalid_request();
    }
    if !valid_generated_id(&meeting_id) {
        return invalid_id("meeting_id_invalid");
    }
    if !valid_generated_id(&source_id) {
        return invalid_id("meeting_source_id_invalid");
    }
    command_mutation(
        state,
        headers,
        &meeting_id,
        "sources.remove",
        MeetingCommand::RemoveSource {
            meeting_id: meeting_id.clone(),
            source_id,
        },
    )
    .await
}

async fn live_start(
    State(state): State<ApiState>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let Some(request_id) = request_id(&headers) else {
        return request_id_required();
    };
    let Some(request) = parse_body::<MeetingLiveStartRequest>(body) else {
        return invalid_request();
    };
    if matches!(request.kind, super::MeetingKindResource::Imported)
        || request
            .title
            .as_deref()
            .is_some_and(|title| !valid_title(title))
    {
        return invalid_request();
    }
    let Some((account_id, port)) = ready_port(&state) else {
        return unavailable(&state);
    };
    let command = MeetingCommand::LiveStart { request };
    let scope = format!("meeting:{account_id}:live:start");
    let Ok(fingerprint) = fingerprint(&command) else {
        return port_error(MeetingPortError::failed());
    };
    meeting_mutation(&state, &scope, request_id, &fingerprint, move || {
        port.command(account_id, command)
    })
    .await
}

async fn live_pause(
    State(state): State<ApiState>,
    Path(meeting_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    live_control(state, meeting_id, headers, body, MeetingLiveAction::Pause).await
}

async fn live_resume(
    State(state): State<ApiState>,
    Path(meeting_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    live_control(state, meeting_id, headers, body, MeetingLiveAction::Resume).await
}

async fn live_stop(
    State(state): State<ApiState>,
    Path(meeting_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    live_control(state, meeting_id, headers, body, MeetingLiveAction::Stop).await
}

async fn live_retry_save(
    State(state): State<ApiState>,
    Path(meeting_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    if request_id(&headers).is_none() {
        return request_id_required();
    }
    if !empty_body(body) {
        return invalid_request();
    }
    if !valid_generated_id(&meeting_id) {
        return invalid_id("meeting_id_invalid");
    }
    command_mutation(
        state,
        headers,
        &meeting_id,
        "live.retry-save",
        MeetingCommand::LiveRetrySave {
            meeting_id: meeting_id.clone(),
        },
    )
    .await
}

async fn live_control(
    state: ApiState,
    meeting_id: String,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
    action: MeetingLiveAction,
) -> Response {
    if request_id(&headers).is_none() {
        return request_id_required();
    }
    if !empty_body(body) {
        return invalid_request();
    }
    if !valid_generated_id(&meeting_id) {
        return invalid_id("meeting_id_invalid");
    }
    let operation = match action {
        MeetingLiveAction::Pause => "live.pause",
        MeetingLiveAction::Resume => "live.resume",
        MeetingLiveAction::Stop => "live.stop",
    };
    command_mutation(
        state,
        headers,
        &meeting_id,
        operation,
        MeetingCommand::LiveControl {
            meeting_id: meeting_id.clone(),
            action,
        },
    )
    .await
}

async fn generate(
    State(state): State<ApiState>,
    Path(meeting_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    if request_id(&headers).is_none() {
        return request_id_required();
    }
    let Some(request) = parse_body::<MeetingGenerateRequest>(body) else {
        return invalid_request();
    };
    if !valid_generated_id(&meeting_id) {
        return invalid_id("meeting_id_invalid");
    }
    if !valid_generate(&request) {
        return invalid_request();
    }
    command_mutation(
        state,
        headers,
        &meeting_id,
        "generate",
        MeetingCommand::Generate {
            meeting_id: meeting_id.clone(),
            request,
        },
    )
    .await
}

async fn continue_job(
    State(state): State<ApiState>,
    Path((meeting_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    if request_id(&headers).is_none() {
        return request_id_required();
    }
    if !empty_body(body) {
        return invalid_request();
    }
    if !valid_generated_id(&meeting_id) {
        return invalid_id("meeting_id_invalid");
    }
    if !valid_generated_id(&job_id) {
        return invalid_id("meeting_job_id_invalid");
    }
    command_mutation(
        state,
        headers,
        &meeting_id,
        "continue",
        MeetingCommand::Continue {
            meeting_id: meeting_id.clone(),
            job_id,
        },
    )
    .await
}

async fn stop_job(
    State(state): State<ApiState>,
    Path((meeting_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    job_empty_command(
        state,
        meeting_id,
        job_id,
        headers,
        body,
        "stop",
        |meeting_id, job_id| MeetingCommand::StopJob { meeting_id, job_id },
    )
    .await
}

async fn reply_job(
    State(state): State<ApiState>,
    Path((meeting_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    if request_id(&headers).is_none() {
        return request_id_required();
    }
    let Some(request) = parse_body::<MeetingJobReplyRequest>(body) else {
        return invalid_request();
    };
    if !valid_generated_id(&meeting_id) {
        return invalid_id("meeting_id_invalid");
    }
    if !valid_generated_id(&job_id) {
        return invalid_id("meeting_job_id_invalid");
    }
    if request.response.trim().is_empty()
        || request.response.len() > MAX_PROMPT_BYTES
        || request.response.contains('\0')
    {
        return invalid_request();
    }
    command_mutation(
        state,
        headers,
        &meeting_id,
        "job.reply",
        MeetingCommand::ReplyJob {
            meeting_id: meeting_id.clone(),
            job_id,
            request,
        },
    )
    .await
}

async fn abandon_job(
    State(state): State<ApiState>,
    Path((meeting_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    job_empty_command(
        state,
        meeting_id,
        job_id,
        headers,
        body,
        "abandon",
        |meeting_id, job_id| MeetingCommand::AbandonJob { meeting_id, job_id },
    )
    .await
}

async fn job_empty_command(
    state: ApiState,
    meeting_id: String,
    job_id: String,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
    operation: &str,
    command: impl FnOnce(String, String) -> MeetingCommand,
) -> Response {
    if request_id(&headers).is_none() {
        return request_id_required();
    }
    if !empty_body(body) {
        return invalid_request();
    }
    if !valid_generated_id(&meeting_id) {
        return invalid_id("meeting_id_invalid");
    }
    if !valid_generated_id(&job_id) {
        return invalid_id("meeting_job_id_invalid");
    }
    command_mutation(
        state,
        headers,
        &meeting_id,
        &format!("job.{operation}"),
        command(meeting_id.clone(), job_id),
    )
    .await
}

async fn edit_minutes(
    State(state): State<ApiState>,
    Path((meeting_id, version_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    if request_id(&headers).is_none() {
        return request_id_required();
    }
    let Some(request) = parse_body::<MeetingEditRequest>(body) else {
        return invalid_request();
    };
    if !valid_generated_id(&meeting_id) {
        return invalid_id("meeting_id_invalid");
    }
    if !valid_generated_id(&version_id) {
        return invalid_id("meeting_version_id_invalid");
    }
    if !valid_edit(&request) {
        return invalid_request();
    }
    command_mutation(
        state,
        headers,
        &meeting_id,
        "edit",
        MeetingCommand::Edit {
            meeting_id: meeting_id.clone(),
            version_id,
            request,
        },
    )
    .await
}

async fn trash(
    State(state): State<ApiState>,
    Path(meeting_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    lifecycle(
        state,
        meeting_id,
        headers,
        body,
        MeetingLifecycleAction::Trash,
    )
    .await
}

async fn restore(
    State(state): State<ApiState>,
    Path(meeting_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    lifecycle(
        state,
        meeting_id,
        headers,
        body,
        MeetingLifecycleAction::Restore,
    )
    .await
}

async fn permanent_delete(
    State(state): State<ApiState>,
    Path(meeting_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    lifecycle(
        state,
        meeting_id,
        headers,
        body,
        MeetingLifecycleAction::Delete,
    )
    .await
}

async fn lifecycle(
    state: ApiState,
    meeting_id: String,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
    action: MeetingLifecycleAction,
) -> Response {
    if request_id(&headers).is_none() {
        return request_id_required();
    }
    if !empty_body(body) {
        return invalid_request();
    }
    if !valid_generated_id(&meeting_id) {
        return invalid_id("meeting_id_invalid");
    }
    let operation = match action {
        MeetingLifecycleAction::Trash => "trash",
        MeetingLifecycleAction::Restore => "restore",
        MeetingLifecycleAction::Delete => "delete",
    };
    command_mutation(
        state,
        headers,
        &meeting_id,
        operation,
        MeetingCommand::Lifecycle {
            meeting_id: meeting_id.clone(),
            action,
        },
    )
    .await
}

async fn command_mutation(
    state: ApiState,
    headers: HeaderMap,
    meeting_id: &str,
    operation: &str,
    command: MeetingCommand,
) -> Response {
    let Some(request_id) = request_id(&headers) else {
        return request_id_required();
    };
    let Some((account_id, port)) = ready_port(&state) else {
        return unavailable(&state);
    };
    let scope = format!("meeting:{account_id}:{meeting_id}:{operation}");
    let Ok(fingerprint) = fingerprint(&command) else {
        return port_error(MeetingPortError::failed());
    };
    meeting_mutation(&state, &scope, request_id, &fingerprint, move || {
        port.command(account_id, command)
    })
    .await
}

async fn meeting_mutation(
    state: &ApiState,
    scope: &str,
    request_id: String,
    fingerprint: &str,
    operation: impl FnOnce() -> MeetingPortFuture<MeetingDetailResource>,
) -> Response {
    let ledger = state.mutation_ledger();
    match ledger.begin_with_fingerprint(scope, &request_id, fingerprint) {
        BeginMutation::InFlight => stable_error(
            StatusCode::CONFLICT,
            StableErrorBody::new(
                "request_in_flight",
                "This Meeting mutation is already in flight.",
                Some("Wait for the original request to complete."),
            ),
        ),
        BeginMutation::ResourceInFlight => stable_error(
            StatusCode::CONFLICT,
            StableErrorBody::new(
                "resource_mutation_in_flight",
                "Another Meeting mutation for this resource is already in flight.",
                Some("Wait for the active resource mutation to complete."),
            ),
        ),
        BeginMutation::FingerprintMismatch => stable_error(
            StatusCode::CONFLICT,
            StableErrorBody::new(
                "idempotency_fingerprint_mismatch",
                "This request ID was already used for a different Meeting mutation.",
                Some("Generate a new request ID for the changed mutation."),
            ),
        ),
        BeginMutation::Replay(response) => response.into_response(),
        BeginMutation::ReplayUnavailable => stable_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            StableErrorBody::new(
                "idempotency_state_lost",
                "Meeting mutation replay state is no longer available.",
                Some("Refresh the authoritative Meeting state."),
            ),
        ),
        BeginMutation::Started => match operation().await {
            Ok(resource) => {
                let resource = sanitize_detail(resource);
                let body =
                    serde_json::to_value(&resource).unwrap_or_else(|_| serde_json::json!({}));
                let response = CachedCommandResponse::json(StatusCode::OK, body);
                if ledger.complete(scope, &request_id, &response).is_err() {
                    return stable_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        StableErrorBody::new(
                            "idempotency_state_lost",
                            "Meeting mutation idempotency state was lost.",
                            Some("Refresh the authoritative Meeting state."),
                        ),
                    );
                }
                state.publish_event(
                    "meeting.updated",
                    serde_json::json!({"meetingId": resource.meeting_id}),
                );
                response.into_response()
            }
            Err(error) => {
                ledger.abort(scope, &request_id);
                port_error(error)
            }
        },
    }
}

fn ready_port(state: &ApiState) -> Option<(String, Arc<dyn MeetingPort>)> {
    Some((state.active_account_id()?, state.meeting().port()?))
}

fn ready_live_transcript_port(
    state: &ApiState,
) -> Option<(MeetingAccountScope, Arc<dyn MeetingPort>)> {
    if !state.account_is_active() {
        return None;
    }
    let snapshot = state.snapshot();
    let scope = MeetingAccountScope::new(
        state.service_instance_id(),
        snapshot.active_account_id()?,
        snapshot.account_epoch(),
    )?;
    Some((scope, state.meeting().port()?))
}

fn unavailable(state: &ApiState) -> Response {
    if state.active_account_id().is_none() {
        stable_error(
            StatusCode::UNAUTHORIZED,
            StableErrorBody::new(
                "account_required",
                "Catalyst sign-in is required.",
                Some("Sign in and retry."),
            ),
        )
    } else {
        port_error(MeetingPortError::unavailable())
    }
}

fn port_result<T: Serialize>(result: Result<T, MeetingPortError>) -> Response {
    match result {
        Ok(value) => Json(value).into_response(),
        Err(error) => port_error(error),
    }
}

fn sanitize_detail(mut resource: MeetingDetailResource) -> MeetingDetailResource {
    for recording in &mut resource.recordings {
        recording.preview_path = None;
    }
    resource.minute_versions.sort_by(|left, right| {
        right
            .modified_at_ms
            .cmp(&left.modified_at_ms)
            .then_with(|| right.version_id.cmp(&left.version_id))
    });
    resource
}

fn port_error(error: MeetingPortError) -> Response {
    stable_error(
        StatusCode::from_u16(error.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        StableErrorBody::new(error.code, error.message, error.action),
    )
}

fn invalid_request() -> Response {
    port_error(MeetingPortError::invalid_request())
}

fn invalid_id(code: &'static str) -> Response {
    stable_error(
        StatusCode::UNPROCESSABLE_ENTITY,
        StableErrorBody::new(
            code,
            "The Meeting identifier is invalid.",
            Some("Refresh the Meeting state and retry."),
        ),
    )
}

fn parse_body<T: serde::de::DeserializeOwned>(body: Result<Bytes, BytesRejection>) -> Option<T> {
    let body = body.ok()?;
    serde_json::from_slice(&body).ok()
}

fn empty_body(body: Result<Bytes, BytesRejection>) -> bool {
    body.is_ok_and(|body| body.iter().all(u8::is_ascii_whitespace))
}

fn valid_import(request: &MeetingImportRequest) -> bool {
    if request
        .title
        .as_deref()
        .map(str::trim)
        .is_some_and(|title| !title.is_empty() && !valid_title(title))
    {
        return false;
    }
    valid_import_sources(&request.sources)
}

fn valid_import_sources(sources: &[super::MeetingImportSourceRequest]) -> bool {
    if sources.is_empty() || sources.len() > MAX_SOURCES {
        return false;
    }
    let mut paths = HashSet::new();
    sources.iter().all(|source| {
        let path = FilePath::new(&source.path);
        source.path.len() <= MAX_PATH_BYTES
            && !source.path.contains('\0')
            && path.is_absolute()
            && paths.insert(source.path.as_str())
            && source.original_name.as_deref().is_none_or(|name| {
                !name.is_empty()
                    && name.len() <= MAX_SOURCE_NAME_BYTES
                    && !name.contains('\0')
                    && FilePath::new(name)
                        .file_name()
                        .and_then(|value| value.to_str())
                        == Some(name)
            })
    })
}

fn valid_source_assignments(request: &MeetingSourcesRequest) -> bool {
    if request.sources.is_empty() || request.sources.len() > MAX_SOURCES {
        return false;
    }
    let mut ids = HashSet::new();
    request.sources.iter().all(|source| {
        valid_generated_id(&source.source_id)
            && ids.insert(source.source_id.as_str())
            && source.segment_id.as_deref().is_none_or(valid_generated_id)
            && match source.role {
                super::MeetingSourceRoleResource::SegmentMaterial => source.segment_id.is_some(),
                super::MeetingSourceRoleResource::Supplement => source.segment_id.is_none(),
                super::MeetingSourceRoleResource::LiveDraftTranscript => false,
            }
    })
}

fn valid_generate(request: &MeetingGenerateRequest) -> bool {
    let unique = request.outputs.iter().collect::<HashSet<_>>();
    !request.outputs.is_empty()
        && request.outputs.len() <= 3
        && unique.len() == request.outputs.len()
        && request.prompt.len() <= MAX_PROMPT_BYTES
        && !request.prompt.contains('\0')
        && valid_model(&request.model_id)
}

fn valid_edit(request: &MeetingEditRequest) -> bool {
    !request.prompt.trim().is_empty()
        && request.prompt.len() <= MAX_PROMPT_BYTES
        && !request.prompt.contains('\0')
        && valid_model(&request.model_id)
}

fn valid_title(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty()
        && trimmed == value
        && value.len() <= MAX_TITLE_BYTES
        && !value.contains('\0')
}

fn valid_model(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_MODEL_BYTES
        && value.trim() == value
        && !value.contains('\0')
        && value.chars().all(|character| !character.is_control())
}

fn valid_generated_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn fingerprint(value: &impl Serialize) -> Result<String, serde_json::Error> {
    let bytes = serde_json::to_vec(value)?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

#[path = "data_source_routes.rs"]
mod data_source_routes;
#[path = "evidence_review_routes.rs"]
mod evidence_review_routes;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use axum::Json;
use axum::Router;
use axum::extract::rejection::QueryRejection;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{
    AccountAuthorityInvariant, AccountLoginRequest, AccountLoginV2Request,
    AccountPasswordResetCompleteRequest, AccountPasswordResetStartRequest, AccountRedeemRequest,
    AccountRegisterRequest, AccountRegisterStartRequest, AccountRegisterVerifyRequest,
    AccountSnapshot, ApiCommand, ApiCommandError, ApiCommandResult, ApiState,
    AutoCompactSettingsRequest, BeginMutation, CapabilityPrewarmRequest,
    InteractionResponseRequest, StableErrorBody, ThreadForkRequest, ThreadMetadataListRequest,
    ThreadModelRequest, ThreadNameRequest, ThreadPinRequest, ThreadReasoningEffortRequest,
    ThreadRollbackRequest, ThreadStartRequest, TurnStartRequest, TurnSteerRequest, stable_error,
};

const REQUEST_ID_HEADER: &str = "x-catalyst-request-id";

#[derive(Clone, Debug)]
pub(crate) struct CachedCommandResponse {
    status: StatusCode,
    body: CachedCommandBody,
    account_authority: Option<AccountAuthorityInvariant>,
    account_authority_confirmed: bool,
    account_replay_rejected: Arc<AtomicBool>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum CachedCommandBody {
    Json(Value),
    StableError(StableErrorBody),
}

impl crate::MutationResponseWeight for CachedCommandResponse {
    fn retained_bytes(&self) -> usize {
        match &self.body {
            CachedCommandBody::Json(body) => crate::idempotency::json_retained_bytes(body),
            CachedCommandBody::StableError(body) => {
                crate::idempotency::serialized_retained_bytes(body)
            }
        }
        .saturating_add(
            self.account_authority
                .as_ref()
                .map_or(0, |_| std::mem::size_of::<AccountAuthorityInvariant>()),
        )
        .saturating_add(std::mem::size_of::<bool>())
        .saturating_add(std::mem::size_of::<AtomicBool>())
    }
}

impl CachedCommandResponse {
    pub(crate) fn json(status: StatusCode, body: Value) -> Self {
        Self {
            status,
            body: CachedCommandBody::Json(body),
            account_authority: None,
            account_authority_confirmed: false,
            account_replay_rejected: Arc::new(AtomicBool::new(false)),
        }
    }

    fn with_account_authority(
        mut self,
        authority: AccountAuthorityInvariant,
        confirmed: bool,
    ) -> Self {
        self.account_authority = Some(authority);
        self.account_authority_confirmed = confirmed;
        self
    }
}

pub(crate) fn conversation_routes() -> Router<ApiState> {
    Router::new()
        .route("/v1/account/status", get(account_status))
        .route("/v1/account/refresh", post(account_refresh))
        .route("/v1/account/usage", get(account_usage))
        .route("/v1/account/login", post(account_login))
        .route("/v1/account/register", post(account_register))
        .route("/v1/account/redeem", post(account_redeem))
        .route("/v1/account/register-start", post(account_register_start))
        .route("/v1/account/register-verify", post(account_register_verify))
        .route(
            "/v1/account/password-reset-start",
            post(account_password_reset_start),
        )
        .route(
            "/v1/account/password-reset-complete",
            post(account_password_reset_complete),
        )
        .route("/v1/account/login-v2", post(account_login_v2))
        .route("/v1/account/logout", post(account_logout))
        .route("/v1/capabilities", get(capabilities))
        .route("/v1/launchers", get(launchers))
        .route("/v1/artifacts", get(artifacts))
        .route("/v1/artifacts/{artifact_id}/content", get(artifact_content))
        .route(
            "/v1/desktop/artifacts/{artifact_id}/export-source",
            get(artifact_export_source),
        )
        .route("/v1/capabilities/prewarm", post(capability_prewarm))
        .route(
            "/v1/context-compaction/settings",
            get(auto_compact_settings_read).post(auto_compact_settings_write),
        )
        .merge(data_source_routes::routes())
        .merge(evidence_review_routes::routes())
        .route("/v1/threads", get(thread_list).post(thread_start))
        .route(
            "/v1/threads/{thread_id}",
            get(thread_read).delete(thread_delete),
        )
        .route("/v1/threads/{thread_id}/resume", post(thread_resume))
        .route("/v1/threads/{thread_id}/compact", post(thread_compact))
        .route("/v1/threads/{thread_id}/name", post(thread_name))
        .route("/v1/threads/{thread_id}/model", post(thread_model))
        .route(
            "/v1/threads/{thread_id}/reasoning-effort",
            post(thread_reasoning_effort),
        )
        .route("/v1/threads/{thread_id}/pin", post(thread_pin))
        .route("/v1/threads/{thread_id}/archive", post(thread_archive))
        .route("/v1/threads/{thread_id}/unarchive", post(thread_unarchive))
        .route("/v1/threads/{thread_id}/fork", post(thread_fork))
        .route("/v1/threads/{thread_id}/rollback", post(thread_rollback))
        .route("/v1/thread-metadata/list", post(thread_metadata_list))
        .route("/v1/threads/{thread_id}/turns", post(turn_start))
        .route(
            "/v1/threads/{thread_id}/turns/{turn_id}/steer",
            post(turn_steer),
        )
        .route(
            "/v1/threads/{thread_id}/turns/{turn_id}/interrupt",
            post(turn_interrupt),
        )
        .route(
            "/v1/interactions/{interaction_id}/respond",
            post(interaction_respond),
        )
        .route("/v1/interactions", get(interaction_list))
}

async fn account_status(State(state): State<ApiState>) -> Response {
    Json(state.snapshot().account()).into_response()
}

async fn account_refresh(State(state): State<ApiState>, headers: HeaderMap) -> Response {
    mutation(
        &state,
        &headers,
        "account.refresh",
        ApiCommand::AccountStatus,
    )
    .await
}

async fn account_usage(State(state): State<ApiState>) -> Response {
    query(&state, ApiCommand::AccountUsageRead).await
}

async fn auto_compact_settings_read(State(state): State<ApiState>) -> Response {
    query(&state, ApiCommand::AutoCompactSettingsRead).await
}

async fn auto_compact_settings_write(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Json(request): Json<AutoCompactSettingsRequest>,
) -> Response {
    mutation(
        &state,
        &headers,
        "context-compaction.settings",
        ApiCommand::AutoCompactSettingsWrite(request),
    )
    .await
}

async fn capabilities(State(state): State<ApiState>) -> Response {
    query(&state, ApiCommand::CapabilityCatalog).await
}

async fn launchers(State(state): State<ApiState>) -> Response {
    query(&state, ApiCommand::LauncherCatalog).await
}

async fn artifacts(State(state): State<ApiState>) -> Response {
    query(&state, ApiCommand::ArtifactCatalog).await
}

async fn artifact_content(
    State(state): State<ApiState>,
    Path(artifact_id): Path<String>,
) -> Response {
    query(&state, ApiCommand::ArtifactContent { artifact_id }).await
}

async fn artifact_export_source(
    State(state): State<ApiState>,
    Path(artifact_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    if !state.desktop_host_request_is_authorized(&headers) {
        return stable_error(
            StatusCode::FORBIDDEN,
            StableErrorBody::new(
                "desktop_host_required",
                "Artifact export requires the Desktop Host.",
                Some("Save the artifact from the Catalyst desktop app."),
            ),
        );
    }
    query(&state, ApiCommand::ArtifactExportSource { artifact_id }).await
}

async fn capability_prewarm(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Json(request): Json<CapabilityPrewarmRequest>,
) -> Response {
    mutation(
        &state,
        &headers,
        "capabilities.prewarm",
        ApiCommand::CapabilityPrewarm(request),
    )
    .await
}

async fn account_login(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Json(request): Json<AccountLoginRequest>,
) -> Response {
    let fingerprint = account_login_fingerprint(&request);
    mutation_with_fingerprint(
        &state,
        &headers,
        "account.login",
        &fingerprint,
        ApiCommand::AccountLogin(request),
    )
    .await
}

async fn account_register(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Json(request): Json<AccountRegisterRequest>,
) -> Response {
    let fingerprint = account_register_fingerprint(&request);
    mutation_with_fingerprint(
        &state,
        &headers,
        "account.register",
        &fingerprint,
        ApiCommand::AccountRegister(request),
    )
    .await
}

async fn account_redeem(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Json(request): Json<AccountRedeemRequest>,
) -> Response {
    let fingerprint = account_redeem_fingerprint(&request);
    mutation_with_fingerprint(
        &state,
        &headers,
        "account.redeem",
        &fingerprint,
        ApiCommand::AccountRedeem(request),
    )
    .await
}

async fn account_register_start(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Json(request): Json<AccountRegisterStartRequest>,
) -> Response {
    let fingerprint = account_register_start_fingerprint(&request);
    mutation_with_fingerprint(
        &state,
        &headers,
        "account.registerStart",
        &fingerprint,
        ApiCommand::AccountRegisterStart(request),
    )
    .await
}

async fn account_register_verify(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Json(request): Json<AccountRegisterVerifyRequest>,
) -> Response {
    let fingerprint = account_register_verify_fingerprint(&request);
    mutation_with_fingerprint(
        &state,
        &headers,
        "account.registerVerify",
        &fingerprint,
        ApiCommand::AccountRegisterVerify(request),
    )
    .await
}

async fn account_password_reset_start(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Json(request): Json<AccountPasswordResetStartRequest>,
) -> Response {
    let fingerprint = account_password_reset_start_fingerprint(&request);
    mutation_with_fingerprint(
        &state,
        &headers,
        "account.passwordResetStart",
        &fingerprint,
        ApiCommand::AccountPasswordResetStart(request),
    )
    .await
}

async fn account_password_reset_complete(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Json(request): Json<AccountPasswordResetCompleteRequest>,
) -> Response {
    let fingerprint = account_password_reset_complete_fingerprint(&request);
    mutation_with_fingerprint(
        &state,
        &headers,
        "account.passwordResetComplete",
        &fingerprint,
        ApiCommand::AccountPasswordResetComplete(request),
    )
    .await
}

async fn account_login_v2(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Json(request): Json<AccountLoginV2Request>,
) -> Response {
    let fingerprint = account_login_v2_fingerprint(&request);
    mutation_with_fingerprint(
        &state,
        &headers,
        "account.loginV2",
        &fingerprint,
        ApiCommand::AccountLoginV2(request),
    )
    .await
}

async fn account_logout(State(state): State<ApiState>, headers: HeaderMap) -> Response {
    mutation_with_fingerprint(
        &state,
        &headers,
        "account.logout",
        "account.logout.v1",
        ApiCommand::AccountLogout,
    )
    .await
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadListQuery {
    cursor: Option<String>,
    limit: Option<u32>,
    archived: Option<bool>,
    representation: Option<ThreadListRepresentation>,
}

#[derive(Debug, Deserialize)]
enum ThreadListRepresentation {
    #[serde(rename = "summary.v1")]
    SummaryV1,
}

async fn thread_list(
    State(state): State<ApiState>,
    query_result: Result<Query<ThreadListQuery>, QueryRejection>,
) -> Response {
    let Ok(Query(query_params)) = query_result else {
        return thread_list_request_invalid();
    };
    if query_params
        .limit
        .is_some_and(|limit| !(1..=100).contains(&limit))
        || query_params
            .cursor
            .as_ref()
            .is_some_and(|cursor| cursor.is_empty() || cursor.len() > 4096)
    {
        return thread_list_request_invalid();
    }
    let command = match query_params.representation {
        Some(ThreadListRepresentation::SummaryV1) => ApiCommand::ThreadSummaryList {
            cursor: query_params.cursor,
            limit: query_params.limit,
            archived: query_params.archived,
        },
        None => ApiCommand::ThreadList {
            cursor: query_params.cursor,
            limit: query_params.limit,
            archived: query_params.archived,
        },
    };
    query(&state, command).await
}

fn thread_list_request_invalid() -> Response {
    stable_error(
        StatusCode::BAD_REQUEST,
        StableErrorBody::new(
            "thread_list_request_invalid",
            "The thread list request is invalid.",
            Some("Use a supported representation and a limit between 1 and 100."),
        ),
    )
}

async fn thread_name(
    State(state): State<ApiState>,
    Path(thread_id): Path<String>,
    headers: HeaderMap,
    Json(mut request): Json<ThreadNameRequest>,
) -> Response {
    request.name = request.name.trim().to_string();
    if request.name.is_empty() {
        return stable_error(
            StatusCode::BAD_REQUEST,
            StableErrorBody::new(
                "thread_name_blank",
                "Thread name must not be blank.",
                Some("Provide a non-blank thread name."),
            ),
        );
    }
    mutation(
        &state,
        &headers,
        &format!("thread.name:{thread_id}"),
        ApiCommand::ThreadName { thread_id, request },
    )
    .await
}

async fn thread_model(
    State(state): State<ApiState>,
    Path(thread_id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<ThreadModelRequest>,
) -> Response {
    if request.model.trim() != request.model
        || request.model.len() > 256
        || !request
            .model
            .split_once('/')
            .is_some_and(|(provider, model)| !provider.is_empty() && !model.is_empty())
    {
        return stable_error(
            StatusCode::BAD_REQUEST,
            StableErrorBody::new(
                "thread_model_invalid",
                "Thread model must be one qualified Provider/model ID.",
                Some("Refresh the Provider catalog and choose an available model."),
            ),
        );
    }
    mutation(
        &state,
        &headers,
        &format!("thread.model:{thread_id}"),
        ApiCommand::ThreadModel { thread_id, request },
    )
    .await
}

async fn thread_reasoning_effort(
    State(state): State<ApiState>,
    Path(thread_id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<ThreadReasoningEffortRequest>,
) -> Response {
    mutation(
        &state,
        &headers,
        &format!("thread.reasoning-effort:{thread_id}"),
        ApiCommand::ThreadReasoningEffort { thread_id, request },
    )
    .await
}

async fn thread_pin(
    State(state): State<ApiState>,
    Path(thread_id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<ThreadPinRequest>,
) -> Response {
    mutation(
        &state,
        &headers,
        &format!("thread.pin:{thread_id}"),
        ApiCommand::ThreadPin { thread_id, request },
    )
    .await
}

async fn thread_archive(
    State(state): State<ApiState>,
    Path(thread_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    mutation(
        &state,
        &headers,
        &format!("thread.archive:{thread_id}"),
        ApiCommand::ThreadArchive { thread_id },
    )
    .await
}

async fn thread_unarchive(
    State(state): State<ApiState>,
    Path(thread_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    mutation(
        &state,
        &headers,
        &format!("thread.unarchive:{thread_id}"),
        ApiCommand::ThreadUnarchive { thread_id },
    )
    .await
}

async fn thread_fork(
    State(state): State<ApiState>,
    Path(thread_id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<ThreadForkRequest>,
) -> Response {
    mutation(
        &state,
        &headers,
        &format!("thread.fork:{thread_id}"),
        ApiCommand::ThreadFork { thread_id, request },
    )
    .await
}

async fn thread_rollback(
    State(state): State<ApiState>,
    Path(thread_id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<ThreadRollbackRequest>,
) -> Response {
    if request.num_turns == 0 {
        return stable_error(
            StatusCode::BAD_REQUEST,
            StableErrorBody::new(
                "rollback_turn_count_invalid",
                "Rollback turn count must be greater than zero.",
                Some("Set numTurns to at least 1."),
            ),
        );
    }
    mutation(
        &state,
        &headers,
        &format!("thread.rollback:{thread_id}"),
        ApiCommand::ThreadRollback { thread_id, request },
    )
    .await
}

async fn thread_metadata_list(
    State(state): State<ApiState>,
    Json(request): Json<ThreadMetadataListRequest>,
) -> Response {
    if request.thread_ids.len() > 100 {
        return stable_error(
            StatusCode::BAD_REQUEST,
            StableErrorBody::new(
                "thread_metadata_too_many_ids",
                "At most 100 thread IDs may be requested.",
                Some("Split the request into batches of at most 100 thread IDs."),
            ),
        );
    }
    let unique = request
        .thread_ids
        .iter()
        .collect::<std::collections::BTreeSet<_>>();
    if unique.len() != request.thread_ids.len() {
        return stable_error(
            StatusCode::BAD_REQUEST,
            StableErrorBody::new(
                "thread_metadata_duplicate_id",
                "Thread metadata requests must not contain duplicate IDs.",
                Some("Remove duplicate thread IDs and retry."),
            ),
        );
    }
    query(&state, ApiCommand::ThreadMetadataList(request)).await
}

async fn thread_start(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Json(request): Json<ThreadStartRequest>,
) -> Response {
    mutation(
        &state,
        &headers,
        "thread.start",
        ApiCommand::ThreadStart(request),
    )
    .await
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadReadQuery {
    representation: Option<ThreadReadRepresentation>,
    cursor: Option<String>,
    limit: Option<u32>,
}

#[derive(Debug, Deserialize)]
enum ThreadReadRepresentation {
    #[serde(rename = "history.v1")]
    HistoryV1,
}

async fn thread_read(
    State(state): State<ApiState>,
    Path(thread_id): Path<String>,
    query_result: Result<Query<ThreadReadQuery>, QueryRejection>,
) -> Response {
    let Ok(Query(params)) = query_result else {
        return thread_history_request_invalid();
    };
    let Some(ThreadReadRepresentation::HistoryV1) = params.representation else {
        if params.cursor.is_some() || params.limit.is_some() {
            return thread_history_request_invalid();
        }
        return query(&state, ApiCommand::ThreadRead { thread_id }).await;
    };
    let limit = params.limit.unwrap_or(50);
    if thread_id.is_empty()
        || thread_id.len() > 512
        || !(1..=100).contains(&limit)
        || params
            .cursor
            .as_ref()
            .is_some_and(|cursor| cursor.is_empty() || cursor.len() > 4096)
    {
        return thread_history_request_invalid();
    }
    query(
        &state,
        ApiCommand::ThreadHistoryRead {
            thread_id,
            cursor: params.cursor,
            limit,
        },
    )
    .await
}

fn thread_history_request_invalid() -> Response {
    stable_error(
        StatusCode::BAD_REQUEST,
        StableErrorBody::new(
            "thread_history_request_invalid",
            "The thread history request is invalid.",
            Some("Use representation=history.v1 with a limit between 1 and 100."),
        ),
    )
}

async fn thread_resume(
    State(state): State<ApiState>,
    Path(thread_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    mutation(
        &state,
        &headers,
        &format!("thread.resume:{thread_id}"),
        ApiCommand::ThreadResume { thread_id },
    )
    .await
}

async fn thread_delete(
    State(state): State<ApiState>,
    Path(thread_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    mutation(
        &state,
        &headers,
        &format!("thread.delete:{thread_id}"),
        ApiCommand::ThreadDelete { thread_id },
    )
    .await
}

async fn thread_compact(
    State(state): State<ApiState>,
    Path(thread_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    mutation(
        &state,
        &headers,
        &format!("thread.compact:{thread_id}"),
        ApiCommand::ThreadCompact { thread_id },
    )
    .await
}

async fn turn_start(
    State(state): State<ApiState>,
    Path(thread_id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<TurnStartRequest>,
) -> Response {
    let Some(request_id) = request_id(&headers) else {
        return request_id_required();
    };
    let fingerprint = request.idempotency_fingerprint();
    mutation_with_id_fingerprint_event(
        &state,
        &format!("turn.start:{thread_id}"),
        request_id.clone(),
        &fingerprint,
        ApiCommand::TurnStart {
            client_request_id: request_id,
            thread_id,
            request,
        },
        None,
    )
    .await
}

async fn turn_steer(
    State(state): State<ApiState>,
    Path((thread_id, turn_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(request): Json<TurnSteerRequest>,
) -> Response {
    let Some(request_id) = request_id(&headers) else {
        return request_id_required();
    };
    let fingerprint = request.idempotency_fingerprint();
    mutation_with_id_fingerprint_event(
        &state,
        &format!("turn.steer:{thread_id}:{turn_id}"),
        request_id.clone(),
        &fingerprint,
        ApiCommand::TurnSteer {
            client_request_id: request_id,
            thread_id,
            turn_id,
            request,
        },
        None,
    )
    .await
}

async fn turn_interrupt(
    State(state): State<ApiState>,
    Path((thread_id, turn_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    mutation(
        &state,
        &headers,
        &format!("turn.interrupt:{thread_id}:{turn_id}"),
        ApiCommand::TurnInterrupt { thread_id, turn_id },
    )
    .await
}

async fn interaction_respond(
    State(state): State<ApiState>,
    Path(interaction_id): Path<String>,
    headers: HeaderMap,
    Json(response): Json<InteractionResponseRequest>,
) -> Response {
    mutation(
        &state,
        &headers,
        &format!("interaction.respond:{interaction_id}"),
        ApiCommand::InteractionRespond {
            interaction_id,
            response,
        },
    )
    .await
}

async fn interaction_list(State(state): State<ApiState>) -> Response {
    query(&state, ApiCommand::InteractionList).await
}

pub(crate) async fn query(state: &ApiState, command: ApiCommand) -> Response {
    if state.product_authority_is_degraded() && !degraded_read_command(&command) {
        return degraded_authority_error();
    }
    let Some(port) = state.command_port() else {
        return stable_error(
            StatusCode::SERVICE_UNAVAILABLE,
            StableErrorBody::new(
                "command_port_unavailable",
                "Catalyst command service is unavailable.",
                Some("Retry after the Local Backend is ready."),
            ),
        );
    };
    match port.execute(command).await {
        Ok(result) => {
            apply_account(state, &result, true);
            let snapshot = state.snapshot();
            cached_response(result, &snapshot.account()).into_response()
        }
        Err(error) => command_error(error),
    }
}

async fn mutation(
    state: &ApiState,
    headers: &HeaderMap,
    scope: &str,
    command: ApiCommand,
) -> Response {
    let Some(request_id) = request_id(headers) else {
        return request_id_required();
    };
    mutation_with_id(state, scope, request_id, command).await
}

async fn mutation_with_fingerprint(
    state: &ApiState,
    headers: &HeaderMap,
    scope: &str,
    fingerprint: &str,
    command: ApiCommand,
) -> Response {
    let Some(request_id) = request_id(headers) else {
        return request_id_required();
    };
    mutation_with_id_event_mode(
        state,
        scope,
        None,
        request_id,
        fingerprint,
        command,
        None,
        false,
    )
    .await
}

async fn mutation_with_id(
    state: &ApiState,
    scope: &str,
    request_id: String,
    command: ApiCommand,
) -> Response {
    mutation_with_id_event(state, scope, request_id, command, None).await
}

pub(crate) async fn mutation_with_id_event(
    state: &ApiState,
    scope: &str,
    request_id: String,
    command: ApiCommand,
    event: Option<(&'static str, Value)>,
) -> Response {
    mutation_with_id_event_mode(state, scope, None, request_id, "", command, event, false).await
}

pub(crate) async fn mutation_with_id_event_exclusive(
    state: &ApiState,
    scope: &str,
    exclusion_scope: &str,
    request_id: String,
    command: ApiCommand,
    event: Option<(&'static str, Value)>,
) -> Response {
    mutation_with_id_event_mode(
        state,
        scope,
        Some(exclusion_scope),
        request_id,
        "",
        command,
        event,
        false,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn mutation_with_id_event_mode(
    state: &ApiState,
    scope: &str,
    exclusion_scope: Option<&str>,
    request_id: String,
    fingerprint: &str,
    command: ApiCommand,
    event: Option<(&'static str, Value)>,
    revalidate_completed: bool,
) -> Response {
    if state.product_authority_is_degraded() && !degraded_recovery_command(&command) {
        return degraded_authority_error();
    }
    let ledger = state.mutation_ledger();
    let authority = state.capture_mutation_authority();
    let authority_scoped = !scope.starts_with("account.");
    let no_content_account_recovery = no_content_account_recovery_command(&command);
    let authority_scope = if authority_scoped {
        authority.ledger_scope(scope)
    } else {
        authority.account_transition_scope(scope)
    };
    let authority_exclusion_scope = exclusion_scope.map(|scope| {
        if authority_scoped {
            authority.ledger_scope(scope)
        } else {
            authority.account_transition_scope(scope)
        }
    });
    let begin = if let Some(exclusion_scope) = exclusion_scope {
        let exclusion_scope = authority_exclusion_scope
            .as_deref()
            .unwrap_or(exclusion_scope);
        ledger.begin_exclusive(&authority_scope, exclusion_scope, &request_id)
    } else {
        ledger.begin_with_fingerprint(&authority_scope, &request_id, fingerprint)
    };
    match begin {
        BeginMutation::FingerprintMismatch => stable_error(
            StatusCode::CONFLICT,
            StableErrorBody::new(
                "idempotency_fingerprint_mismatch",
                "This request ID was already used for a different mutation.",
                Some("Generate a new request ID for the changed mutation."),
            ),
        ),
        BeginMutation::InFlight => stable_error(
            StatusCode::CONFLICT,
            StableErrorBody::new(
                "request_in_flight",
                "A request with this ID is already in flight.",
                Some("Wait for the original request to complete."),
            ),
        ),
        BeginMutation::ResourceInFlight => stable_error(
            StatusCode::CONFLICT,
            StableErrorBody::new(
                "resource_mutation_in_flight",
                "Another mutation for this resource is already in flight.",
                Some("Wait for the active resource mutation to complete."),
            ),
        ),
        BeginMutation::Replay(response) if !revalidate_completed => {
            let current = if authority_scoped {
                state.mutation_authority_is_current(&authority)
            } else if !requires_core_replay_validation(&command) {
                // Password recovery may complete while the local Product Account projection is
                // one transition behind; its idempotent replay must remain available.
                response.replay_account_authority(state).is_some()
            } else {
                let expected = response.replay_account_authority(state);
                let core_current = match (state.command_port(), expected) {
                    (Some(port), Some(expected)) => {
                        port.validate_account_authority_invariant(expected).await
                    }
                    _ => false,
                };
                core_current
            };
            if current {
                response.into_response()
            } else {
                if !authority_scoped {
                    response.reject_account_replay();
                }
                account_changed()
            }
        }
        BeginMutation::ReplayUnavailable if !revalidate_completed => stable_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            StableErrorBody::new(
                "idempotency_state_lost",
                "Mutation replay state is no longer available.",
                Some("Refresh authoritative state before retrying."),
            ),
        ),
        BeginMutation::Replay(_) | BeginMutation::ReplayUnavailable => {
            let Some(port) = state.command_port() else {
                return stable_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    StableErrorBody::new(
                        "command_port_unavailable",
                        "Catalyst command service is unavailable.",
                        Some("Retry after the Local Backend is ready."),
                    ),
                );
            };
            let result = if authority_scoped {
                let Some(expected) = authority.expected_account_authority() else {
                    return account_changed();
                };
                port.execute_for_account_authority(command, expected).await
            } else {
                port.execute(command).await
            };
            match result {
                Ok(result) => {
                    let response = cached_response(result, authority.account());
                    if authority_scoped && !state.mutation_authority_is_current(&authority) {
                        account_changed()
                    } else {
                        response.into_response()
                    }
                }
                Err(error) => command_error(error),
            }
        }
        BeginMutation::Started => {
            let Some(port) = state.command_port() else {
                ledger.abort(&authority_scope, &request_id);
                return stable_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    StableErrorBody::new(
                        "command_port_unavailable",
                        "Catalyst command service is unavailable.",
                        Some("Retry after the Local Backend is ready."),
                    ),
                );
            };
            let result = if authority_scoped {
                let Some(expected) = authority.expected_account_authority() else {
                    ledger.abort(&authority_scope, &request_id);
                    return account_changed();
                };
                port.execute_for_account_authority(command, expected).await
            } else {
                port.execute(command).await
            };
            match result {
                Ok(result) => {
                    let account_applied = apply_account(state, &result, scope == "account.refresh");
                    let response = cached_response(result, authority.account());
                    let response = if no_content_account_recovery {
                        response.with_account_authority(
                            AccountAuthorityInvariant::from_account(authority.account()),
                            true,
                        )
                    } else {
                        response
                    };
                    if ledger
                        .complete(&authority_scope, &request_id, &response)
                        .is_err()
                    {
                        return stable_error(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            StableErrorBody::new(
                                "idempotency_state_lost",
                                "Mutation idempotency state was lost.",
                                Some("Refresh authoritative state before retrying."),
                            ),
                        );
                    }
                    let current = if authority_scoped {
                        state.mutation_authority_is_current(&authority)
                    } else if no_content_account_recovery {
                        state.mutation_authority_is_current(&authority)
                    } else {
                        account_applied && response.matches_current_account(state)
                    };
                    if !current {
                        if !authority_scoped {
                            response.reject_account_replay();
                        }
                        return account_changed();
                    }
                    if let Some((kind, payload)) = event
                        && state
                            .publish_event_for_authority(&authority, kind, payload)
                            .is_none()
                    {
                        if !authority_scoped {
                            response.reject_account_replay();
                        }
                        return account_changed();
                    }
                    if authority_scoped && !state.mutation_authority_is_current(&authority) {
                        account_changed()
                    } else {
                        response.into_response()
                    }
                }
                Err(error) => {
                    ledger.abort(&authority_scope, &request_id);
                    command_error(error)
                }
            }
        }
    }
}

fn degraded_read_command(command: &ApiCommand) -> bool {
    if matches!(
        command,
        ApiCommand::EvidenceReview {
            operation: crate::EvidenceReviewOperation::Read,
            ..
        }
    ) {
        return true;
    }
    matches!(
        command,
        ApiCommand::TelemetryRecord(_)
            | ApiCommand::ThreadList { .. }
            | ApiCommand::ThreadSummaryList { .. }
            | ApiCommand::ThreadRead { .. }
            | ApiCommand::ThreadHistoryRead { .. }
            | ApiCommand::ThreadMetadataList(_)
            | ApiCommand::ArtifactCatalog
            | ApiCommand::ArtifactContent { .. }
            | ApiCommand::ArtifactExportSource { .. }
    )
}

fn degraded_recovery_command(command: &ApiCommand) -> bool {
    matches!(
        command,
        ApiCommand::AccountStatus
            | ApiCommand::AccountLogin(_)
            | ApiCommand::AccountRegister(_)
            | ApiCommand::AccountRedeem(_)
            | ApiCommand::AccountRegisterStart(_)
            | ApiCommand::AccountRegisterVerify(_)
            | ApiCommand::AccountPasswordResetStart(_)
            | ApiCommand::AccountPasswordResetComplete(_)
            | ApiCommand::AccountLoginV2(_)
            | ApiCommand::AccountLogout
    )
}

fn no_content_account_recovery_command(command: &ApiCommand) -> bool {
    matches!(
        command,
        ApiCommand::AccountRegisterStart(_)
            | ApiCommand::AccountRegisterVerify(_)
            | ApiCommand::AccountPasswordResetStart(_)
            | ApiCommand::AccountPasswordResetComplete(_)
    )
}

fn requires_core_replay_validation(command: &ApiCommand) -> bool {
    matches!(
        command,
        ApiCommand::AccountRegisterStart(_) | ApiCommand::AccountRegisterVerify(_)
    )
}

fn degraded_authority_error() -> Response {
    stable_error(
        StatusCode::SERVICE_UNAVAILABLE,
        StableErrorBody::new(
            "product_account_authority_unavailable",
            "Catalyst account authority is temporarily unavailable.",
            Some("Reconnect to revalidate the Product Account before retrying."),
        ),
    )
}

pub(crate) async fn mutation_with_id_fingerprint_event(
    state: &ApiState,
    scope: &str,
    request_id: String,
    fingerprint: &str,
    command: ApiCommand,
    event: Option<(&'static str, Value)>,
) -> Response {
    mutation_with_id_event_mode(
        state,
        scope,
        None,
        request_id,
        fingerprint,
        command,
        event,
        false,
    )
    .await
}

pub(crate) async fn durable_mutation_with_id_fingerprint_event(
    state: &ApiState,
    scope: &str,
    request_id: String,
    fingerprint: &str,
    command: ApiCommand,
    event: Option<(&'static str, Value)>,
) -> Response {
    mutation_with_id_event_mode(
        state,
        scope,
        None,
        request_id,
        fingerprint,
        command,
        event,
        true,
    )
    .await
}

pub(crate) fn request_id(headers: &HeaderMap) -> Option<String> {
    headers
        .get(REQUEST_ID_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 128)
        .map(str::to_owned)
}

pub(crate) fn request_id_required() -> Response {
    stable_error(
        StatusCode::BAD_REQUEST,
        StableErrorBody::new(
            "request_id_required",
            "A valid X-Catalyst-Request-Id header is required.",
            Some("Generate one stable request ID for this mutation."),
        ),
    )
}

fn apply_account(state: &ApiState, result: &ApiCommandResult, publish_legacy_claim: bool) -> bool {
    let outcome = match result {
        ApiCommandResult::AccountCommand(outcome) => outcome,
        _ => return true,
    };
    if !state.apply_account(outcome.account().clone()) {
        return false;
    }
    if publish_legacy_claim && outcome.claimed_thread_count() > 0 {
        const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
        let resource_count = u64::try_from(outcome.claimed_thread_count())
            .unwrap_or(MAX_SAFE_INTEGER)
            .min(MAX_SAFE_INTEGER);
        state.publish_event(
            "legacyHistory.claimed",
            serde_json::json!({"schemaVersion": 1, "resourceCount": resource_count}),
        );
    }
    true
}

fn account_login_fingerprint(request: &AccountLoginRequest) -> String {
    let (email, password) = request.clone().into_parts();
    sensitive_fingerprint("catalyst.account.login.v1", &[email, password])
}

fn account_register_fingerprint(request: &AccountRegisterRequest) -> String {
    let (name, email, password, invite_code) = request.clone().into_parts();
    sensitive_fingerprint(
        "catalyst.account.register.v1",
        &[name, email, password, invite_code],
    )
}

fn account_redeem_fingerprint(request: &AccountRedeemRequest) -> String {
    sensitive_fingerprint(
        "catalyst.account.redeem.v1",
        &[request.clone().into_invite_code()],
    )
}

fn account_register_start_fingerprint(request: &AccountRegisterStartRequest) -> String {
    let (name, email, password) = request.clone().into_parts();
    sensitive_fingerprint(
        "catalyst.account.registerStart.v1",
        &[name, email, password],
    )
}

fn account_register_verify_fingerprint(request: &AccountRegisterVerifyRequest) -> String {
    let (email, otp) = request.clone().into_parts();
    sensitive_fingerprint("catalyst.account.registerVerify.v1", &[email, otp])
}

fn account_password_reset_start_fingerprint(request: &AccountPasswordResetStartRequest) -> String {
    sensitive_fingerprint(
        "catalyst.account.passwordResetStart.v1",
        &[request.clone().into_email()],
    )
}

fn account_password_reset_complete_fingerprint(
    request: &AccountPasswordResetCompleteRequest,
) -> String {
    let (email, otp, password) = request.clone().into_parts();
    sensitive_fingerprint(
        "catalyst.account.passwordResetComplete.v1",
        &[email, otp, password],
    )
}

fn account_login_v2_fingerprint(request: &AccountLoginV2Request) -> String {
    let (email, password) = request.clone().into_parts();
    sensitive_fingerprint("catalyst.account.loginV2.v1", &[email, password])
}

fn sensitive_fingerprint<const N: usize>(domain: &str, fields: &[String; N]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(domain.as_bytes());
    for field in fields {
        hasher.update(u64::try_from(field.len()).unwrap_or(u64::MAX).to_be_bytes());
        hasher.update(field.as_bytes());
    }
    format!("sha256:{:x}", hasher.finalize())
}

fn account_changed() -> Response {
    stable_error(
        StatusCode::CONFLICT,
        StableErrorBody::new(
            "account_changed",
            "The Product Account changed while the mutation was running.",
            Some("Refresh authoritative account state and retry."),
        ),
    )
}

fn cached_response(
    result: ApiCommandResult,
    captured_account: &AccountSnapshot,
) -> CachedCommandResponse {
    let status = match &result {
        ApiCommandResult::AccountNoContent(_) | ApiCommandResult::NoContent => {
            StatusCode::NO_CONTENT
        }
        ApiCommandResult::MutationAppliedRefreshRequired => StatusCode::SERVICE_UNAVAILABLE,
        ApiCommandResult::MutationAppliedStateConflict => StatusCode::CONFLICT,
        _ => StatusCode::OK,
    };
    let mut account_authority = AccountAuthorityInvariant::from_account(captured_account);
    let mut account_authority_confirmed = false;
    let body = match result {
        ApiCommandResult::AccountCommand(outcome) => {
            let (account, claimed_thread_count) = outcome.into_parts();
            account_authority = AccountAuthorityInvariant::from_account(&account);
            account_authority_confirmed = true;
            let mut body = serialize(account);
            if claimed_thread_count > 0 {
                body["legacyHistoryRecovered"] = Value::Bool(true);
            }
            body
        }
        ApiCommandResult::AccountUsage(usage) => serialize(usage),
        ApiCommandResult::Providers(providers) => serialize(providers),
        ApiCommandResult::Credentials(credentials) => serialize(credentials),
        ApiCommandResult::CredentialMutation(result) => serialize(result),
        ApiCommandResult::CredentialDeleted(result) => serialize(result),
        ApiCommandResult::Capabilities(data) => json!({"data": data}),
        ApiCommandResult::Launchers(launchers) => serialize(launchers),
        ApiCommandResult::Artifacts(artifacts) => serialize(artifacts),
        ApiCommandResult::ArtifactContent(content) => serialize(content),
        ApiCommandResult::ArtifactExportSource(source) => serialize(source),
        ApiCommandResult::EvidenceReview(review) => serialize(review),
        ApiCommandResult::CapabilityPrewarm(result) => serialize(result),
        ApiCommandResult::IntegrationCatalog(catalog) => serialize(catalog),
        ApiCommandResult::IntegrationMcp(inventory) => serialize(inventory),
        ApiCommandResult::McpOauthStart(oauth) => serialize(oauth),
        ApiCommandResult::ThreadSkillDefaults(defaults) => serialize(defaults),
        ApiCommandResult::ThreadPluginGrants(grants) => serialize(grants),
        ApiCommandResult::AutoCompactSettings(settings) => serialize(settings),
        ApiCommandResult::Threads(threads) => serialize(threads),
        ApiCommandResult::ThreadSummaries(threads) => serialize(threads),
        ApiCommandResult::ThreadMetadata(metadata) => serialize(metadata),
        ApiCommandResult::TaskDataSources(sources) => serialize(sources),
        ApiCommandResult::ThreadMetadataList(metadata) => serialize(metadata),
        ApiCommandResult::Thread(thread) => serialize(thread),
        ApiCommandResult::ThreadHistory(page) => serialize(page),
        ApiCommandResult::Turn(turn) => serialize(turn),
        ApiCommandResult::Interactions(data) => json!({"data": data}),
        ApiCommandResult::Projects(data) => json!({"data": data}),
        ApiCommandResult::Project(project) => serialize(project),
        ApiCommandResult::Tasks(data) => json!({"data": data}),
        ApiCommandResult::Task(task) => serialize(task),
        ApiCommandResult::Placement(placement) => serialize(placement),
        ApiCommandResult::FilePage(page) => serialize(page),
        ApiCommandResult::FileInvalidations(invalidations) => serialize(invalidations),
        ApiCommandResult::FileSearch(search) => serialize(search),
        ApiCommandResult::FileRootHost(root) => serialize(root),
        ApiCommandResult::ThreadCompacted { .. } => json!({}),
        ApiCommandResult::MutationAppliedRefreshRequired => {
            return CachedCommandResponse {
                status,
                body: CachedCommandBody::StableError(StableErrorBody::new(
                    "integration_refresh_required",
                    "The integration mutation was applied, but authoritative state could not be refreshed.",
                    Some("Refresh authoritative integration state before any new mutation."),
                )),
                account_authority: Some(AccountAuthorityInvariant::from_account(captured_account)),
                account_authority_confirmed: false,
                account_replay_rejected: Arc::new(AtomicBool::new(false)),
            };
        }
        ApiCommandResult::MutationAppliedStateConflict => {
            return CachedCommandResponse {
                status,
                body: CachedCommandBody::StableError(StableErrorBody::new(
                    "integration_state_conflict",
                    "The integration mutation was applied with a different authoritative state.",
                    Some("Refresh authoritative integration state before retrying."),
                )),
                account_authority: Some(AccountAuthorityInvariant::from_account(captured_account)),
                account_authority_confirmed: false,
                account_replay_rejected: Arc::new(AtomicBool::new(false)),
            };
        }
        ApiCommandResult::AccountNoContent(authority) => {
            account_authority_confirmed = authority == account_authority;
            account_authority = authority;
            Value::Null
        }
        ApiCommandResult::NoContent => Value::Null,
        ApiCommandResult::Empty => json!({}),
    };
    CachedCommandResponse::json(status, body)
        .with_account_authority(account_authority, account_authority_confirmed)
}

impl IntoResponse for CachedCommandResponse {
    fn into_response(self) -> Response {
        match self.body {
            CachedCommandBody::Json(_) if self.status == StatusCode::NO_CONTENT => {
                self.status.into_response()
            }
            CachedCommandBody::Json(body) => (self.status, Json(body)).into_response(),
            CachedCommandBody::StableError(body) => stable_error(self.status, body),
        }
    }
}

impl CachedCommandResponse {
    fn matches_current_account(&self, state: &ApiState) -> bool {
        self.account_authority_confirmed
            && self
                .account_authority
                .as_ref()
                .is_some_and(|authority| authority.matches(&state.snapshot().account()))
    }

    fn replay_account_authority(&self, state: &ApiState) -> Option<AccountAuthorityInvariant> {
        (!self.account_replay_rejected.load(Ordering::Acquire)
            && self.matches_current_account(state))
        .then(|| self.account_authority.clone())
        .flatten()
    }

    fn reject_account_replay(&self) {
        self.account_replay_rejected.store(true, Ordering::Release);
    }
}

fn command_error(error: ApiCommandError) -> Response {
    stable_error(
        StatusCode::from_u16(error.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        StableErrorBody {
            code: error.code,
            message: error.message,
            action: error.action,
            retryable: error.retryable,
            diagnostic: error.diagnostic,
        },
    )
}

fn serialize(value: impl Serialize) -> Value {
    serde_json::to_value(value).unwrap_or_else(|_| json!({}))
}

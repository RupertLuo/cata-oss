use axum::body::Bytes;
use axum::extract::rejection::BytesRejection;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};

use crate::conversation_routes::{request_id, request_id_required};
use crate::{
    ApiState, BeginMutation, MutationResponseWeight, StableErrorBody, TodoAiCreateRequest,
    TodoListResource, TodoListUpdateRequest, TodoPortError, stable_error,
};

const MAX_TODO_REQUEST_BYTES: usize = 11 * 1024 * 1024;

#[derive(Clone, Debug)]
pub(crate) struct CachedTodoMutation(pub TodoListResource);

impl MutationResponseWeight for CachedTodoMutation {
    fn retained_bytes(&self) -> usize {
        crate::idempotency::serialized_retained_bytes(&self.0)
    }
}

pub(crate) fn todo_routes() -> Router<ApiState> {
    Router::new()
        .route("/v1/todos", get(read_todos).put(update_todos))
        .route("/v1/todos/ai-create", axum::routing::post(ai_create))
        .layer(DefaultBodyLimit::max(MAX_TODO_REQUEST_BYTES))
}

async fn read_todos(State(state): State<ApiState>) -> Response {
    let Some(account_id) = state.active_account_id() else {
        return unavailable_authority();
    };
    let Some(port) = state.todo_port() else {
        return port_error(TodoPortError::unavailable());
    };
    match port.read(account_id).await {
        Ok(resource) => Json(resource).into_response(),
        Err(error) => port_error(error),
    }
}

async fn update_todos(
    State(state): State<ApiState>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    mutate::<TodoListUpdateRequest>(
        state,
        headers,
        body,
        "todos.update",
        |port, account, request| Box::pin(async move { port.update(account, request).await }),
    )
    .await
}

async fn ai_create(
    State(state): State<ApiState>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    mutate::<TodoAiCreateRequest>(
        state,
        headers,
        body,
        "todos.ai-create",
        |port, account, request| Box::pin(async move { port.ai_create(account, request).await }),
    )
    .await
}

async fn mutate<T>(
    state: ApiState,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
    resource_scope: &'static str,
    operation: impl FnOnce(
        std::sync::Arc<dyn crate::TodoPort>,
        String,
        T,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<TodoListResource, TodoPortError>> + Send>,
    >,
) -> Response
where
    T: serde::de::DeserializeOwned,
{
    let Some(request_id) = request_id(&headers) else {
        return request_id_required();
    };
    let Ok(body) = body else {
        return invalid_request();
    };
    let Ok(request) = serde_json::from_slice::<T>(&body) else {
        return invalid_request();
    };
    let Some((authority, account_id)) = state.capture_active_mutation_authority() else {
        return unavailable_authority();
    };
    let Some(port) = state.todo_port() else {
        return port_error(TodoPortError::unavailable());
    };
    let scope = authority.ledger_scope(resource_scope);
    let fingerprint = String::from_utf8_lossy(&body);
    let ledger = state.todo_mutation_ledger();
    match ledger.begin_with_fingerprint(&scope, &request_id, &fingerprint) {
        BeginMutation::Replay(cached) => Json(cached.0).into_response(),
        BeginMutation::Started => match operation(port, account_id, request).await {
            Ok(resource) => {
                if !state.mutation_authority_is_current(&authority) {
                    ledger.abort(&scope, &request_id);
                    return unavailable_authority();
                }
                if ledger
                    .complete(&scope, &request_id, &CachedTodoMutation(resource.clone()))
                    .is_err()
                {
                    return idempotency_lost();
                }
                state.publish_event_for_authority(
                    &authority,
                    "todos.updated",
                    serde_json::to_value(&resource).unwrap_or_else(|_| serde_json::json!({})),
                );
                Json(resource).into_response()
            }
            Err(error) => {
                ledger.abort(&scope, &request_id);
                port_error(error)
            }
        },
        BeginMutation::InFlight | BeginMutation::ResourceInFlight => stable_error(
            StatusCode::CONFLICT,
            StableErrorBody::new(
                "request_in_flight",
                "This request is already in flight.",
                Some("Wait for it to finish."),
            ),
        ),
        BeginMutation::ReplayUnavailable => idempotency_lost(),
        BeginMutation::FingerprintMismatch => stable_error(
            StatusCode::CONFLICT,
            StableErrorBody::new(
                "request_id_payload_mismatch",
                "This request ID was used for different todo data.",
                Some("Retry with a new request ID."),
            ),
        ),
    }
}

fn invalid_request() -> Response {
    port_error(TodoPortError::invalid_input())
}

fn unavailable_authority() -> Response {
    stable_error(
        StatusCode::CONFLICT,
        StableErrorBody::new(
            "product_account_not_active",
            "An active product account is required.",
            Some("Sign in and retry."),
        ),
    )
}

fn idempotency_lost() -> Response {
    stable_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        StableErrorBody::new(
            "idempotency_state_lost",
            "Todo mutation replay state is unavailable.",
            Some("Refresh todos before retrying."),
        ),
    )
}

fn port_error(error: TodoPortError) -> Response {
    stable_error(
        StatusCode::from_u16(error.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        StableErrorBody::new(error.code(), error.message(), Some(error.action())),
    )
}

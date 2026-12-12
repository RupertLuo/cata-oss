use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Json, Router};

use crate::conversation_routes::{mutation_with_id_event, query, request_id, request_id_required};
use crate::{ApiCommand, ApiState, CredentialStoreRequest, StableErrorBody, stable_error};

pub(crate) fn provider_routes() -> Router<ApiState> {
    Router::new()
        .route("/v1/providers", get(provider_list))
        .route("/v1/credentials", get(credential_list))
        .route(
            "/v1/credentials/{provider_id}/store",
            post(credential_store),
        )
        .route(
            "/v1/credentials/{provider_id}/revalidate",
            post(credential_revalidate),
        )
        .route(
            "/v1/credentials/{provider_id}",
            axum::routing::delete(credential_delete),
        )
}

async fn provider_list(State(state): State<ApiState>) -> Response {
    if let Some(response) = require_active_account(&state) {
        return response;
    }
    query(&state, ApiCommand::ProviderList).await
}

async fn credential_list(State(state): State<ApiState>) -> Response {
    if let Some(response) = require_active_account(&state) {
        return response;
    }
    query(&state, ApiCommand::CredentialList).await
}

async fn credential_store(
    State(state): State<ApiState>,
    Path(provider_id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<CredentialStoreRequest>,
) -> Response {
    let Some(request_id) = request_id(&headers) else {
        return request_id_required();
    };
    if let Some(response) = validate_mutation(&state, &provider_id) {
        return response;
    }
    if !request.is_valid() {
        return stable_error(
            StatusCode::BAD_REQUEST,
            StableErrorBody::new(
                "credential_value_invalid",
                "Credential value must be non-blank and within the supported size.",
                Some("Enter a valid provider Credential and retry."),
            ),
        );
    }
    credential_mutation(state, provider_id, request_id, "store", |provider_id| {
        ApiCommand::CredentialStore {
            provider_id,
            request,
        }
    })
    .await
}

async fn credential_revalidate(
    State(state): State<ApiState>,
    Path(provider_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(request_id) = request_id(&headers) else {
        return request_id_required();
    };
    if !body.is_empty() {
        return unexpected_body();
    }
    if let Some(response) = validate_mutation(&state, &provider_id) {
        return response;
    }
    credential_mutation(
        state,
        provider_id,
        request_id,
        "revalidate",
        |provider_id| ApiCommand::CredentialRevalidate { provider_id },
    )
    .await
}

async fn credential_delete(
    State(state): State<ApiState>,
    Path(provider_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(request_id) = request_id(&headers) else {
        return request_id_required();
    };
    if !body.is_empty() {
        return unexpected_body();
    }
    if let Some(response) = validate_mutation(&state, &provider_id) {
        return response;
    }
    credential_mutation(state, provider_id, request_id, "delete", |provider_id| {
        ApiCommand::CredentialDelete { provider_id }
    })
    .await
}

async fn credential_mutation(
    state: ApiState,
    provider_id: String,
    request_id: String,
    operation: &'static str,
    command: impl FnOnce(String) -> ApiCommand,
) -> Response {
    let scope = format!("credential.{operation}:{provider_id}");
    mutation_with_id_event(
        &state,
        &scope,
        request_id,
        command(provider_id.clone()),
        Some((
            "catalog.updated",
            serde_json::json!({"providerId": provider_id}),
        )),
    )
    .await
}

fn validate_mutation(state: &ApiState, provider_id: &str) -> Option<Response> {
    require_active_account(state).or_else(|| {
        if valid_provider_id(provider_id) {
            None
        } else {
            Some(stable_error(
                StatusCode::BAD_REQUEST,
                StableErrorBody::new(
                    "provider_id_invalid",
                    "Provider ID is invalid.",
                    Some("Refresh the Provider catalog and retry."),
                ),
            ))
        }
    })
}

fn require_active_account(state: &ApiState) -> Option<Response> {
    (!state.account_is_active()).then(|| {
        stable_error(
            StatusCode::CONFLICT,
            StableErrorBody::new(
                "active_account_required",
                "An active Catalyst account is required.",
                Some("Sign in with an active account and retry."),
            ),
        )
    })
}

fn valid_provider_id(provider_id: &str) -> bool {
    let bytes = provider_id.as_bytes();
    provider_id.len() <= 128
        && bytes.first().is_some_and(u8::is_ascii_lowercase)
        && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
        && bytes.iter().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'-' | b'_' | b'.')
        })
}

fn unexpected_body() -> Response {
    stable_error(
        StatusCode::BAD_REQUEST,
        StableErrorBody::new(
            "request_body_not_allowed",
            "This Credential operation does not accept a request body.",
            Some("Retry the operation without a request body."),
        ),
    )
}

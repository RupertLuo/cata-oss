use std::collections::BTreeSet;

use axum::body::Bytes;
use axum::extract::rejection::BytesRejection;
use axum::extract::rejection::JsonRejection;
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Json, Router};

use crate::conversation_routes::{
    mutation_with_id_event_exclusive, query, request_id, request_id_required,
};
use crate::{
    ApiCommand, ApiState, McpServerTransportRequest, McpServerUpsertRequest, SkillEnabledRequest,
    StableErrorBody, ThreadPluginGrantsUpdateRequest, ThreadSkillDefaultsUpdateRequest,
    stable_error,
};

const INTEGRATION_BODY_LIMIT: usize = 64 * 1024;

pub(crate) fn integration_routes() -> Router<ApiState> {
    Router::new()
        .route("/v1/integrations/catalog", get(catalog))
        .route("/v1/integrations/mcp", get(mcp_inventory))
        .route(
            "/v1/integrations/mcp/{name}",
            axum::routing::put(mcp_upsert).delete(mcp_remove),
        )
        .route("/v1/integrations/mcp/{name}/oauth", post(mcp_oauth))
        .route("/v1/integrations/mcp/reload", post(mcp_reload))
        .route(
            "/v1/integrations/plugins/{plugin_id}/install",
            post(plugin_install),
        )
        .route(
            "/v1/integrations/plugins/{plugin_id}",
            axum::routing::delete(plugin_uninstall),
        )
        .route(
            "/v1/integrations/skills/{name}/enabled",
            post(skill_enabled),
        )
        .route(
            "/v1/threads/{thread_id}/skill-defaults",
            get(skill_defaults_read).put(skill_defaults_update),
        )
        .route(
            "/v1/threads/{thread_id}/plugin-grants",
            get(plugin_grants_read).put(plugin_grants_update),
        )
        .layer(DefaultBodyLimit::max(INTEGRATION_BODY_LIMIT))
}

async fn catalog(State(state): State<ApiState>) -> Response {
    query(&state, ApiCommand::IntegrationCatalog).await
}

async fn mcp_inventory(State(state): State<ApiState>) -> Response {
    query(&state, ApiCommand::IntegrationMcp).await
}

async fn mcp_upsert(
    State(state): State<ApiState>,
    Path(name): Path<String>,
    headers: HeaderMap,
    payload: Result<Json<McpServerUpsertRequest>, JsonRejection>,
) -> Response {
    if !valid_identifier(&name, 64) {
        return invalid_id();
    }
    let Ok(Json(request)) = payload else {
        return invalid_body();
    };
    if !valid_mcp_request(&request) {
        return invalid_body();
    }
    integration_mutation(
        &state,
        &headers,
        &format!("integration.mcp.upsert:{name}"),
        "integration.mcp:*",
        ApiCommand::McpServerUpsert {
            name: name.clone(),
            request,
        },
        serde_json::json!({"scope": "mcp", "name": name}),
    )
    .await
}

async fn mcp_remove(
    State(state): State<ApiState>,
    Path(name): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    if !valid_identifier(&name, 64) {
        return invalid_id();
    }
    if !valid_empty_body_result(body) {
        return invalid_body();
    }
    integration_mutation(
        &state,
        &headers,
        &format!("integration.mcp.remove:{name}"),
        "integration.mcp:*",
        ApiCommand::McpServerRemove { name: name.clone() },
        serde_json::json!({"scope": "mcp", "name": name}),
    )
    .await
}

async fn mcp_oauth(
    State(state): State<ApiState>,
    Path(name): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    if !valid_identifier(&name, 64) {
        return invalid_id();
    }
    if !valid_empty_body_result(body) {
        return invalid_body();
    }
    integration_mutation(
        &state,
        &headers,
        &format!("integration.mcp.oauth:{name}"),
        "integration.mcp:*",
        ApiCommand::McpOauthStart { name: name.clone() },
        serde_json::json!({"scope": "mcpOauth", "name": name}),
    )
    .await
}

async fn mcp_reload(
    State(state): State<ApiState>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    if !valid_empty_body_result(body) {
        return invalid_body();
    }
    integration_mutation(
        &state,
        &headers,
        "integration.mcp.reload",
        "integration.mcp:*",
        ApiCommand::McpReload,
        serde_json::json!({"scope": "mcp"}),
    )
    .await
}

async fn plugin_install(
    State(state): State<ApiState>,
    Path(plugin_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    plugin_lifecycle(state, plugin_id, headers, body, true).await
}

async fn plugin_uninstall(
    State(state): State<ApiState>,
    Path(plugin_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    plugin_lifecycle(state, plugin_id, headers, body, false).await
}

async fn plugin_lifecycle(
    state: ApiState,
    plugin_id: String,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
    install: bool,
) -> Response {
    if !valid_plugin_identifier(&plugin_id, 128) {
        return invalid_id();
    }
    if !valid_empty_body_result(body) {
        return invalid_body();
    }
    let (action, command) = if install {
        (
            "install",
            ApiCommand::PluginInstall {
                plugin_id: plugin_id.clone(),
            },
        )
    } else {
        (
            "uninstall",
            ApiCommand::PluginUninstall {
                plugin_id: plugin_id.clone(),
            },
        )
    };
    integration_mutation(
        &state,
        &headers,
        &format!("integration.plugin.{action}:{plugin_id}"),
        &format!("integration.plugin:{plugin_id}"),
        command,
        serde_json::json!({"scope": "plugin", "pluginId": plugin_id}),
    )
    .await
}

async fn skill_enabled(
    State(state): State<ApiState>,
    Path(name): Path<String>,
    headers: HeaderMap,
    payload: Result<Json<SkillEnabledRequest>, JsonRejection>,
) -> Response {
    if !valid_identifier(&name, 64) {
        return invalid_id();
    }
    let Ok(Json(request)) = payload else {
        return invalid_body();
    };
    integration_mutation(
        &state,
        &headers,
        &format!("integration.skill.enabled:{name}"),
        &format!("integration.skill:{name}"),
        ApiCommand::SkillEnabled {
            name: name.clone(),
            request,
        },
        serde_json::json!({"scope": "skill", "name": name}),
    )
    .await
}

async fn skill_defaults_read(
    State(state): State<ApiState>,
    Path(thread_id): Path<String>,
) -> Response {
    if !valid_identifier(&thread_id, 128) {
        return invalid_id();
    }
    query(&state, ApiCommand::ThreadSkillDefaultsRead { thread_id }).await
}

async fn skill_defaults_update(
    State(state): State<ApiState>,
    Path(thread_id): Path<String>,
    headers: HeaderMap,
    payload: Result<Json<ThreadSkillDefaultsUpdateRequest>, JsonRejection>,
) -> Response {
    if !valid_identifier(&thread_id, 128) {
        return invalid_id();
    }
    let Ok(Json(request)) = payload else {
        return invalid_body();
    };
    if request.expected_revision < 0
        || !valid_unique_pairs(
            request
                .skills
                .iter()
                .map(|skill| (skill.id.as_str(), skill.version.as_str())),
        )
    {
        return invalid_body();
    }
    integration_mutation(
        &state,
        &headers,
        &format!("integration.skill-defaults.update:{thread_id}"),
        &format!("integration.skill-defaults:{thread_id}"),
        ApiCommand::ThreadSkillDefaultsUpdate {
            thread_id: thread_id.clone(),
            request,
        },
        serde_json::json!({"scope": "skillDefaults", "threadId": thread_id}),
    )
    .await
}

async fn plugin_grants_read(
    State(state): State<ApiState>,
    Path(thread_id): Path<String>,
) -> Response {
    if !valid_identifier(&thread_id, 128) {
        return invalid_id();
    }
    query(&state, ApiCommand::ThreadPluginGrantsRead { thread_id }).await
}

async fn plugin_grants_update(
    State(state): State<ApiState>,
    Path(thread_id): Path<String>,
    headers: HeaderMap,
    payload: Result<Json<ThreadPluginGrantsUpdateRequest>, JsonRejection>,
) -> Response {
    if !valid_identifier(&thread_id, 128) {
        return invalid_id();
    }
    let Ok(Json(request)) = payload else {
        return invalid_body();
    };
    if request.expected_revision < 0
        || request.grants.len() > 128
        || request.grants.iter().any(|grant| {
            !valid_plugin_identifier(&grant.plugin_id, 128)
                || grant.version.is_empty()
                || grant.version.chars().count() > 128
                || !valid_identifier(&grant.capability_root_id, 128)
        })
    {
        return invalid_body();
    }
    let unique = request
        .grants
        .iter()
        .map(|grant| {
            (
                grant.plugin_id.as_str(),
                grant.version.as_str(),
                grant.capability_root_id.as_str(),
                grant.scope,
            )
        })
        .collect::<BTreeSet<_>>();
    if unique.len() != request.grants.len() {
        return invalid_body();
    }
    integration_mutation(
        &state,
        &headers,
        &format!("integration.plugin-grants.update:{thread_id}"),
        &format!("integration.plugin-grants:{thread_id}"),
        ApiCommand::ThreadPluginGrantsUpdate {
            thread_id: thread_id.clone(),
            request,
        },
        serde_json::json!({"scope": "pluginGrants", "threadId": thread_id}),
    )
    .await
}

async fn integration_mutation(
    state: &ApiState,
    headers: &HeaderMap,
    scope: &str,
    exclusion_scope: &str,
    command: ApiCommand,
    event_payload: serde_json::Value,
) -> Response {
    let Some(client_request_id) = request_id(headers) else {
        return request_id_required();
    };
    mutation_with_id_event_exclusive(
        state,
        scope,
        exclusion_scope,
        client_request_id,
        command,
        Some(("integrations.updated", event_payload)),
    )
    .await
}

fn valid_mcp_request(request: &McpServerUpsertRequest) -> bool {
    match &request.transport {
        McpServerTransportRequest::StdioRecipe {
            recipe_id,
            recipe_version,
            project,
        } => {
            !recipe_id.is_empty()
                && recipe_id.len() <= 64
                && !recipe_version.is_empty()
                && recipe_version.len() <= 32
                && project.as_ref().is_none_or(|project| {
                    !project.project_id.is_empty()
                        && project.project_id.len() <= 128
                        && !project.relative_path.is_empty()
                        && project.relative_path.len() <= 1_024
                })
        }
        McpServerTransportRequest::Http {
            url,
            bearer_token_env_var,
            env_http_headers,
        } => {
            valid_https_url(url)
                && bearer_token_env_var
                    .as_deref()
                    .is_none_or(valid_environment_name)
                && env_http_headers.len() <= 64
                && env_http_headers.iter().all(|header| {
                    valid_header_name(&header.header)
                        && valid_environment_name(&header.environment_variable)
                })
                && env_http_headers
                    .iter()
                    .map(|header| header.header.to_ascii_lowercase())
                    .collect::<BTreeSet<_>>()
                    .len()
                    == env_http_headers.len()
        }
    }
}

fn valid_unique_pairs<'a>(values: impl Iterator<Item = (&'a str, &'a str)>) -> bool {
    let values = values.collect::<Vec<_>>();
    values.len() <= 128
        && values.iter().all(|(id, version)| {
            valid_identifier(id, 128) && !version.is_empty() && version.chars().count() <= 128
        })
        && values.iter().copied().collect::<BTreeSet<_>>().len() == values.len()
}

fn valid_identifier(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.chars().count() <= max
        && value
            .chars()
            .next()
            .is_some_and(|character| character.is_ascii_alphanumeric())
        && value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
}

fn valid_plugin_identifier(value: &str, max: usize) -> bool {
    if value.chars().count() > max {
        return false;
    }
    match value.split_once('@') {
        Some((plugin, marketplace)) => {
            !marketplace.contains('@')
                && valid_identifier(plugin, max)
                && valid_identifier(marketplace, max)
        }
        None => valid_identifier(value, max),
    }
}

fn valid_environment_name(value: &str) -> bool {
    !value.is_empty()
        && value.chars().count() <= 128
        && value
            .chars()
            .next()
            .is_some_and(|character| character.is_ascii_uppercase() || character == '_')
        && value.chars().all(|character| {
            character.is_ascii_uppercase() || character.is_ascii_digit() || character == '_'
        })
}

fn valid_header_name(value: &str) -> bool {
    !value.is_empty()
        && value.chars().count() <= 128
        && value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
        && !matches!(
            value.to_ascii_lowercase().as_str(),
            "authorization"
                | "proxy-authorization"
                | "cookie"
                | "set-cookie"
                | "x-api-key"
                | "api-key"
                | "x-auth-token"
                | "x-access-token"
        )
}

fn valid_https_url(value: &str) -> bool {
    value.chars().count() <= 2_048
        && !value.chars().any(char::is_whitespace)
        && value
            .strip_prefix("https://")
            .and_then(|rest| rest.split('/').next())
            .is_some_and(|authority| {
                !authority.is_empty() && !authority.contains('@') && !authority.starts_with('.')
            })
        && !value.contains('?')
        && !value.contains('#')
}

fn valid_empty_body(body: &[u8]) -> bool {
    body.iter().all(u8::is_ascii_whitespace) || body == b"{}"
}

fn valid_empty_body_result(body: Result<Bytes, BytesRejection>) -> bool {
    body.is_ok_and(|body| valid_empty_body(&body))
}

fn invalid_id() -> Response {
    stable_error(
        StatusCode::BAD_REQUEST,
        StableErrorBody::new(
            "integration_id_invalid",
            "The integration identifier is invalid.",
            Some("Use a stable alphanumeric, dash, or underscore identifier."),
        ),
    )
}

fn invalid_body() -> Response {
    stable_error(
        StatusCode::BAD_REQUEST,
        StableErrorBody::new(
            "integration_body_invalid",
            "The integration request body is invalid.",
            Some("Correct the request and retry without inline secrets."),
        ),
    )
}

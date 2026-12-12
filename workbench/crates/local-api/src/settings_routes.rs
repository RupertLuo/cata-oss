use crate::conversation_routes::{request_id, request_id_required};
use crate::{
    API_VERSION, ApiState, BeginMutation, RuntimeCheckResource, RuntimeDiagnosticResource,
    SettingsPortError, SettingsUpdateRequest, StableErrorBody, stable_error,
};
use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::rejection::BytesRejection;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;

const SETTINGS_SCOPE: &str = "settings.update";
const MAX_SETTINGS_REQUEST_BYTES: usize = 16 * 1024;

#[derive(Clone, Debug)]
pub(crate) struct CachedSettingsMutation {
    fingerprint: SettingsUpdateRequest,
    response: crate::SettingsResource,
}

impl crate::MutationResponseWeight for CachedSettingsMutation {
    fn retained_bytes(&self) -> usize {
        crate::idempotency::serialized_retained_bytes(&self.response)
    }
}

pub(crate) fn settings_routes() -> Router<ApiState> {
    Router::new()
        .route("/v1/settings", get(read_settings).post(update_settings))
        .route("/v1/settings/runtime", get(runtime_diagnostics))
        .layer(DefaultBodyLimit::max(MAX_SETTINGS_REQUEST_BYTES))
}

async fn read_settings(State(state): State<ApiState>) -> Response {
    let Some(port) = state.settings_port() else {
        return port_error(SettingsPortError::unavailable());
    };
    match port.read().await {
        Ok(settings) => Json(settings).into_response(),
        Err(error) => port_error(error),
    }
}

async fn update_settings(
    State(state): State<ApiState>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let Some(request_id) = request_id(&headers) else {
        return request_id_required();
    };
    let Ok(body) = body else {
        return invalid_request();
    };
    let Ok(request) = serde_json::from_slice::<SettingsUpdateRequest>(&body) else {
        return invalid_request();
    };
    let fingerprint = request.clone();
    let ledger = state.settings_mutation_ledger();
    match ledger.begin(SETTINGS_SCOPE, &request_id) {
        BeginMutation::InFlight | BeginMutation::ResourceInFlight => stable_error(
            StatusCode::CONFLICT,
            StableErrorBody::new(
                "request_in_flight",
                "A request with this ID is already in flight.",
                Some("Wait for the original request to complete."),
            ),
        ),
        BeginMutation::Replay(cached) => {
            if cached.fingerprint != fingerprint {
                return stable_error(
                    StatusCode::CONFLICT,
                    StableErrorBody::new(
                        "request_id_payload_mismatch",
                        "This request ID was already used for different settings.",
                        Some("Retry the changed settings with a new request ID."),
                    ),
                );
            }
            Json(cached.response).into_response()
        }
        BeginMutation::ReplayUnavailable => stable_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            StableErrorBody::new(
                "idempotency_state_lost",
                "Settings mutation replay state is no longer available.",
                Some("Refresh authoritative settings before retrying."),
            ),
        ),
        BeginMutation::FingerprintMismatch => stable_error(
            StatusCode::CONFLICT,
            StableErrorBody::new(
                "request_id_payload_mismatch",
                "This request ID was already used for different settings.",
                Some("Retry the changed settings with a new request ID."),
            ),
        ),
        BeginMutation::Started => {
            let Some(port) = state.settings_port() else {
                ledger.abort(SETTINGS_SCOPE, &request_id);
                return port_error(SettingsPortError::unavailable());
            };
            match port.update(request).await {
                Ok(settings) => {
                    if ledger
                        .complete(
                            SETTINGS_SCOPE,
                            &request_id,
                            &CachedSettingsMutation {
                                fingerprint,
                                response: settings.clone(),
                            },
                        )
                        .is_err()
                    {
                        return stable_error(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            StableErrorBody::new(
                                "idempotency_state_lost",
                                "Mutation idempotency state was lost.",
                                Some("Refresh authoritative settings before retrying."),
                            ),
                        );
                    }
                    state.publish_event(
                        "settings.updated",
                        serde_json::to_value(&settings).unwrap_or_else(|_| serde_json::json!({})),
                    );
                    Json(settings).into_response()
                }
                Err(error) => {
                    ledger.abort(SETTINGS_SCOPE, &request_id);
                    port_error(error)
                }
            }
        }
    }
}

fn invalid_request() -> Response {
    stable_error(
        StatusCode::UNPROCESSABLE_ENTITY,
        StableErrorBody::new(
            "settings_request_invalid",
            "Catalyst settings request is invalid.",
            Some("Review the supported settings values and retry."),
        ),
    )
}

async fn runtime_diagnostics(State(state): State<ApiState>) -> Json<RuntimeDiagnosticResource> {
    let product_state = state.product_state_label();
    let ready = product_state == "ready";
    Json(RuntimeDiagnosticResource {
        // Current implementation identity; the Local API contract accepts other Agent Runtime adapters.
        runtime: "catalyst-app-server".into(),
        api_version: API_VERSION,
        private_protocol_version: state.private_protocol_version(),
        product_state,
        platform: current_platform(),
        architecture: current_architecture(),
        checks: vec![
            RuntimeCheckResource {
                id: "localApi",
                status: "pass",
                code: "local_api_ready",
            },
            RuntimeCheckResource {
                id: "privateProtocol",
                status: if ready { "pass" } else { "warning" },
                code: if ready {
                    "private_protocol_ready"
                } else {
                    "private_protocol_not_ready"
                },
            },
        ],
    })
}

fn port_error(error: SettingsPortError) -> Response {
    stable_error(
        StatusCode::from_u16(error.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        StableErrorBody::new(error.code(), error.message(), Some(error.action())),
    )
}

fn current_platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

fn current_architecture() -> &'static str {
    if cfg!(target_arch = "x86_64") {
        "x64"
    } else if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "unknown"
    }
}

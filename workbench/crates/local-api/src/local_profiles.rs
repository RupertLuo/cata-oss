//! Local profile discovery and selection routes for open-source single-user history compatibility.

use std::future::Future;
use std::pin::Pin;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use crate::api_state::ApiState;
use crate::{StableErrorBody, stable_error};

pub type LocalProfileFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LocalProfileSelectionMode {
    Auto,
    Manual,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProfileEntry {
    pub account_id: String,
    pub thread_count: u64,
    pub project_count: u64,
    pub artifact_count: u64,
    pub meeting_count: u64,
    pub todo_count: u64,
    pub is_current: bool,
    pub is_default_local: bool,
    pub is_legacy_owner: bool,
    pub is_last_active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_activity_at_ms: Option<i64>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProfilesSnapshot {
    pub active_account_id: String,
    pub configured_account_id: Option<String>,
    pub effective_next_account_id: String,
    pub selection_mode: LocalProfileSelectionMode,
    pub restart_required: bool,
    pub profiles: Vec<LocalProfileEntry>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SelectLocalProfileRequest {
    pub account_id: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LocalProfilePortError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: &'static str,
}

impl LocalProfilePortError {
    pub const fn invalid_request(message: &'static str) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "local_profile_invalid",
            message,
        }
    }

    pub const fn storage_failed() -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "local_profile_storage_failed",
            message: "Unable to persist the local profile selection.",
        }
    }
}

pub trait LocalProfilePort: Send + Sync {
    fn list(&self) -> LocalProfileFuture<'_, Result<LocalProfilesSnapshot, LocalProfilePortError>>;
    fn select(
        &self,
        account_id: Option<String>,
    ) -> LocalProfileFuture<'_, Result<LocalProfilesSnapshot, LocalProfilePortError>>;
}

pub(crate) fn local_profile_routes() -> Router<ApiState> {
    Router::new()
        .route("/v1/system/local-profiles", get(list_local_profiles))
        .route("/v1/system/local-profiles/select", post(select_local_profile))
}

async fn list_local_profiles(State(state): State<ApiState>) -> Response {
    let Some(port) = state.local_profile_port() else {
        return stable_error(
            StatusCode::SERVICE_UNAVAILABLE,
            StableErrorBody::new(
                "local_profile_unavailable",
                "Local profile discovery is unavailable.",
                None,
            ),
        );
    };
    match port.list().await {
        Ok(snapshot) => Json(snapshot).into_response(),
        Err(error) => stable_error(
            error.status,
            StableErrorBody::new(error.code, error.message, None),
        ),
    }
}

async fn select_local_profile(
    State(state): State<ApiState>,
    Json(request): Json<SelectLocalProfileRequest>,
) -> Response {
    let Some(port) = state.local_profile_port() else {
        return stable_error(
            StatusCode::SERVICE_UNAVAILABLE,
            StableErrorBody::new(
                "local_profile_unavailable",
                "Local profile switching is unavailable.",
                None,
            ),
        );
    };
    match port.select(request.account_id).await {
        Ok(snapshot) => Json(snapshot).into_response(),
        Err(error) => stable_error(
            error.status,
            StableErrorBody::new(error.code, error.message, None),
        ),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use axum::body::Body;
    use http::{Request, StatusCode};
    use tower::ServiceExt;

    use super::*;
    use crate::{
        AccountSnapshot, AccountUserResource, BootstrapSnapshot, CapabilityToken, EventJournal,
        ProductSnapshot, RequestAuthenticator, RuntimeSnapshot, build_router,
    };

    struct FakeLocalProfilePort {
        configured: Mutex<Option<String>>,
    }

    impl FakeLocalProfilePort {
        fn snapshot(&self) -> LocalProfilesSnapshot {
            let configured = self.configured.lock().unwrap().clone();
            let effective_next = configured
                .clone()
                .unwrap_or_else(|| "user_829b8fb46ad86eeb".to_owned());
            LocalProfilesSnapshot {
                active_account_id: "user_829b8fb46ad86eeb".to_owned(),
                configured_account_id: configured.clone(),
                effective_next_account_id: effective_next.clone(),
                selection_mode: if configured.is_some() {
                    LocalProfileSelectionMode::Manual
                } else {
                    LocalProfileSelectionMode::Auto
                },
                restart_required: effective_next != "user_829b8fb46ad86eeb",
                profiles: vec![LocalProfileEntry {
                    account_id: "user_829b8fb46ad86eeb".to_owned(),
                    thread_count: 125,
                    project_count: 4,
                    artifact_count: 957,
                    meeting_count: 15,
                    todo_count: 0,
                    is_current: true,
                    is_default_local: false,
                    is_legacy_owner: true,
                    is_last_active: true,
                    latest_activity_at_ms: Some(1_796_811_089_444),
                }],
            }
        }
    }

    impl LocalProfilePort for FakeLocalProfilePort {
        fn list(
            &self,
        ) -> LocalProfileFuture<'_, Result<LocalProfilesSnapshot, LocalProfilePortError>> {
            Box::pin(async move { Ok(self.snapshot()) })
        }

        fn select(
            &self,
            account_id: Option<String>,
        ) -> LocalProfileFuture<'_, Result<LocalProfilesSnapshot, LocalProfilePortError>> {
            Box::pin(async move {
                *self.configured.lock().unwrap() = account_id;
                Ok(self.snapshot())
            })
        }
    }

    #[tokio::test]
    async fn local_profile_routes_list_and_select_profiles() {
        let token = CapabilityToken::generate().expect("token");
        let secret = token.bootstrap_secret();
        let account = AccountSnapshot::active_user(
            AccountUserResource {
                id: "user_829b8fb46ad86eeb".to_owned(),
                email: "local@localhost".to_owned(),
                name: "Local User".to_owned(),
                role: "user".to_owned(),
            },
            Vec::new(),
        );
        let state = ApiState::new(
            RequestAuthenticator::new(token, ["http://tauri.localhost"]),
            BootstrapSnapshot::new("svc-1", account.product_state(), 36),
            ProductSnapshot::new(1, account.product_state(), account, RuntimeSnapshot::ready(36)),
            EventJournal::new("svc-1", 16),
        )
        .with_local_profile_port(Arc::new(FakeLocalProfilePort {
            configured: Mutex::new(None),
        }));
        let router = build_router(state);

        let list_response = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/system/local-profiles")
                    .header("authorization", format!("Bearer {secret}"))
                    .header("origin", "http://tauri.localhost")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(list_response.status(), StatusCode::OK);
        let list_bytes = axum::body::to_bytes(list_response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let list_json: serde_json::Value = serde_json::from_slice(&list_bytes).unwrap();
        assert_eq!(list_json["activeAccountId"], "user_829b8fb46ad86eeb");
        assert_eq!(list_json["selectionMode"], "auto");
        assert_eq!(list_json["restartRequired"], false);

        let select_response = router
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/system/local-profiles/select")
                    .header("authorization", format!("Bearer {secret}"))
                    .header("origin", "http://tauri.localhost")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"accountId":"local"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(select_response.status(), StatusCode::OK);
        let select_bytes = axum::body::to_bytes(select_response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let select_json: serde_json::Value = serde_json::from_slice(&select_bytes).unwrap();
        assert_eq!(select_json["configuredAccountId"], "local");
        assert_eq!(select_json["selectionMode"], "manual");
        assert_eq!(select_json["restartRequired"], true);
    }
}

use std::sync::Arc;

use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use serde::Serialize;

use crate::{ApiCommandError, ApiState, StableErrorBody, stable_error};

pub const DESKTOP_HOST_REQUEST_HEADER: &str = "x-catalyst-desktop-host-capability-token";

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QccBrowserOwnerAuthority {
    pub account_epoch: u64,
    pub owner_namespace_id: String,
}

pub trait DesktopBrowserAuthorityPort: Send + Sync {
    #[allow(clippy::result_large_err)]
    fn qcc_browser_authority(&self) -> Result<QccBrowserOwnerAuthority, ApiCommandError>;
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct QccBrowserAuthorityResource {
    service_instance_id: String,
    account_epoch: u64,
    owner_namespace_id: String,
}

pub(crate) fn routes() -> Router<ApiState> {
    Router::new().route(
        "/v1/desktop/qcc-browser/authority",
        get(qcc_browser_authority),
    )
}

async fn qcc_browser_authority(State(state): State<ApiState>, headers: HeaderMap) -> Response {
    if !state.desktop_host_request_is_authorized(&headers) {
        return stable_error(
            StatusCode::FORBIDDEN,
            StableErrorBody::new(
                "desktop_host_required",
                "This desktop authority is unavailable.",
                None,
            ),
        );
    }
    if !state.account_is_active() {
        return authority_unavailable();
    }
    let Some(port) = state.desktop_browser_authority_port() else {
        return authority_unavailable();
    };
    match port.qcc_browser_authority() {
        Ok(authority) => {
            let mut response = Json(QccBrowserAuthorityResource {
                service_instance_id: state.service_instance_id().to_owned(),
                account_epoch: authority.account_epoch,
                owner_namespace_id: authority.owner_namespace_id,
            })
            .into_response();
            response.headers_mut().insert(
                http::header::CACHE_CONTROL,
                http::HeaderValue::from_static("no-store"),
            );
            response
        }
        Err(_) => authority_unavailable(),
    }
}

fn authority_unavailable() -> Response {
    stable_error(
        StatusCode::SERVICE_UNAVAILABLE,
        StableErrorBody::new(
            "qcc_browser_authority_unavailable",
            "The QCC browser is unavailable until Product Account authority is ready.",
            Some("Retry after Product Account sign-in finishes."),
        ),
    )
}

pub(crate) type SharedDesktopBrowserAuthorityPort = Arc<dyn DesktopBrowserAuthorityPort>;

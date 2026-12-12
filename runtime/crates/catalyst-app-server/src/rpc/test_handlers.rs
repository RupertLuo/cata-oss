use codex_app_server::AppServerRpcContext;

use super::router::{CatalystRpcFuture, CatalystRpcHandler};

#[derive(Debug)]
pub(super) struct UnavailableTurnRpcHandler;

impl CatalystRpcHandler for UnavailableTurnRpcHandler {
    fn methods(&self) -> &'static [&'static str] {
        &[catalyst_app_server_protocol::CATALYST_TURN_START_METHOD]
    }

    fn handle<'a>(
        &'a self,
        _context: &'a AppServerRpcContext,
        _method: &'a str,
        _params: Option<serde_json::Value>,
    ) -> CatalystRpcFuture<'a> {
        Box::pin(async { unreachable!("test Turn handler is not invoked") })
    }
}

#[derive(Debug)]
pub(super) struct UnavailableUpdateRpcHandler;

impl CatalystRpcHandler for UnavailableUpdateRpcHandler {
    fn methods(&self) -> &'static [&'static str] {
        &[
            catalyst_app_server_protocol::UPDATE_CHECK_METHOD,
            catalyst_app_server_protocol::UPDATE_STATUS_METHOD,
            catalyst_app_server_protocol::UPDATE_DOWNLOAD_CREDENTIAL_METHOD,
            catalyst_app_server_protocol::UPDATE_DOWNLOADED_METHOD,
            catalyst_app_server_protocol::UPDATE_PREPARE_INSTALL_METHOD,
        ]
    }

    fn handle<'a>(
        &'a self,
        _context: &'a AppServerRpcContext,
        _method: &'a str,
        _params: Option<serde_json::Value>,
    ) -> CatalystRpcFuture<'a> {
        Box::pin(async { unreachable!("test update handler is not invoked") })
    }
}

#[derive(Debug)]
pub(super) struct UnavailableUsageRpcHandler;

impl CatalystRpcHandler for UnavailableUsageRpcHandler {
    fn methods(&self) -> &'static [&'static str] {
        &[catalyst_app_server_protocol::USAGE_EVENTS_SUBMIT_METHOD]
    }

    fn handle<'a>(
        &'a self,
        _context: &'a AppServerRpcContext,
        _method: &'a str,
        _params: Option<serde_json::Value>,
    ) -> CatalystRpcFuture<'a> {
        Box::pin(async { unreachable!("test usage handler is not invoked") })
    }
}

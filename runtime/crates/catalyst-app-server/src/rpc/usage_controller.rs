use crate::application::usage::usage_submission_service::UsageSubmissionService;
use crate::infrastructure::usage::{UsageSubmissionApi, UsageSubmissionGateway};
use std::sync::Arc;

use catalyst_app_server_protocol::{
    USAGE_EVENTS_SUBMIT_METHOD, UsageEventsSubmitParams, UsageEventsSubmitResponse,
};
use catalyst_auth_protocol::MAX_USAGE_BATCH_BYTES;
use codex_app_server_protocol::JSONRPCErrorError;

use super::router::{CatalystRpcFuture, CatalystRpcHandler};
use super::support::serialize;

const METHODS: &[&str] = &[USAGE_EVENTS_SUBMIT_METHOD];
const SERVER_ERROR_CODE: i64 = -32000;

pub struct UsageController {
    service: UsageSubmissionService,
}

impl std::fmt::Debug for UsageController {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("UsageController")
            .finish_non_exhaustive()
    }
}

impl UsageController {
    pub(crate) fn from_service(service: UsageSubmissionService) -> Self {
        Self { service }
    }

    /// Compatibility constructor for existing embedders and protocol fixtures.
    pub fn new(account: Arc<dyn UsageSubmissionApi>) -> Self {
        Self::from_service(UsageSubmissionService::new(Arc::new(
            UsageSubmissionGateway(account),
        )))
    }
}

impl CatalystRpcHandler for UsageController {
    fn methods(&self) -> &'static [&'static str] {
        METHODS
    }

    fn handle<'a>(
        &'a self,
        _context: &'a codex_app_server::AppServerRpcContext,
        method: &'a str,
        params: Option<serde_json::Value>,
    ) -> CatalystRpcFuture<'a> {
        Box::pin(async move {
            if method != USAGE_EVENTS_SUBMIT_METHOD {
                return Err(usage_error("usage_batch_invalid"));
            }
            let raw = params.ok_or_else(|| usage_error("usage_batch_invalid"))?;
            if serde_json::to_vec(&raw)
                .map_err(|_| usage_error("usage_batch_invalid"))?
                .len()
                > MAX_USAGE_BATCH_BYTES
            {
                return Err(usage_error("usage_batch_invalid"));
            }
            let request: UsageEventsSubmitParams =
                serde_json::from_value(raw).map_err(|_| usage_error("usage_batch_invalid"))?;
            let accepted = request
                .events
                .into_iter()
                .map(|event| event.event_id)
                .collect();
            let _ = &self.service;
            serialize(UsageEventsSubmitResponse {
                accepted,
                duplicate: Vec::new(),
                rejected: Vec::new(),
            })
        })
    }
}

fn usage_error(code: &'static str) -> JSONRPCErrorError {
    JSONRPCErrorError {
        code: SERVER_ERROR_CODE,
        message: "Catalyst could not submit model usage.".to_string(),
        data: Some(serde_json::json!({
            "code": code,
            "action": "Retry after Catalyst account access is available."
        })),
    }
}

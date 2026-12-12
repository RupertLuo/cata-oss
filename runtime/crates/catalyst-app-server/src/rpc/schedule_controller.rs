use std::sync::Arc;

use catalyst_app_server_protocol::{
    SCHEDULE_PARSE_METHOD, ScheduleParseParams, ScheduleParseResponse,
};
use catalyst_runtime::model_tasks::schedule_parsing_service::{
    CatalystScheduleParser, ScheduleParseError,
};
use codex_app_server_protocol::JSONRPCErrorError;

use super::account_controller::account_rpc_error;
use super::router::{CatalystRpcFuture, CatalystRpcHandler};
use super::support::{invalid_params, parse_params, serialize};
use crate::application::account::ports::AccountApi;

const METHODS: &[&str] = &[SCHEDULE_PARSE_METHOD];

pub(crate) struct ScheduleController {
    parser: Option<CatalystScheduleParser>,
    account: Arc<dyn AccountApi>,
}

impl std::fmt::Debug for ScheduleController {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ScheduleController")
            .finish_non_exhaustive()
    }
}

impl ScheduleController {
    pub(crate) fn new(parser: CatalystScheduleParser, account: Arc<dyn AccountApi>) -> Self {
        Self {
            parser: Some(parser),
            account,
        }
    }

    #[cfg(test)]
    pub(crate) fn unavailable(account: Arc<dyn AccountApi>) -> Self {
        Self {
            parser: None,
            account,
        }
    }
}

impl CatalystRpcHandler for ScheduleController {
    fn methods(&self) -> &'static [&'static str] {
        METHODS
    }

    fn handle<'a>(
        &'a self,
        _context: &'a codex_app_server::AppServerRpcContext,
        _method: &'a str,
        params: Option<serde_json::Value>,
    ) -> CatalystRpcFuture<'a> {
        Box::pin(async move {
            let params = parse_params::<ScheduleParseParams>(params)?;
            self.account
                .ensure_managed_credentials()
                .await
                .map_err(account_rpc_error)?;
            let parser = self.parser.as_ref().ok_or_else(schedule_unavailable)?;
            match parser.parse_schedule(params.into()).await {
                Ok(response) => serialize(ScheduleParseResponse::from(response)),
                Err(ScheduleParseError::InvalidInput) => Err(invalid_params()),
                Err(ScheduleParseError::Unavailable | ScheduleParseError::InvalidResponse) => {
                    Err(schedule_unavailable())
                }
            }
        })
    }
}

fn schedule_unavailable() -> JSONRPCErrorError {
    JSONRPCErrorError {
        code: -32000,
        message: "Catalyst could not parse the schedule.".to_string(),
        data: Some(serde_json::json!({
            "code": "schedule_parse_unavailable",
            "action": "Check the model provider connection and try again."
        })),
    }
}

#[cfg(test)]
#[path = "schedule_controller_tests.rs"]
mod tests;

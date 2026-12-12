use crate::application::turn_history::turn_history_service::TurnHistoryService;
use std::sync::Arc;

use catalyst_app_server_protocol::{
    TURN_INPUTS_LIST_METHOD, TurnInputsListParams, TurnInputsListResponse,
};

use super::router::{CatalystRpcFuture, CatalystRpcHandler};
use super::support::{parse_params, serialize};

const METHODS: &[&str] = &[TURN_INPUTS_LIST_METHOD];

pub(crate) struct TurnInputController {
    service: Arc<TurnHistoryService>,
}

impl TurnInputController {
    pub(crate) fn new(service: Arc<TurnHistoryService>) -> Self {
        Self { service }
    }

    fn list(&self, params: TurnInputsListParams) -> Result<TurnInputsListResponse, ()> {
        let inputs = self
            .service
            .inputs(&params.thread_id, &params.turn_ids)?
            .into_iter()
            .map(super::turn_controller::map_input_snapshot)
            .collect();
        Ok(TurnInputsListResponse { inputs })
    }
}

impl std::fmt::Debug for TurnInputController {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TurnInputController")
            .finish_non_exhaustive()
    }
}

impl CatalystRpcHandler for TurnInputController {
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
            match method {
                TURN_INPUTS_LIST_METHOD => {
                    let params: TurnInputsListParams = parse_params(params)?;
                    serialize(self.list(params).map_err(|_| input_error())?)
                }
                _ => Err(super::support::method_not_found()),
            }
        })
    }
}

fn input_error() -> codex_app_server_protocol::JSONRPCErrorError {
    codex_app_server_protocol::JSONRPCErrorError {
        code: -32000,
        message: "Turn input history is unavailable.".to_string(),
        data: Some(serde_json::json!({
            "code": "turn_inputs_unavailable",
            "action": "Refresh the conversation and try again."
        })),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use catalyst_app_server_protocol::TurnInputsListParams;
    use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;

    #[test]
    fn list_can_recover_an_ancestor_turn_snapshot() {
        let database = WorkspaceDatabase::open(":memory:").unwrap();
        database
            .connection()
            .execute_batch(
                "INSERT INTO turn_preflight_runs(
                client_request_id, thread_id, turn_id, placement_revision,
                requested_at, status, request_digest,
                active_profile_kind, policy_revision, attachments_json,
                accepted_at
             ) VALUES ('request-a', 'thread-parent', 'turn-a', 1, 1,
                'accepted', 'request', 'default', 1, '[]', 1);",
            )
            .unwrap();
        let (handler, _) = crate::bootstrap::turn_history::build_turn_history_controllers(
            Arc::new(Mutex::new(database)),
        );

        let response = handler
            .list(TurnInputsListParams {
                thread_id: "thread-child".into(),
                turn_ids: vec!["turn-a".into()],
            })
            .unwrap();

        assert_eq!(response.inputs.len(), 1);
        assert_eq!(response.inputs[0].thread_id, "thread-parent");
    }

    #[test]
    fn list_rejects_duplicate_turn_ids() {
        let database = WorkspaceDatabase::open(":memory:").unwrap();
        let (handler, _) = crate::bootstrap::turn_history::build_turn_history_controllers(
            Arc::new(Mutex::new(database)),
        );
        assert!(
            handler
                .list(TurnInputsListParams {
                    thread_id: "thread-a".into(),
                    turn_ids: vec!["turn-a".into(), "turn-a".into()],
                })
                .is_err()
        );
    }
}

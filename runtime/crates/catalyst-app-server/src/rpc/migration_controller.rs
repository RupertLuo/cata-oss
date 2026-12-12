use catalyst_app_server_protocol::{
    LEGACY_HISTORY_CONTINUE_METHOD, LEGACY_HISTORY_LIST_METHOD, LegacyHistoryContinueParams,
    LegacyHistoryContinueResponse, LegacyHistoryListResponse, LegacyHistorySnapshot,
    LegacyMessageSnapshot, MIGRATION_ANALYZE_METHOD, MIGRATION_EXECUTE_METHOD,
    MIGRATION_STATUS_METHOD, MigrationItemSnapshot, MigrationRunStateSnapshot,
    MigrationStatusResponse,
};
use catalyst_desktop_core::migration::{
    MigrationAction, MigrationEntityKind, MigrationItemStatus, MigrationRunState,
};
use codex_app_server_protocol::JSONRPCErrorError;

use super::router::{CatalystRpcFuture, CatalystRpcHandler};
use super::support::{ensure_no_params, parse_params, serialize};
use crate::application::migration::migration_service::MigrationService;
use crate::application::migration::ports::MigrationError;

const METHODS: &[&str] = &[
    MIGRATION_STATUS_METHOD,
    MIGRATION_ANALYZE_METHOD,
    MIGRATION_EXECUTE_METHOD,
    LEGACY_HISTORY_LIST_METHOD,
    LEGACY_HISTORY_CONTINUE_METHOD,
];

pub(crate) struct MigrationController {
    service: MigrationService,
}

impl MigrationController {
    pub(crate) fn new(service: MigrationService) -> Self {
        Self { service }
    }
}

impl std::fmt::Debug for MigrationController {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("MigrationController")
            .finish_non_exhaustive()
    }
}

impl CatalystRpcHandler for MigrationController {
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
            // Open before parsing to preserve storage-error precedence and the request lock.
            let migration = self.service.open().map_err(migration_error)?;
            match method {
                MIGRATION_STATUS_METHOD => {
                    ensure_no_params(params)?;
                    let status = migration.status().map_err(migration_error)?;
                    serialize(report_response(status.report, status.source_available))
                }
                MIGRATION_ANALYZE_METHOD => {
                    ensure_no_params(params)?;
                    let Some(plan) = migration.analyze().map_err(migration_error)? else {
                        return serialize(MigrationStatusResponse {
                            state: MigrationRunStateSnapshot::NotStarted,
                            source_available: false,
                            items: Vec::new(),
                        });
                    };
                    serialize(MigrationStatusResponse {
                        state: MigrationRunStateSnapshot::NotStarted,
                        source_available: true,
                        items: plan
                            .items
                            .into_iter()
                            .map(|item| MigrationItemSnapshot {
                                import_key: item.import_key,
                                entity_kind: entity_kind(item.entity_kind).to_string(),
                                action: action(item.action).to_string(),
                                status: None,
                                reason_code: item.reason_code,
                                target_id: None,
                            })
                            .collect(),
                    })
                }
                MIGRATION_EXECUTE_METHOD => {
                    ensure_no_params(params)?;
                    let report = migration.execute().map_err(migration_error)?;
                    serialize(report_response(report, true))
                }
                LEGACY_HISTORY_LIST_METHOD => {
                    ensure_no_params(params)?;
                    let histories = migration
                        .histories()
                        .map_err(migration_error)?
                        .into_iter()
                        .map(|history| LegacyHistorySnapshot {
                            source_session_id: history.source_session_id,
                            title: history.title,
                            messages: history
                                .messages
                                .iter()
                                .filter_map(message_snapshot)
                                .collect(),
                            native_thread_id: history.native_thread_id,
                            context_reselection_required: history.context_reselection_required,
                        })
                        .collect();
                    serialize(LegacyHistoryListResponse { histories })
                }
                LEGACY_HISTORY_CONTINUE_METHOD => {
                    let request: LegacyHistoryContinueParams = parse_params(params)?;
                    migration
                        .continue_history(&request.source_session_id, &request.native_thread_id)
                        .map_err(migration_error)?;
                    serialize(LegacyHistoryContinueResponse {
                        native_thread_id: request.native_thread_id,
                    })
                }
                _ => unreachable!("router dispatched an unregistered migration method"),
            }
        })
    }
}

fn message_snapshot(value: &serde_json::Value) -> Option<LegacyMessageSnapshot> {
    let role = value
        .get("role")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("unknown");
    let text = ["text", "message", "content"]
        .into_iter()
        .find_map(|key| value.get(key).and_then(serde_json::Value::as_str))?;
    Some(LegacyMessageSnapshot {
        role: role.to_string(),
        text: text.to_string(),
    })
}

fn report_response(
    report: catalyst_desktop_core::migration::MigrationReport,
    source_available: bool,
) -> MigrationStatusResponse {
    MigrationStatusResponse {
        state: run_state(report.state),
        source_available,
        items: report
            .items
            .into_iter()
            .map(|item| MigrationItemSnapshot {
                import_key: item.import_key,
                entity_kind: entity_kind(item.entity_kind).to_string(),
                action: action(item.action).to_string(),
                status: Some(item_status(item.status).to_string()),
                reason_code: item.reason_code,
                target_id: item.target_id,
            })
            .collect(),
    }
}

fn run_state(state: MigrationRunState) -> MigrationRunStateSnapshot {
    match state {
        MigrationRunState::NotStarted => MigrationRunStateSnapshot::NotStarted,
        MigrationRunState::Analyzing => MigrationRunStateSnapshot::Analyzing,
        MigrationRunState::Importing => MigrationRunStateSnapshot::Importing,
        MigrationRunState::Verifying => MigrationRunStateSnapshot::Verifying,
        MigrationRunState::Completed => MigrationRunStateSnapshot::Completed,
        MigrationRunState::CompletedWithSkips => MigrationRunStateSnapshot::CompletedWithSkips,
        MigrationRunState::FailedRecoverable => MigrationRunStateSnapshot::FailedRecoverable,
        MigrationRunState::FailedTerminal => MigrationRunStateSnapshot::FailedTerminal,
    }
}

fn entity_kind(kind: MigrationEntityKind) -> &'static str {
    match kind {
        MigrationEntityKind::Project => "project",
        MigrationEntityKind::Task => "task",
        MigrationEntityKind::Session => "session",
        MigrationEntityKind::Setting => "setting",
        MigrationEntityKind::EvidenceFs => "legacyEvidence",
        MigrationEntityKind::Source => "source",
    }
}

fn action(value: MigrationAction) -> &'static str {
    match value {
        MigrationAction::Migrate => "migrate",
        MigrationAction::Skip => "skip",
        MigrationAction::Fallback => "fallback",
        MigrationAction::Error => "error",
    }
}

fn item_status(status: MigrationItemStatus) -> &'static str {
    match status {
        MigrationItemStatus::Imported => "imported",
        MigrationItemStatus::Skipped => "skipped",
        MigrationItemStatus::Fallback => "fallback",
        MigrationItemStatus::Error => "error",
        MigrationItemStatus::Failed => "failed",
    }
}

fn migration_error(error: MigrationError) -> JSONRPCErrorError {
    if error == MigrationError::SourceUnavailable {
        return migration_source_unavailable();
    }
    JSONRPCErrorError {
        code: -32000,
        message: "Catalyst could not complete migration.".to_string(),
        data: Some(serde_json::json!({"code": "migration_unavailable"})),
    }
}

fn migration_source_unavailable() -> JSONRPCErrorError {
    JSONRPCErrorError {
        code: -32000,
        message: "The legacy Catalyst data directory is unavailable.".to_string(),
        data: Some(serde_json::json!({"code": "migration_source_unavailable"})),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application::migration::ports::{MigrationSession, MigrationSessionFactory};
    use codex_app_server::{AppServerRpcContext, AppServerRpcTransportContext};
    use std::sync::Arc;

    struct UnavailableSessions;
    impl MigrationSessionFactory for UnavailableSessions {
        fn open(&self) -> Result<Box<dyn MigrationSession + '_>, MigrationError> {
            Err(MigrationError::Unavailable)
        }
    }

    #[tokio::test]
    async fn storage_failure_precedes_invalid_params_for_all_migration_methods() {
        let controller =
            MigrationController::new(MigrationService::new(Arc::new(UnavailableSessions)));
        let context = AppServerRpcContext::new(AppServerRpcTransportContext::Stdio);
        for method in METHODS {
            let error = controller
                .handle(&context, method, Some(serde_json::json!({"invalid": true})))
                .await
                .unwrap_err();
            assert_eq!(error.code, -32000);
            assert_eq!(
                error.data,
                Some(serde_json::json!({"code": "migration_unavailable"}))
            );
        }
    }
}

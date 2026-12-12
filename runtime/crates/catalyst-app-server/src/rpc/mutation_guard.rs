use catalyst_app_server_protocol::{
    ARTIFACT_COPY_METHOD, ARTIFACT_DELETE_METHOD, CATALYST_TURN_START_METHOD,
    CREDENTIAL_DELETE_METHOD, CREDENTIAL_REVALIDATE_METHOD, CREDENTIAL_STORE_METHOD,
    FILE_LIST_METHOD, LEGACY_HISTORY_CONTINUE_METHOD, MIGRATION_ANALYZE_METHOD,
    MIGRATION_EXECUTE_METHOD, PLACEMENT_MOVE_METHOD, PROJECT_OPEN_METHOD, PROJECT_REMOVE_METHOD,
    QUICKSTART_RUN_METHOD, TASK_ARCHIVE_METHOD, TASK_CREATE_METHOD, TASK_MOVE_METHOD,
    TASK_RENAME_METHOD, THREAD_PIN_UPDATE_METHOD, THREAD_PLUGIN_GRANTS_UPDATE_METHOD,
    THREAD_SKILL_DEFAULTS_UPDATE_METHOD,
};

pub(super) fn is_mutating_method(method: &str) -> bool {
    matches!(
        method,
        catalyst_app_server_protocol::MODEL_EMBEDDING_METHOD
            | catalyst_app_server_protocol::TEMPLATE_COMPILE_METHOD
            | catalyst_app_server_protocol::MODEL_RERANK_METHOD
            | catalyst_app_server_protocol::MODEL_ANALYSIS_METHOD
            | ARTIFACT_COPY_METHOD
            | ARTIFACT_DELETE_METHOD
            | CREDENTIAL_STORE_METHOD
            | CREDENTIAL_REVALIDATE_METHOD
            | CREDENTIAL_DELETE_METHOD
            | PROJECT_OPEN_METHOD
            | PROJECT_REMOVE_METHOD
            | TASK_CREATE_METHOD
            | TASK_RENAME_METHOD
            | TASK_MOVE_METHOD
            | TASK_ARCHIVE_METHOD
            | THREAD_PIN_UPDATE_METHOD
            | THREAD_PLUGIN_GRANTS_UPDATE_METHOD
            | PLACEMENT_MOVE_METHOD
            | FILE_LIST_METHOD
            | THREAD_SKILL_DEFAULTS_UPDATE_METHOD
            | CATALYST_TURN_START_METHOD
            | QUICKSTART_RUN_METHOD
            | MIGRATION_ANALYZE_METHOD
            | MIGRATION_EXECUTE_METHOD
            | LEGACY_HISTORY_CONTINUE_METHOD
    )
}

pub(super) fn update_install_pending_error() -> codex_app_server_protocol::JSONRPCErrorError {
    codex_app_server_protocol::JSONRPCErrorError {
        code: -32081,
        message: "Desktop update installation is pending.".to_string(),
        data: Some(serde_json::json!({ "code": "update_install_pending" })),
    }
}

#[cfg(test)]
mod tests {
    use catalyst_app_server_protocol::THREAD_PLUGIN_GRANTS_UPDATE_METHOD;

    use super::is_mutating_method;

    #[test]
    fn profile_switch_is_guarded_as_a_workspace_mutation() {
        assert!(is_mutating_method(THREAD_PLUGIN_GRANTS_UPDATE_METHOD));
    }
}

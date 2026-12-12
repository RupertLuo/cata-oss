pub(crate) mod placement_context_resolver;
pub(crate) mod plugin_grant_repository;
pub(crate) mod run_metadata_store;
pub(crate) type SharedDatabase = std::sync::Arc<
    std::sync::Mutex<catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase>,
>;

pub(crate) mod thread_metadata_repository;
pub(crate) mod workspace_session;

pub(crate) mod turn_history_repository;

pub(crate) mod skill_defaults_repository;

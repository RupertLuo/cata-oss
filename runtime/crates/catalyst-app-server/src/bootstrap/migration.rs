//! Construct a request-scoped legacy migration adapter around the shared workspace database.
use crate::application::migration::migration_service::MigrationService;
use crate::infrastructure::migration::native_migration_session::NativeMigrationSessions;
use crate::rpc::migration_controller::MigrationController;
use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

pub(crate) fn build_migration_controller(
    database: Arc<Mutex<WorkspaceDatabase>>,
    codex_home: PathBuf,
    source_root: Option<PathBuf>,
) -> MigrationController {
    MigrationController::new(MigrationService::new(Arc::new(
        NativeMigrationSessions::new(database, codex_home, source_root),
    )))
}

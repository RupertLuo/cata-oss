use crate::application::quickstarts::quickstart_run_service::QuickStartRunService;
use crate::infrastructure::{
    quickstarts::{
        embedded_catalog::load_quickstart_catalog,
        workspace_quickstart_repository::WorkspaceQuickStartRepository,
    },
    sqlite::SharedDatabase,
};
use crate::rpc::{quickstart_controller::QuickStartController, turn_controller::TurnController};
use catalyst_private_skills::PrivateSkillProvider;
use std::sync::Arc;
pub(crate) fn build_quickstart_controller(
    database: SharedDatabase,
    provider: &PrivateSkillProvider,
    turns: Arc<TurnController>,
) -> QuickStartController {
    QuickStartController::new(
        QuickStartRunService::new(
            Arc::new(load_quickstart_catalog(provider)),
            Arc::new(WorkspaceQuickStartRepository::new(database)),
        ),
        Some(turns),
    )
}
#[cfg(test)]
pub(crate) fn unavailable_quickstarts(database: SharedDatabase) -> QuickStartController {
    QuickStartController::new(
        QuickStartRunService::new(
            Arc::new(
                crate::infrastructure::quickstarts::embedded_catalog::empty_quickstart_catalog(),
            ),
            Arc::new(WorkspaceQuickStartRepository::new(database)),
        ),
        None,
    )
}

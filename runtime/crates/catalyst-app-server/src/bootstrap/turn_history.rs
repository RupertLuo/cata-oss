use crate::application::turn_history::turn_history_service::TurnHistoryService;
use crate::infrastructure::sqlite::{
    SharedDatabase,
    turn_history_repository::{SharedTurnInputRepository, SharedTurnPresentationRepository},
};
use crate::rpc::{
    turn_input_controller::TurnInputController,
    turn_presentation_controller::TurnPresentationController,
};
use std::sync::Arc;
pub(crate) fn build_turn_history_controllers(
    database: SharedDatabase,
) -> (TurnInputController, TurnPresentationController) {
    let service = Arc::new(TurnHistoryService::new(
        Arc::new(SharedTurnInputRepository(Arc::clone(&database))),
        Arc::new(SharedTurnPresentationRepository(database)),
    ));
    (
        TurnInputController::new(Arc::clone(&service)),
        TurnPresentationController::new(service),
    )
}

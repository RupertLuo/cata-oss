use super::SharedDatabase;
use catalyst_desktop_core::application::ports::turn_input_repository::{
    TurnInputRepository, TurnInputRepositoryError,
};
use catalyst_desktop_core::application::ports::turn_presentation_repository::TurnPresentationRepository;
use catalyst_desktop_core::application::turn_preflight::TurnInputSnapshot;
use catalyst_desktop_core::domain::placements::ThreadId;
use catalyst_desktop_core::domain::turn_presentations::{TurnPresentation, TurnPresentationError};
use catalyst_desktop_core::infrastructure::sqlite::{
    turn_input_repository::SqliteTurnInputRepository,
    turn_presentation_repository::SqliteTurnPresentationRepository,
};

pub(crate) struct SharedTurnInputRepository(pub SharedDatabase);
impl TurnInputRepository for SharedTurnInputRepository {
    fn list(&self, ids: &[String]) -> Result<Vec<TurnInputSnapshot>, TurnInputRepositoryError> {
        let database = self
            .0
            .lock()
            .map_err(|_| TurnInputRepositoryError::Storage)?;
        SqliteTurnInputRepository::new(database.connection()).list(ids)
    }
}
pub(crate) struct SharedTurnPresentationRepository(pub SharedDatabase);
impl TurnPresentationRepository for SharedTurnPresentationRepository {
    fn list(&self, thread_id: &ThreadId) -> Result<Vec<TurnPresentation>, TurnPresentationError> {
        let database = self.0.lock().map_err(|_| TurnPresentationError::Storage)?;
        SqliteTurnPresentationRepository::new(database.connection()).list(thread_id)
    }
    fn read(&self, turn_id: &str) -> Result<Option<TurnPresentation>, TurnPresentationError> {
        let database = self.0.lock().map_err(|_| TurnPresentationError::Storage)?;
        SqliteTurnPresentationRepository::new(database.connection()).read(turn_id)
    }
}

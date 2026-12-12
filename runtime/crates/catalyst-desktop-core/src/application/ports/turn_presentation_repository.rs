use crate::domain::placements::ThreadId;
use crate::domain::turn_presentations::TurnPresentation;

pub use crate::domain::turn_presentations::TurnPresentationError;

pub trait TurnPresentationRepository {
    fn list(&self, thread_id: &ThreadId) -> Result<Vec<TurnPresentation>, TurnPresentationError>;

    fn read(&self, turn_id: &str) -> Result<Option<TurnPresentation>, TurnPresentationError>;
}

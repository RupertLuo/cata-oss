use crate::domain::placements::{PlacementTarget, ThreadId, ThreadPlacement};
use thiserror::Error;

pub trait PlacementRepository {
    fn get_or_create(
        &self,
        thread_id: &ThreadId,
        created_at: i64,
    ) -> Result<ThreadPlacement, PlacementRepositoryError>;
    fn placements_for(
        &self,
        thread_ids: &[ThreadId],
        created_at: i64,
    ) -> Result<Vec<ThreadPlacement>, PlacementRepositoryError>;
    fn move_placement(
        &self,
        thread_id: &ThreadId,
        target: &PlacementTarget,
        expected_revision: i64,
        updated_at: i64,
    ) -> Result<ThreadPlacement, PlacementRepositoryError>;
}

#[derive(Debug, Error)]
pub enum PlacementRepositoryError {
    #[error("placement revision conflict")]
    RevisionConflict { current: ThreadPlacement },
    #[error("placement target does not exist or is inconsistent")]
    InvalidTarget,
    #[error("placement database operation failed")]
    Sqlite(#[from] rusqlite::Error),
}

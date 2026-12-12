use crate::application::ports::placement_repository::{
    PlacementRepository, PlacementRepositoryError,
};
use crate::domain::placements::{PlacementTarget, ThreadId, ThreadPlacement};
use std::time::{SystemTime, UNIX_EPOCH};
use thiserror::Error;

pub struct PlacementService<R, A> {
    repository: R,
    activity: A,
}

pub struct MovePlacementCommand {
    pub thread_id: ThreadId,
    pub target: PlacementTarget,
    pub expected_revision: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ThreadActivity {
    Idle,
    Busy,
    ApprovalPending,
    CancellationPending,
}

pub trait ThreadActivityPort {
    fn activity(&self, thread_id: &ThreadId) -> ThreadActivity;
}

impl<T: ThreadActivityPort + ?Sized> ThreadActivityPort for &T {
    fn activity(&self, thread_id: &ThreadId) -> ThreadActivity {
        (*self).activity(thread_id)
    }
}

#[derive(Debug, Error)]
pub enum PlacementServiceError {
    #[error("placement revision conflict")]
    RevisionConflict { current: ThreadPlacement },
    #[error("thread is active: {0:?}")]
    ThreadActive(ThreadActivity),
    #[error("invalid placement target")]
    InvalidTarget,
    #[error(transparent)]
    Repository(#[from] PlacementRepositoryError),
}

impl<R: PlacementRepository, A: ThreadActivityPort> PlacementService<R, A> {
    pub fn new(repository: R, activity: A) -> Self {
        Self {
            repository,
            activity,
        }
    }

    pub fn placement_for(
        &self,
        thread_id: &ThreadId,
    ) -> Result<ThreadPlacement, PlacementServiceError> {
        self.repository
            .get_or_create(thread_id, unix_timestamp())
            .map_err(map_repository_error)
    }

    pub fn placements_for(
        &self,
        thread_ids: &[ThreadId],
    ) -> Result<Vec<ThreadPlacement>, PlacementServiceError> {
        self.repository
            .placements_for(thread_ids, unix_timestamp())
            .map_err(map_repository_error)
    }

    pub fn move_placement(
        &self,
        command: MovePlacementCommand,
    ) -> Result<ThreadPlacement, PlacementServiceError> {
        let activity = self.activity.activity(&command.thread_id);
        if activity != ThreadActivity::Idle {
            return Err(PlacementServiceError::ThreadActive(activity));
        }
        self.repository
            .move_placement(
                &command.thread_id,
                &command.target,
                command.expected_revision,
                unix_timestamp(),
            )
            .map_err(map_repository_error)
    }
}

fn map_repository_error(error: PlacementRepositoryError) -> PlacementServiceError {
    match error {
        PlacementRepositoryError::RevisionConflict { current } => {
            PlacementServiceError::RevisionConflict { current }
        }
        PlacementRepositoryError::InvalidTarget => PlacementServiceError::InvalidTarget,
        other => PlacementServiceError::Repository(other),
    }
}

fn unix_timestamp() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

use catalyst_desktop_core::application::ports::turn_input_repository::TurnInputRepository;
use catalyst_desktop_core::application::ports::turn_presentation_repository::TurnPresentationRepository;
use catalyst_desktop_core::application::turn_preflight::TurnInputSnapshot;
use catalyst_desktop_core::domain::placements::ThreadId;
use catalyst_desktop_core::domain::turn_presentations::TurnPresentation;
use std::collections::HashSet;
use std::sync::Arc;

const MAX_TURN_IDS: usize = 1_024;

pub(crate) struct TurnHistoryService {
    inputs: Arc<dyn TurnInputRepository + Send + Sync>,
    presentations: Arc<dyn TurnPresentationRepository + Send + Sync>,
}
impl TurnHistoryService {
    pub(crate) fn new(
        inputs: Arc<dyn TurnInputRepository + Send + Sync>,
        presentations: Arc<dyn TurnPresentationRepository + Send + Sync>,
    ) -> Self {
        Self {
            inputs,
            presentations,
        }
    }
    pub(crate) fn inputs(
        &self,
        thread_id: &str,
        turn_ids: &[String],
    ) -> Result<Vec<TurnInputSnapshot>, ()> {
        validate_input_query(thread_id, turn_ids)?;
        // Ancestor turn IDs are deliberately readable after thread branching. The request's
        // thread ID is validated, but must not become a storage filter for input snapshots.
        self.inputs.list(turn_ids).map_err(|_| ())
    }
    pub(crate) fn presentations(&self, thread_id: String) -> Result<Vec<TurnPresentation>, ()> {
        self.presentations
            .list(&ThreadId::new(thread_id))
            .map_err(|_| ())
    }
}
fn validate_input_query(thread_id: &str, turn_ids: &[String]) -> Result<(), ()> {
    if thread_id.trim().is_empty()
        || turn_ids.len() > MAX_TURN_IDS
        || turn_ids.iter().any(|id| id.trim().is_empty())
    {
        return Err(());
    }
    let unique = turn_ids.iter().collect::<HashSet<_>>();
    (unique.len() == turn_ids.len()).then_some(()).ok_or(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use catalyst_desktop_core::application::ports::turn_input_repository::TurnInputRepositoryError;
    use catalyst_desktop_core::domain::turn_presentations::TurnPresentationError;
    struct UnexpectedStorage;
    impl TurnInputRepository for UnexpectedStorage {
        fn list(&self, _: &[String]) -> Result<Vec<TurnInputSnapshot>, TurnInputRepositoryError> {
            panic!("invalid input must not access storage")
        }
    }
    impl TurnPresentationRepository for UnexpectedStorage {
        fn list(&self, _: &ThreadId) -> Result<Vec<TurnPresentation>, TurnPresentationError> {
            unreachable!()
        }
        fn read(&self, _: &str) -> Result<Option<TurnPresentation>, TurnPresentationError> {
            unreachable!()
        }
    }
    #[test]
    fn invalid_input_queries_do_not_access_storage() {
        let service =
            TurnHistoryService::new(Arc::new(UnexpectedStorage), Arc::new(UnexpectedStorage));
        for (thread_id, ids) in [
            (" ", vec![]),
            ("thread", vec!["".into()]),
            ("thread", vec!["same".into(), "same".into()]),
            ("thread", (0..1025).map(|id| id.to_string()).collect()),
        ] {
            assert!(service.inputs(thread_id, &ids).is_err());
        }
    }
}

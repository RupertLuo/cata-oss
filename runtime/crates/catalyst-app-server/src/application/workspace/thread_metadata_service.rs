//! Product-owned sidebar metadata; native thread content remains owned by Codex.

use std::collections::BTreeSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ThreadMetadataError {
    InvalidIds,
    Unavailable,
}

pub(crate) trait ThreadMetadataRepository {
    fn list_pin_status(
        &self,
        thread_ids: &[String],
    ) -> Result<Vec<(String, bool)>, ThreadMetadataError>;

    fn upsert_pin(&self, thread_id: &str, pinned: bool) -> Result<(), ThreadMetadataError>;
}

pub(crate) struct ThreadMetadataService<'a> {
    repository: &'a dyn ThreadMetadataRepository,
}

impl<'a> ThreadMetadataService<'a> {
    pub(crate) fn new(repository: &'a dyn ThreadMetadataRepository) -> Self {
        Self { repository }
    }

    pub(crate) fn list_pin_status(
        &self,
        thread_ids: &[String],
    ) -> Result<Vec<(String, bool)>, ThreadMetadataError> {
        validate_ids(thread_ids)?;
        self.repository.list_pin_status(thread_ids)
    }

    pub(crate) fn update_pin(
        &self,
        thread_id: &str,
        pinned: bool,
    ) -> Result<(), ThreadMetadataError> {
        if thread_id.trim().is_empty() {
            return Err(ThreadMetadataError::InvalidIds);
        }
        self.repository.upsert_pin(thread_id, pinned)
    }
}

fn validate_ids(thread_ids: &[String]) -> Result<(), ThreadMetadataError> {
    let unique = thread_ids.iter().collect::<BTreeSet<_>>();
    if thread_ids.len() > 2_000
        || unique.len() != thread_ids.len()
        || thread_ids
            .iter()
            .any(|thread_id| thread_id.trim().is_empty())
    {
        return Err(ThreadMetadataError::InvalidIds);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::{ThreadMetadataError, ThreadMetadataRepository, ThreadMetadataService};

    #[derive(Debug, PartialEq, Eq)]
    enum Call {
        List(Vec<String>),
        Update(String, bool),
    }

    #[derive(Default)]
    struct RecordingRepository {
        calls: RefCell<Vec<Call>>,
        unavailable: bool,
    }

    impl ThreadMetadataRepository for RecordingRepository {
        fn list_pin_status(
            &self,
            thread_ids: &[String],
        ) -> Result<Vec<(String, bool)>, ThreadMetadataError> {
            self.calls
                .borrow_mut()
                .push(Call::List(thread_ids.to_vec()));
            if self.unavailable {
                return Err(ThreadMetadataError::Unavailable);
            }
            Ok(thread_ids.iter().map(|id| (id.clone(), false)).collect())
        }

        fn upsert_pin(&self, thread_id: &str, pinned: bool) -> Result<(), ThreadMetadataError> {
            self.calls
                .borrow_mut()
                .push(Call::Update(thread_id.to_string(), pinned));
            if self.unavailable {
                return Err(ThreadMetadataError::Unavailable);
            }
            Ok(())
        }
    }

    #[test]
    fn invalid_id_sets_do_not_access_the_repository() {
        let repository = RecordingRepository::default();
        let service = ThreadMetadataService::new(&repository);
        let invalid_sets = [
            vec!["thread-a".to_string(), "thread-a".to_string()],
            vec![" \t".to_string()],
            (0..2_001).map(|index| format!("thread-{index}")).collect(),
        ];
        for ids in invalid_sets {
            assert_eq!(
                service.list_pin_status(&ids),
                Err(ThreadMetadataError::InvalidIds)
            );
        }
        assert!(repository.calls.borrow().is_empty());
    }

    #[test]
    fn blank_pin_target_does_not_access_the_repository() {
        let repository = RecordingRepository::default();
        let service = ThreadMetadataService::new(&repository);
        assert_eq!(
            service.update_pin(" \t", true),
            Err(ThreadMetadataError::InvalidIds)
        );
        assert!(repository.calls.borrow().is_empty());
    }

    #[test]
    fn valid_requests_preserve_order_and_exact_thread_identity() {
        let repository = RecordingRepository::default();
        let service = ThreadMetadataService::new(&repository);
        let ids = vec!["thread-b".to_string(), " thread-a ".to_string()];
        assert_eq!(
            service.list_pin_status(&ids).unwrap(),
            vec![(ids[0].clone(), false), (ids[1].clone(), false)]
        );
        assert!(service.list_pin_status(&[]).unwrap().is_empty());
        service.update_pin(&ids[1], true).unwrap();
        assert_eq!(
            *repository.calls.borrow(),
            vec![
                Call::List(ids.clone()),
                Call::List(Vec::new()),
                Call::Update(ids[1].clone(), true)
            ]
        );
    }

    #[test]
    fn repository_unavailability_is_preserved() {
        let repository = RecordingRepository {
            unavailable: true,
            ..Default::default()
        };
        let service = ThreadMetadataService::new(&repository);
        assert_eq!(
            service.list_pin_status(&["thread-a".to_string()]),
            Err(ThreadMetadataError::Unavailable)
        );
        assert_eq!(
            service.update_pin("thread-a", true),
            Err(ThreadMetadataError::Unavailable)
        );
    }
}

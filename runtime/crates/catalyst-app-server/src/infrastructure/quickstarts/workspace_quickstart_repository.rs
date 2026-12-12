use catalyst_desktop_core::domain::quickstarts::{QuickStartHistorySummary, QuickStartRunSnapshot};
use catalyst_desktop_core::infrastructure::sqlite::quickstart_run_repository::SqliteQuickStartRunRepository;

use crate::application::quickstarts::ports::{QuickStartRunRepository, QuickStartStorageError};
use crate::infrastructure::sqlite::SharedDatabase;

pub(crate) struct WorkspaceQuickStartRepository {
    database: SharedDatabase,
}

impl WorkspaceQuickStartRepository {
    pub(crate) fn new(database: SharedDatabase) -> Self {
        Self { database }
    }
}

impl QuickStartRunRepository for WorkspaceQuickStartRepository {
    fn save(&self, snapshot: &QuickStartRunSnapshot) -> Result<(), QuickStartStorageError> {
        let database = self
            .database
            .lock()
            .map_err(|_| QuickStartStorageError::Lock)?;
        SqliteQuickStartRunRepository::new(database.connection())
            .save(snapshot)
            .map_err(storage)
    }

    fn mark_accepted(
        &self,
        run_id: &str,
        thread_id: &str,
        turn_id: &str,
        title: &str,
        at: i64,
    ) -> Result<(), QuickStartStorageError> {
        let database = self
            .database
            .lock()
            .map_err(|_| QuickStartStorageError::Lock)?;
        SqliteQuickStartRunRepository::new(database.connection())
            .mark_accepted(run_id, thread_id, turn_id, title, at)
            .map_err(storage)
    }

    fn mark_failed(
        &self,
        run_id: &str,
        title: &str,
        at: i64,
    ) -> Result<(), QuickStartStorageError> {
        let database = self
            .database
            .lock()
            .map_err(|_| QuickStartStorageError::Lock)?;
        SqliteQuickStartRunRepository::new(database.connection())
            .mark_failed(run_id, title, at)
            .map_err(storage)
    }

    fn list_history(
        &self,
        limit: u32,
    ) -> Result<Vec<QuickStartHistorySummary>, QuickStartStorageError> {
        let database = self
            .database
            .lock()
            .map_err(|_| QuickStartStorageError::Lock)?;
        SqliteQuickStartRunRepository::new(database.connection())
            .list_history(limit)
            .map_err(storage)
    }
}

fn storage(
    error: catalyst_desktop_core::infrastructure::sqlite::quickstart_run_repository::QuickStartRunStoreError,
) -> QuickStartStorageError {
    QuickStartStorageError::Storage(Box::new(error))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application::quickstarts::quickstart_run_service::{
        AcceptedQuickStartTurn, QuickStartRunService, RunQuickStartCommand,
    };
    use catalyst_desktop_core::application::quickstart_contributor::QuickStartInput;
    use catalyst_desktop_core::application::quickstart_service::QuickStartService;
    use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;
    use std::sync::{Arc, Mutex};

    #[tokio::test]
    async fn snapshot_lock_is_released_before_native_submission_awaits() {
        let database = Arc::new(Mutex::new(WorkspaceDatabase::open(":memory:").unwrap()));
        let repository = Arc::new(WorkspaceQuickStartRepository::new(Arc::clone(&database)));
        let config = r#"{
            "schemaVersion": 1, "id": "memo", "version": "1.0.0", "label": "Memo",
            "description": "Write a memo", "promptTemplate": "Write a memo", "inputFields": [],
            "allowedArtifactKinds": ["document"], "outputFormat": "Word"
        }"#;
        let service = QuickStartRunService::new(
            Arc::new(QuickStartService::load(&[("memo.json", config)], &[])),
            repository.clone(),
        );
        service
            .run(
                RunQuickStartCommand {
                    run_id: "request-a".into(),
                    thread_id: "thread-a".into(),
                    quickstart_id: "memo".into(),
                    quickstart_version: "1.0.0".into(),
                    input: QuickStartInput {
                        edited_prompt: None,
                        values: Vec::new(),
                    },
                },
                |_| async {
                    {
                        let guard = database.try_lock().expect("snapshot lock must be released");
                        assert!(
                            SqliteQuickStartRunRepository::new(guard.connection())
                                .read("request-a")
                                .unwrap()
                                .is_some()
                        );
                    }
                    tokio::task::yield_now().await;
                    assert!(database.try_lock().is_ok());
                    Ok::<_, &'static str>(AcceptedQuickStartTurn {
                        thread_id: "thread-a".into(),
                        turn_id: "turn-a".into(),
                        response: (),
                    })
                },
            )
            .await
            .unwrap();
        let history = repository.list_history(30).unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].turn_id.as_deref(), Some("turn-a"));
    }
}

use std::sync::Mutex;

use super::*;

const CONFIG: &str = r#"{
  "schemaVersion": 1, "id": "memo", "version": "1.0.0", "label": "Memo",
  "description": "Write a memo", "promptTemplate": "Write a memo", "inputFields": [],
  "allowedArtifactKinds": ["document"], "outputFormat": "Word"
}"#;

#[derive(Default)]
struct RecordingRepository {
    events: Mutex<Vec<&'static str>>,
    fail_save: bool,
    fail_accepted: bool,
    fail_failed: bool,
}

impl RecordingRepository {
    fn record(&self, event: &'static str, fail: bool) -> Result<(), QuickStartStorageError> {
        self.events.lock().unwrap().push(event);
        if fail {
            Err(QuickStartStorageError::Lock)
        } else {
            Ok(())
        }
    }
}

impl QuickStartRunRepository for RecordingRepository {
    fn save(&self, snapshot: &QuickStartRunSnapshot) -> Result<(), QuickStartStorageError> {
        assert_eq!(snapshot.run_id, "request-a");
        assert_eq!(snapshot.definition.id.as_str(), "memo");
        self.record("save", self.fail_save)
    }
    fn mark_accepted(
        &self,
        run_id: &str,
        thread_id: &str,
        turn_id: &str,
        title: &str,
        _: i64,
    ) -> Result<(), QuickStartStorageError> {
        assert_eq!(
            (run_id, thread_id, turn_id, title),
            ("request-a", "native-thread", "native-turn", "Memo")
        );
        self.record("accepted", self.fail_accepted)
    }
    fn mark_failed(&self, run_id: &str, title: &str, _: i64) -> Result<(), QuickStartStorageError> {
        assert_eq!((run_id, title), ("request-a", "Memo"));
        self.record("failed", self.fail_failed)
    }
    fn list_history(
        &self,
        _: u32,
    ) -> Result<Vec<QuickStartHistorySummary>, QuickStartStorageError> {
        self.record("history", false)?;
        Ok(Vec::new())
    }
}

fn service(repository: Arc<RecordingRepository>) -> QuickStartRunService {
    QuickStartRunService::new(
        Arc::new(QuickStartService::load(&[("memo.json", CONFIG)], &[])),
        repository,
    )
}

fn command() -> RunQuickStartCommand {
    RunQuickStartCommand {
        run_id: "request-a".into(),
        thread_id: "requested-thread".into(),
        quickstart_id: "memo".into(),
        quickstart_version: "1.0.0".into(),
        input: QuickStartInput {
            edited_prompt: None,
            values: Vec::new(),
        },
    }
}

fn accepted() -> Result<AcceptedQuickStartTurn<&'static str>, &'static str> {
    Ok(AcceptedQuickStartTurn {
        thread_id: "native-thread".into(),
        turn_id: "native-turn".into(),
        response: "original response",
    })
}

#[tokio::test]
async fn run_saves_before_submitting_once_and_records_native_identity() {
    let repository = Arc::new(RecordingRepository::default());
    let service = service(Arc::clone(&repository));
    let observed = &repository;
    let result = service
        .run(command(), |submission| async move {
            assert_eq!(submission.run_id, "request-a");
            assert_eq!(submission.thread_id, "requested-thread");
            assert_eq!(submission.contribution.config_version, "1.0.0");
            observed.record("submit", false).unwrap();
            accepted()
        })
        .await
        .unwrap();
    assert_eq!(
        (
            result.quickstart_id.as_str(),
            result.config_version.as_str(),
            result.turn
        ),
        ("memo", "1.0.0", "original response")
    );
    assert_eq!(
        *repository.events.lock().unwrap(),
        ["save", "submit", "accepted"]
    );
}

#[tokio::test]
async fn failed_cleanup_never_replaces_the_submission_error() {
    let repository = Arc::new(RecordingRepository {
        fail_failed: true,
        ..Default::default()
    });
    let service = service(Arc::clone(&repository));
    let result = service
        .run(command(), |_| async {
            repository.record("submit", false).unwrap();
            Err::<AcceptedQuickStartTurn<()>, _>("original native error")
        })
        .await;
    assert!(matches!(
        result,
        Err(QuickStartRunError::Submission("original native error"))
    ));
    assert_eq!(
        *repository.events.lock().unwrap(),
        ["save", "submit", "failed"]
    );
}

#[tokio::test]
async fn failed_snapshot_save_does_not_submit_or_mark_failed() {
    let repository = Arc::new(RecordingRepository {
        fail_save: true,
        ..Default::default()
    });
    let result = service(Arc::clone(&repository))
        .run(command(), |_| async {
            repository.record("submit", false).unwrap();
            accepted()
        })
        .await;
    assert!(matches!(result, Err(QuickStartRunError::Storage)));
    assert_eq!(*repository.events.lock().unwrap(), ["save"]);
}

#[tokio::test]
async fn accepted_record_failure_remains_a_storage_error_without_failed_cleanup() {
    let repository = Arc::new(RecordingRepository {
        fail_accepted: true,
        ..Default::default()
    });
    let result = service(Arc::clone(&repository))
        .run(command(), |_| async {
            repository.record("submit", false).unwrap();
            accepted()
        })
        .await;
    assert!(matches!(result, Err(QuickStartRunError::Storage)));
    assert_eq!(
        *repository.events.lock().unwrap(),
        ["save", "submit", "accepted"]
    );
}

#[tokio::test]
async fn unavailable_configuration_and_invalid_input_never_touch_storage() {
    let repository = Arc::new(RecordingRepository::default());
    let service = service(Arc::clone(&repository));
    let mut unavailable = command();
    unavailable.quickstart_version = "2.0.0".into();
    let result = service.run(unavailable, |_| async { accepted() }).await;
    assert!(matches!(result, Err(QuickStartRunError::Unavailable)));
    let mut invalid = command();
    invalid.input.edited_prompt = Some(" ".into());
    let result = service.run(invalid, |_| async { accepted() }).await;
    assert!(matches!(result, Err(QuickStartRunError::InvalidInput)));
    assert!(repository.events.lock().unwrap().is_empty());
}

#[test]
fn invalid_history_limit_never_accesses_storage() {
    let repository = Arc::new(RecordingRepository::default());
    let service = service(Arc::clone(&repository));
    for limit in [0, 101] {
        assert!(matches!(
            service.history(limit),
            Err(QuickStartHistoryError::InvalidLimit)
        ));
    }
    assert!(repository.events.lock().unwrap().is_empty());
}

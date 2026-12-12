use std::sync::{Arc, Mutex};
use std::time::Duration;

use catalyst_app_server::background_usage::{
    BackgroundUsageSink, BackgroundUsageSubmissionApi, BackgroundUsageSubmissionFuture,
};
use catalyst_auth_client::{ProductSession, ProductSessionStore};
use catalyst_auth_protocol::{ModelUsageEvent, UsageEventsBatchResponse};
use catalyst_runtime::title_generation::{BackgroundUsageDraft, BackgroundUsageRecorder};
use secrecy::SecretString;
use tokio::sync::oneshot;

#[derive(Debug, Default)]
struct FlakyUsageApi {
    attempts: Mutex<usize>,
    submitted_ids: Mutex<Vec<Vec<String>>>,
}

impl BackgroundUsageSubmissionApi for FlakyUsageApi {
    fn submit(&self, events: Vec<ModelUsageEvent>) -> BackgroundUsageSubmissionFuture<'_> {
        let ids = events
            .into_iter()
            .map(|event| event.event_id)
            .collect::<Vec<_>>();
        Box::pin(async move {
            self.submitted_ids.lock().unwrap().push(ids.clone());
            let mut attempts = self.attempts.lock().unwrap();
            *attempts += 1;
            if *attempts == 1 {
                return Err(());
            }
            Ok(UsageEventsBatchResponse {
                accepted: ids,
                duplicate: Vec::new(),
                rejected: Vec::new(),
            })
        })
    }
}

#[derive(Debug)]
struct RecordingUsageApi {
    submitted_ids: Mutex<Vec<String>>,
    submitted: Mutex<Option<oneshot::Sender<()>>>,
}

impl BackgroundUsageSubmissionApi for RecordingUsageApi {
    fn submit(&self, events: Vec<ModelUsageEvent>) -> BackgroundUsageSubmissionFuture<'_> {
        let ids = events
            .into_iter()
            .map(|event| event.event_id)
            .collect::<Vec<_>>();
        Box::pin(async move {
            self.submitted_ids.lock().unwrap().extend(ids.clone());
            if let Some(submitted) = self.submitted.lock().unwrap().take() {
                let _ = submitted.send(());
            }
            Ok(UsageEventsBatchResponse {
                accepted: ids,
                duplicate: Vec::new(),
                rejected: Vec::new(),
            })
        })
    }
}

#[tokio::test]
async fn transient_failure_survives_restart_with_the_same_event_id() {
    let temp = tempfile::tempdir().unwrap();
    let sessions = ProductSessionStore::new_test_file(temp.path().join("session.json"));
    sessions
        .save(
            &ProductSession::new(
                SecretString::from("session-token"),
                "device-background-1",
                SecretString::from("device-private-key"),
                "device-public-key",
                "user-background-1",
            )
            .unwrap(),
        )
        .unwrap();
    let api = Arc::new(FlakyUsageApi::default());
    let outbox_path = temp.path().join("background-usage.sqlite3");

    let first =
        BackgroundUsageSink::open_with_api(&outbox_path, sessions.clone(), api.clone()).unwrap();
    first.record(draft()).unwrap();
    let event_id = first.pending_event_ids().unwrap().pop().unwrap();
    first.flush_once_at(1_800_000_000).await.unwrap();
    assert_eq!(
        first.pending_event_ids().unwrap(),
        std::slice::from_ref(&event_id)
    );
    drop(first);

    let restarted =
        BackgroundUsageSink::open_with_api(&outbox_path, sessions, api.clone()).unwrap();
    assert_eq!(
        restarted.pending_event_ids().unwrap(),
        std::slice::from_ref(&event_id)
    );
    restarted.flush_once_at(1_800_000_010).await.unwrap();
    assert!(restarted.pending_event_ids().unwrap().is_empty());

    let submitted = api.submitted_ids.lock().unwrap();
    assert_eq!(submitted.len(), 2);
    assert_eq!(submitted[0], std::slice::from_ref(&event_id));
    assert_eq!(submitted[1], [event_id]);
}

#[tokio::test]
async fn dropping_a_started_sink_releases_it_and_flushes_pending_usage() {
    let temp = tempfile::tempdir().unwrap();
    let sessions = ProductSessionStore::new_test_file(temp.path().join("session.json"));
    sessions
        .save(
            &ProductSession::new(
                SecretString::from("session-token"),
                "device-background-1",
                SecretString::from("device-private-key"),
                "device-public-key",
                "user-background-1",
            )
            .unwrap(),
        )
        .unwrap();
    let (submitted_tx, submitted_rx) = oneshot::channel();
    let api = Arc::new(RecordingUsageApi {
        submitted_ids: Mutex::new(Vec::new()),
        submitted: Mutex::new(Some(submitted_tx)),
    });
    let outbox_path = temp.path().join("background-usage.sqlite3");
    let sink =
        BackgroundUsageSink::open_with_api_started(&outbox_path, sessions.clone(), api.clone())
            .unwrap();
    let weak = Arc::downgrade(&sink);

    sink.record(draft()).unwrap();
    let event_id = sink.pending_event_ids().unwrap().pop().unwrap();
    drop(sink);

    assert!(weak.upgrade().is_none());
    tokio::time::timeout(Duration::from_secs(1), submitted_rx)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        api.submitted_ids.lock().unwrap().as_slice(),
        std::slice::from_ref(&event_id)
    );

    let reopened = BackgroundUsageSink::open_with_api(&outbox_path, sessions, api).unwrap();
    assert!(reopened.pending_event_ids().unwrap().is_empty());
}

fn draft() -> BackgroundUsageDraft {
    BackgroundUsageDraft {
        provider_id: "deepseek".to_string(),
        requested_model_id: "deepseek/deepseek-v4-flash".to_string(),
        effective_model_id: "deepseek/deepseek-v4-flash".to_string(),
        input_tokens: 120,
        cached_input_tokens: 0,
        output_tokens: 8,
        reasoning_output_tokens: 0,
        call_count: 1,
        max_call_input_tokens: 120,
        max_active_context_tokens: 120,
        cache_reset_count: 0,
        max_call_gap_ms: 0,
        cache_detail_available: false,
        reasoning_detail_available: false,
    }
}

#[derive(Debug, Default)]
struct MalformedAcknowledgementApi {
    attempts: Mutex<usize>,
    submitted_ids: Mutex<Vec<String>>,
}

impl BackgroundUsageSubmissionApi for MalformedAcknowledgementApi {
    fn submit(&self, events: Vec<ModelUsageEvent>) -> BackgroundUsageSubmissionFuture<'_> {
        Box::pin(async move {
            let id = events.into_iter().next().unwrap().event_id;
            self.submitted_ids.lock().unwrap().push(id.clone());
            let mut attempt = self.attempts.lock().unwrap();
            *attempt += 1;
            let mut response = UsageEventsBatchResponse {
                accepted: Vec::new(),
                duplicate: Vec::new(),
                rejected: Vec::new(),
            };
            match *attempt {
                1 => {} // Missing acknowledgement must not delete the queued event.
                2 => {
                    response.accepted.push(id.clone());
                    response.duplicate.push(id);
                }
                3 => response.accepted.push("another-event".into()),
                _ => response.accepted.push(id),
            }
            Ok(response)
        })
    }
}

fn save_account(sessions: &ProductSessionStore, user: &str) {
    sessions
        .save(
            &ProductSession::new(
                SecretString::from("fixture-session"),
                "fixture-device",
                SecretString::from("fixture-private-key"),
                "fixture-public-key",
                user,
            )
            .unwrap(),
        )
        .unwrap();
}

#[tokio::test]
async fn malformed_acknowledgements_retry_without_losing_or_reidentifying_events() {
    let temp = tempfile::tempdir().unwrap();
    let sessions = ProductSessionStore::new_test_file(temp.path().join("session.json"));
    save_account(&sessions, "owner-a");
    let api = Arc::new(MalformedAcknowledgementApi::default());
    let sink = BackgroundUsageSink::open_with_api(
        temp.path().join("usage.sqlite3"),
        sessions,
        api.clone(),
    )
    .unwrap();
    sink.record(draft()).unwrap();
    let id = sink.pending_event_ids().unwrap().pop().unwrap();
    for now in [1_800_000_000, 1_800_001_000, 1_800_002_000] {
        sink.flush_once_at(now).await.unwrap();
        assert_eq!(sink.pending_event_ids().unwrap(), [id.clone()]);
    }
    sink.flush_once_at(1_800_003_000).await.unwrap();
    assert!(sink.pending_event_ids().unwrap().is_empty());
    assert_eq!(*api.submitted_ids.lock().unwrap(), vec![id; 4]);
}

#[tokio::test]
async fn changing_accounts_never_uploads_the_previous_owners_queue() {
    let temp = tempfile::tempdir().unwrap();
    let sessions = ProductSessionStore::new_test_file(temp.path().join("session.json"));
    save_account(&sessions, "owner-a");
    let api = Arc::new(RecordingUsageApi {
        submitted_ids: Mutex::new(Vec::new()),
        submitted: Mutex::new(None),
    });
    let sink = BackgroundUsageSink::open_with_api(
        temp.path().join("usage.sqlite3"),
        sessions.clone(),
        api.clone(),
    )
    .unwrap();
    sink.record(draft()).unwrap();
    let owner_a_id = sink.pending_event_ids().unwrap().pop().unwrap();
    save_account(&sessions, "owner-b");
    sink.flush_once_at(1_800_000_000).await.unwrap();
    assert!(api.submitted_ids.lock().unwrap().is_empty());
    assert_eq!(sink.pending_event_ids().unwrap(), [owner_a_id.clone()]);
    sink.record(draft()).unwrap();
    sink.flush_once_at(1_800_000_001).await.unwrap();
    let submitted = api.submitted_ids.lock().unwrap().clone();
    assert_eq!(submitted.len(), 1);
    assert_ne!(submitted[0], owner_a_id);
    assert_eq!(sink.pending_event_ids().unwrap(), [owner_a_id.clone()]);
    save_account(&sessions, "owner-a");
    sink.flush_once_at(1_800_000_002).await.unwrap();
    assert!(sink.pending_event_ids().unwrap().is_empty());
    assert_eq!(api.submitted_ids.lock().unwrap()[1], owner_a_id);
}

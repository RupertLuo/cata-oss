// Boundary: Local Backend model-usage persistence acceptance tests; no PPT Pro or Runtime product ownership.

use std::sync::{Arc, Mutex};

use catalyst_codex_runtime_client::{SessionError, UsageEvent, UsageSubmitResponse};
use catalyst_core_service::{
    CanonicalModelCatalog, EnqueueOutcome, ModelUsageAccumulator, ModelUsageIdentity,
    TokenUsageCounters, TokenUsageObservation, UsageClientPlatform, UsageOutbox, UsageTransport,
    UsageTransportFuture, UsageUploadOutcome, UsageUploader,
};
use catalyst_protocol::{
    CredentialStatus, ModelProviderSnapshot, ModelSnapshot, ProviderListResponse,
};

const SENTINEL_CONTENT: &str = "usage-private-content-7f3c";
const SENTINEL_PATH: &str = "C:\\private\\usage-sentinel-7f3c.txt";
const SENTINEL_KEY: &str = "sk-usage-sentinel-7f3c";

#[test]
fn canonical_schema_three_qwen_event_is_queued_once_on_duplicate_replay() {
    let directory = tempfile::tempdir().unwrap();
    let outbox = UsageOutbox::open(directory.path().join("usage.sqlite3")).unwrap();
    outbox.activate_session("user-qwen", "device-qwen").unwrap();
    let event = UsageEvent {
        schema_version: 3,
        event_id: "33333333-3333-4333-8333-333333333333".to_string(),
        occurred_at: "2026-08-06T00:00:00Z".to_string(),
        installation_id: outbox.installation_id().to_string(),
        client_platform: catalyst_codex_runtime_client::UsageClientPlatform::WindowsX64,
        desktop_version: "1.8.0".to_string(),
        provider_id: "qwen".to_string(),
        requested_model_id: "qwen/qwen3.8-max".to_string(),
        effective_model_id: "qwen/qwen3.8-max".to_string(),
        input_tokens: 1_000,
        cached_input_tokens: 250,
        uncached_input_tokens: 750,
        output_tokens: 100,
        reasoning_output_tokens: 40,
        call_count: Some(2),
        max_call_input_tokens: Some(900),
        max_active_context_tokens: Some(1_100),
        cache_reset_count: Some(0),
        max_call_gap_ms: Some(42),
        cache_detail_available: Some(true),
        reasoning_detail_available: Some(true),
    };
    assert_eq!(
        outbox.enqueue_event(event.clone(), 100).unwrap(),
        EnqueueOutcome::Inserted
    );
    assert_eq!(
        outbox.enqueue_event(event.clone(), 100).unwrap(),
        EnqueueOutcome::Duplicate
    );
    let batch = outbox.ready_batch(100).unwrap().unwrap();
    assert_eq!(batch.events, [event]);
}

#[derive(Debug)]
struct FixedTransport {
    response: Mutex<Option<Result<UsageSubmitResponse, SessionError>>>,
    calls: Mutex<Vec<Vec<UsageEvent>>>,
}

impl UsageTransport for FixedTransport {
    fn submit_usage_events(&self, events: Vec<UsageEvent>) -> UsageTransportFuture<'_> {
        self.calls.lock().unwrap().push(events);
        Box::pin(async move { self.response.lock().unwrap().take().unwrap() })
    }
}

fn catalog() -> CanonicalModelCatalog {
    CanonicalModelCatalog::from_provider_list(&ProviderListResponse {
        default_model: "deepseek-chat".into(),
        model_providers: vec![ModelProviderSnapshot {
            id: "deepseek".into(),
            display_name: "DeepSeek".into(),
            selectable: true,
            credential_status: CredentialStatus::Managed,
            models: vec![
                ModelSnapshot {
                    id: "deepseek-chat".into(),
                    display_name: "DeepSeek Chat".into(),
                    supported_reasoning_efforts: Vec::new(),
                    default_reasoning_effort: None,
                },
                ModelSnapshot {
                    id: "deepseek-reasoner".into(),
                    display_name: "DeepSeek Reasoner".into(),
                    supported_reasoning_efforts: Vec::new(),
                    default_reasoning_effort: None,
                },
            ],
        }],
        search_services: Vec::new(),
    })
}

fn counters(input: i64, cached: i64, output: i64, reasoning: i64) -> TokenUsageCounters {
    TokenUsageCounters {
        input_tokens: input,
        cached_input_tokens: cached,
        output_tokens: output,
        reasoning_output_tokens: reasoning,
    }
}

#[tokio::test]
async fn windows_fixture_survives_offline_restart_once_and_never_persists_private_sentinels() {
    let mut accumulator = ModelUsageAccumulator::new(ModelUsageIdentity {
        installation_id: "11111111-1111-4111-8111-111111111111".into(),
        client_platform: UsageClientPlatform::WindowsX64,
        desktop_version: "1.8.0".into(),
    });
    accumulator.register_catalog(catalog());

    let private_thread = format!("{SENTINEL_CONTENT}|{SENTINEL_KEY}");
    accumulator.thread_started(&private_thread, "deepseek", "deepseek-chat");
    accumulator.turn_started(&private_thread, SENTINEL_PATH);
    accumulator.observe(
        &private_thread,
        SENTINEL_PATH,
        TokenUsageObservation {
            call: counters(100, 40, 30, 10),
            cumulative: counters(100, 40, 30, 10),
            active_context_tokens: None,
            observed_at_ms: None,
        },
    );
    accumulator.thread_model_updated(&private_thread, "deepseek", "deepseek-reasoner");
    assert!(accumulator.turn_completed(&private_thread, SENTINEL_PATH));

    accumulator.thread_model_updated(&private_thread, "deepseek", "deepseek-chat");
    accumulator.turn_started(&private_thread, "second-private-turn");
    // The running total still carries the first turn; only this call belongs here.
    accumulator.observe(
        &private_thread,
        "second-private-turn",
        TokenUsageObservation {
            call: counters(50, 0, 20, 0),
            cumulative: counters(150, 40, 50, 10),
            active_context_tokens: None,
            observed_at_ms: None,
        },
    );
    assert!(accumulator.turn_completed(&private_thread, "second-private-turn"));

    let drafts = accumulator.drain_finalized();
    assert_eq!(drafts.len(), 2);
    assert_eq!(drafts[0].requested_model_id, "deepseek-chat");
    assert_eq!(drafts[0].effective_model_id, "deepseek-reasoner");
    let totals = drafts.iter().fold([0_u64; 6], |mut total, event| {
        total[0] += event.input_tokens;
        total[1] += event.cached_input_tokens;
        total[2] += event.uncached_input_tokens;
        total[3] += event.output_tokens;
        total[4] += event.reasoning_output_tokens;
        total[5] += event.input_tokens + event.output_tokens;
        total
    });
    assert_eq!(totals, [150, 40, 110, 50, 10, 200]);

    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("usage.sqlite3");
    let outbox = Arc::new(UsageOutbox::open(&path).unwrap());
    outbox
        .activate_session("user-old-sentinel", "device-old-sentinel")
        .unwrap();
    for (index, mut draft) in drafts.into_iter().enumerate() {
        draft.event_id = Some(format!("44444444-4444-4444-8444-{index:012x}"));
        assert_eq!(
            outbox.enqueue_draft(draft, 100).unwrap(),
            EnqueueOutcome::Inserted
        );
    }
    let original = outbox.ready_batch(100).unwrap().unwrap();
    assert_eq!(original.events.len(), 2);
    assert_eq!(
        outbox
            .enqueue_event(original.events[0].clone(), 100)
            .unwrap(),
        EnqueueOutcome::Duplicate
    );
    let payload = serde_json::to_vec(&serde_json::json!({ "events": original.events })).unwrap();
    for sentinel in [SENTINEL_CONTENT, SENTINEL_PATH, SENTINEL_KEY] {
        assert!(
            !payload
                .windows(sentinel.len())
                .any(|window| window == sentinel.as_bytes())
        );
    }

    let offline = Arc::new(FixedTransport {
        response: Mutex::new(Some(Err(SessionError::InvalidResponse))),
        calls: Mutex::new(Vec::new()),
    });
    let uploader = UsageUploader::new(outbox.clone(), offline.clone());
    assert_eq!(
        uploader.run_once(100).await.unwrap(),
        UsageUploadOutcome::Deferred
    );
    assert_eq!(outbox.pending_count().unwrap(), 2);
    let first_delivery_ids: Vec<String> = offline.calls.lock().unwrap()[0]
        .iter()
        .map(|event| event.event_id.clone())
        .collect();
    assert_eq!(first_delivery_ids.len(), 2);
    drop(uploader);
    drop(outbox);

    let restarted = Arc::new(UsageOutbox::open(&path).unwrap());
    restarted
        .activate_session("user-old-sentinel", "device-old-sentinel")
        .unwrap();
    assert_eq!(restarted.pending_count().unwrap(), 2);
    let retry = restarted.ready_batch(105).unwrap().unwrap();
    let accepted_ids: Vec<String> = retry
        .events
        .iter()
        .map(|event| event.event_id.clone())
        .collect();
    let online = Arc::new(FixedTransport {
        response: Mutex::new(Some(Ok(UsageSubmitResponse {
            accepted: Vec::new(),
            duplicate: accepted_ids.clone(),
            rejected: Vec::new(),
        }))),
        calls: Mutex::new(Vec::new()),
    });
    let uploader = UsageUploader::new(restarted.clone(), online.clone());
    assert_eq!(
        uploader.run_once(105).await.unwrap(),
        UsageUploadOutcome::Submitted {
            accepted: 0,
            duplicate: 2,
            rejected: 0
        }
    );
    assert_eq!(accepted_ids, first_delivery_ids);
    let online_calls = online.calls.lock().unwrap();
    assert_eq!(online_calls.len(), 1);
    assert_eq!(
        online_calls[0]
            .iter()
            .map(|event| event.event_id.clone())
            .collect::<Vec<_>>(),
        first_delivery_ids
    );
    drop(online_calls);
    assert_eq!(restarted.pending_count().unwrap(), 0);

    assert_eq!(
        restarted
            .enqueue_event(original.events[0].clone(), 110)
            .unwrap(),
        EnqueueOutcome::Inserted
    );
    restarted
        .activate_session("user-new-sentinel", "device-new-sentinel")
        .unwrap();
    assert_eq!(restarted.pending_count().unwrap(), 0);
    drop(uploader);
    drop(restarted);

    for entry in std::fs::read_dir(directory.path()).unwrap() {
        let bytes = std::fs::read(entry.unwrap().path()).unwrap();
        for sentinel in [
            SENTINEL_CONTENT,
            SENTINEL_PATH,
            SENTINEL_KEY,
            "user-old-sentinel",
            "device-old-sentinel",
            "user-new-sentinel",
            "device-new-sentinel",
        ] {
            assert!(
                !bytes
                    .windows(sentinel.len())
                    .any(|window| window == sentinel.as_bytes())
            );
        }
    }
}

/// An outbox written before the shape columns existed must keep its rows and gain the columns.
///
/// The outbox has no migration runner — its schema is one `CREATE TABLE IF NOT EXISTS`, which does
/// nothing to a database that already exists. Every desktop that has ever reported usage has one,
/// so shipping the new columns without this would either lose the queue or silently drop every
/// shape. Both halves are checked: the pending row from the old schema still uploads, and a row
/// enqueued afterwards carries its shape back out of storage.
#[test]
fn an_outbox_from_before_turn_shape_keeps_its_rows_and_gains_the_columns() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("usage.sqlite3");

    // The pre-shape schema, written by hand: opening with the current code is what has to migrate.
    let legacy = rusqlite::Connection::open(&path).unwrap();
    legacy
        .execute_batch(
            "CREATE TABLE usage_metadata (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) STRICT;
             CREATE TABLE usage_events (
                event_id TEXT PRIMARY KEY NOT NULL, schema_version INTEGER NOT NULL,
                occurred_at TEXT NOT NULL, installation_id TEXT NOT NULL,
                client_platform TEXT NOT NULL, desktop_version TEXT NOT NULL,
                provider_id TEXT NOT NULL, requested_model_id TEXT NOT NULL,
                effective_model_id TEXT NOT NULL, input_tokens INTEGER NOT NULL,
                cached_input_tokens INTEGER NOT NULL, uncached_input_tokens INTEGER NOT NULL,
                output_tokens INTEGER NOT NULL, reasoning_output_tokens INTEGER NOT NULL,
                attempt_count INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL, payload_bytes INTEGER NOT NULL
             ) STRICT;
             CREATE TABLE usage_dead_letters (
                event_id TEXT PRIMARY KEY NOT NULL, code TEXT NOT NULL, recorded_at INTEGER NOT NULL
             ) STRICT;",
        )
        .unwrap();
    let installation = "11111111-1111-4111-8111-111111111111";
    legacy
        .execute(
            "INSERT INTO usage_metadata(key, value) VALUES ('installation_id', ?1)",
            [installation],
        )
        .unwrap();
    legacy
        .execute(
            "INSERT INTO usage_events(
                event_id, schema_version, occurred_at, installation_id, client_platform,
                desktop_version, provider_id, requested_model_id, effective_model_id,
                input_tokens, cached_input_tokens, uncached_input_tokens, output_tokens,
                reasoning_output_tokens, created_at, payload_bytes
             ) VALUES ('22222222-2222-4222-8222-222222222222', 1, '2026-07-30T00:00:00Z', ?1,
                'windows-x64', '1.2.3', 'qwen', 'qwen/qwen3.7-plus', 'qwen/qwen3.7-plus',
                100, 40, 60, 10, 0, 0, 400)",
            [installation],
        )
        .unwrap();
    drop(legacy);

    let outbox = UsageOutbox::open(&path).unwrap();
    let batch = outbox
        .ready_batch(1)
        .unwrap()
        .expect("the legacy row must survive the upgrade");
    assert_eq!(batch.events.len(), 1);
    assert_eq!(batch.events[0].schema_version, 1);
    assert_eq!(
        batch.events[0].call_count, None,
        "a schema-1 row has an unknown shape, not a shape of zeroes"
    );

    let draft = catalyst_core_service::ModelUsageEventDraft {
        event_id: Some("55555555-5555-4555-8555-555555555555".to_string()),
        occurred_at: "2026-07-31T00:00:00Z".to_string(),
        installation_id: installation.to_string(),
        client_platform: UsageClientPlatform::WindowsX64,
        desktop_version: "1.2.3".to_string(),
        provider_id: "qwen".to_string(),
        requested_model_id: "qwen/qwen3.7-plus".to_string(),
        effective_model_id: "qwen/qwen3.7-plus".to_string(),
        input_tokens: 200,
        cached_input_tokens: 80,
        uncached_input_tokens: 120,
        output_tokens: 20,
        reasoning_output_tokens: 5,
        cache_detail_available: true,
        reasoning_detail_available: true,
        shape: catalyst_core_service::TurnShape {
            call_count: 7,
            max_call_input_tokens: 367_408,
            max_active_context_tokens: 240_000,
            cache_reset_count: 3,
            max_call_gap_ms: 12_000,
        },
    };
    assert_eq!(
        outbox.enqueue_draft(draft, 2).unwrap(),
        EnqueueOutcome::Inserted
    );

    let batch = outbox
        .ready_batch(3)
        .unwrap()
        .expect("both rows should be ready");
    let fresh = batch
        .events
        .iter()
        .find(|event| event.schema_version == 3)
        .expect("the new row must be stored as schema 3");
    // Read back out of SQLite rather than asserting on what was handed in: the columns are new, so
    // a wrong index in the SELECT is exactly the mistake this has to catch.
    assert_eq!(fresh.event_id, "55555555-5555-4555-8555-555555555555");
    assert_eq!(fresh.call_count, Some(7));
    assert_eq!(fresh.max_call_input_tokens, Some(367_408));
    assert_eq!(fresh.max_active_context_tokens, Some(240_000));
    assert_eq!(fresh.cache_reset_count, Some(3));
    assert_eq!(fresh.max_call_gap_ms, Some(12_000));
    assert_eq!(fresh.cache_detail_available, Some(true));
    assert_eq!(fresh.reasoning_detail_available, Some(true));
}

use catalyst_codex_runtime_client::{
    MAX_USAGE_BATCH_BYTES, UsageClientPlatform, UsageEvent, UsageSubmitResponse,
};
use catalyst_core_service::{EnqueueOutcome, UsageOutbox, UsageOutboxLimits};
use chrono::Utc;

fn event(index: usize) -> UsageEvent {
    UsageEvent {
        schema_version: 1,
        event_id: format!("00000000-0000-4000-8000-{index:012x}"),
        occurred_at: Utc::now().to_rfc3339(),
        installation_id: "11111111-1111-4111-8111-111111111111".into(),
        client_platform: UsageClientPlatform::WindowsX64,
        desktop_version: "0.1.4".into(),
        provider_id: "deepseek".into(),
        requested_model_id: "deepseek-chat".into(),
        effective_model_id: "deepseek-chat".into(),
        input_tokens: 100,
        cached_input_tokens: 20,
        uncached_input_tokens: 80,
        output_tokens: 30,
        reasoning_output_tokens: 5,
        call_count: None,
        max_call_input_tokens: None,
        max_active_context_tokens: None,
        cache_reset_count: None,
        max_call_gap_ms: None,
        cache_detail_available: None,
        reasoning_detail_available: None,
    }
}

fn with_turn_shape(mut value: UsageEvent) -> UsageEvent {
    value.call_count = Some(1);
    value.max_call_input_tokens = Some(100);
    value.max_active_context_tokens = Some(120);
    value.cache_reset_count = Some(0);
    value.max_call_gap_ms = Some(10);
    value
}

#[test]
fn usage_wire_schema_combinations_are_exact() {
    let directory = tempfile::tempdir().unwrap();
    let outbox = UsageOutbox::open(directory.path().join("usage.sqlite3")).unwrap();

    let schema_1 = event(900);
    let mut schema_2 = with_turn_shape(event(901));
    schema_2.schema_version = 2;
    let mut schema_3 = with_turn_shape(event(902));
    schema_3.schema_version = 3;
    schema_3.cache_detail_available = Some(true);
    schema_3.reasoning_detail_available = Some(false);

    for value in [schema_1, schema_2.clone(), schema_3.clone()] {
        assert_eq!(
            outbox.enqueue_event(value, 100).unwrap(),
            EnqueueOutcome::Inserted
        );
    }

    let invalid = [
        with_turn_shape(event(903)),
        UsageEvent {
            schema_version: 2,
            cache_detail_available: Some(true),
            reasoning_detail_available: Some(true),
            ..schema_2
        },
        UsageEvent {
            schema_version: 3,
            reasoning_detail_available: None,
            ..schema_3.clone()
        },
        UsageEvent {
            schema_version: 4,
            ..schema_3
        },
    ];
    for value in invalid {
        assert_eq!(
            outbox.enqueue_event(value, 100).unwrap(),
            EnqueueOutcome::DeadLettered
        );
    }
}

#[test]
fn outbox_is_wal_persistent_idempotent_and_bounded_by_count_and_bytes() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("usage.sqlite3");
    let outbox = UsageOutbox::open(&path).unwrap();
    assert_eq!(outbox.journal_mode().unwrap(), "wal");
    let installation_id = outbox.installation_id().to_string();
    assert_eq!(
        outbox.enqueue_event(event(1), 100).unwrap(),
        EnqueueOutcome::Inserted
    );
    assert_eq!(
        outbox.enqueue_event(event(1), 100).unwrap(),
        EnqueueOutcome::Duplicate
    );
    drop(outbox);

    let connection = rusqlite::Connection::open(&path).unwrap();
    let columns = {
        let mut statement = connection
            .prepare("PRAGMA table_info(usage_events)")
            .unwrap();
        statement
            .query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };
    assert_eq!(
        columns,
        [
            "event_id",
            "session_binding",
            "schema_version",
            "occurred_at",
            "installation_id",
            "client_platform",
            "desktop_version",
            "provider_id",
            "requested_model_id",
            "effective_model_id",
            "input_tokens",
            "cached_input_tokens",
            "uncached_input_tokens",
            "output_tokens",
            "reasoning_output_tokens",
            "call_count",
            "max_call_input_tokens",
            "max_active_context_tokens",
            "cache_reset_count",
            "max_call_gap_ms",
            "cache_detail_available",
            "reasoning_detail_available",
            "attempt_count",
            "next_attempt_at",
            "created_at",
            "payload_bytes",
        ]
    );
    let schema = columns.join(" ");
    for forbidden in ["thread", "turn", "user", "group", "content", "path"] {
        assert!(!schema.contains(forbidden));
    }
    drop(connection);

    let outbox = UsageOutbox::open(&path).unwrap();
    assert_eq!(outbox.installation_id(), installation_id);
    assert!(
        outbox
            .contains("00000000-0000-4000-8000-000000000001")
            .unwrap()
    );
    for index in 2..=105 {
        outbox.enqueue_event(event(index), 100).unwrap();
    }
    let batch = outbox.ready_batch(100).unwrap().unwrap();
    assert_eq!(batch.events.len(), 100);
    assert!(
        serde_json::to_vec(&serde_json::json!({"events":batch.events}))
            .unwrap()
            .len()
            <= 256 * 1024
    );

    let aggregate = UsageOutbox::open(directory.path().join("aggregate.sqlite3")).unwrap();
    let mut large_events = Vec::new();
    for index in 201..=202 {
        let mut large = event(index);
        large.desktop_version = format!("0.1.4+{}", "x".repeat(MAX_USAGE_BATCH_BYTES / 2));
        assert_eq!(
            aggregate.enqueue_event(large.clone(), 100).unwrap(),
            EnqueueOutcome::Inserted
        );
        large_events.push(large);
    }
    assert!(
        serde_json::to_vec(&serde_json::json!({"events": large_events}))
            .unwrap()
            .len()
            > MAX_USAGE_BATCH_BYTES
    );
    let batch = aggregate.ready_batch(100).unwrap().unwrap();
    assert_eq!(batch.events.len(), 1);
    assert!(
        serde_json::to_vec(&serde_json::json!({"events": batch.events}))
            .unwrap()
            .len()
            <= MAX_USAGE_BATCH_BYTES
    );
}

#[test]
fn partial_ack_retry_dead_letter_logout_retention_and_queue_cap_are_transactional() {
    let directory = tempfile::tempdir().unwrap();
    let limits = UsageOutboxLimits {
        max_queue_bytes: 1_800,
        retention_seconds: 30 * 24 * 60 * 60,
        max_dead_letters: 10_000,
    };
    let outbox =
        UsageOutbox::open_with_limits(directory.path().join("usage.sqlite3"), limits).unwrap();
    for index in 1..=5 {
        outbox.enqueue_event(event(index), 100).unwrap();
    }
    assert!(outbox.pending_count().unwrap() < 5);

    let batch = outbox.ready_batch(100).unwrap().unwrap();
    let accepted = batch.events[0].event_id.clone();
    let rejected = batch.events[1].event_id.clone();
    let duplicates = batch.events[2..]
        .iter()
        .map(|event| event.event_id.clone())
        .collect();
    outbox
        .apply_response(
            &batch,
            &UsageSubmitResponse {
                accepted: vec![accepted.clone()],
                duplicate: duplicates,
                rejected: vec![catalyst_codex_runtime_client::UsageEventRejection {
                    event_id: rejected.clone(),
                    code: "event_invalid".into(),
                }],
            },
            101,
        )
        .unwrap();
    assert_eq!(outbox.dead_letter_count().unwrap(), 1);

    outbox.enqueue_event(event(50), 101).unwrap();
    let retry = outbox.ready_batch(101).unwrap().unwrap();
    outbox.mark_retry(&retry, 101).unwrap();
    assert!(outbox.ready_batch(101).unwrap().is_none());
    assert!(outbox.ready_batch(106).unwrap().is_some());

    outbox.enqueue_event(event(99), 0).unwrap();
    outbox.cleanup(31 * 24 * 60 * 60).unwrap();
    assert_eq!(outbox.dead_letter_count().unwrap(), 0);
    assert!(
        !outbox
            .contains("00000000-0000-4000-8000-000000000099")
            .unwrap()
    );
    outbox.clear_session().unwrap();
    assert_eq!(outbox.pending_count().unwrap(), 0);
}

#[test]
fn oversized_events_are_dead_lettered_without_starving_later_valid_events() {
    let directory = tempfile::tempdir().unwrap();
    let outbox = UsageOutbox::open(directory.path().join("usage.sqlite3")).unwrap();
    let mut oversized = event(1);
    oversized.effective_model_id = "x".repeat(300 * 1024);
    assert_eq!(
        outbox.enqueue_event(oversized, 100).unwrap(),
        EnqueueOutcome::DeadLettered
    );
    outbox.enqueue_event(event(2), 100).unwrap();

    let batch = outbox.ready_batch(100).unwrap().unwrap();
    assert_eq!(batch.events.len(), 1);
    assert_eq!(batch.events[0].event_id, event(2).event_id);
    assert_eq!(outbox.dead_letter_count().unwrap(), 1);
}

#[test]
fn retry_backoff_grows_exponentially_and_caps_at_one_hour() {
    let directory = tempfile::tempdir().unwrap();
    let outbox = UsageOutbox::open(directory.path().join("usage.sqlite3")).unwrap();
    outbox.enqueue_event(event(1), 100).unwrap();
    let mut now = 100;
    let expected_delays = [5, 10, 20, 40, 80, 160, 320, 640, 1280, 2560, 3600, 3600];
    for delay in expected_delays {
        let batch = outbox.ready_batch(now).unwrap().unwrap();
        outbox.mark_retry(&batch, now).unwrap();
        assert!(outbox.ready_batch(now + delay - 1).unwrap().is_none());
        assert!(outbox.ready_batch(now + delay).unwrap().is_some());
        now += delay;
    }
}

#[test]
fn dead_letters_are_bounded_and_rejection_codes_are_stable_and_private() {
    let directory = tempfile::tempdir().unwrap();
    let limits = UsageOutboxLimits {
        max_queue_bytes: 64 * 1024 * 1024,
        retention_seconds: 30 * 24 * 60 * 60,
        max_dead_letters: 2,
    };
    let outbox =
        UsageOutbox::open_with_limits(directory.path().join("usage.sqlite3"), limits).unwrap();
    for index in 1..=3 {
        outbox
            .enqueue_event(event(index), 100 + index as i64)
            .unwrap();
        let batch = outbox.ready_batch(100 + index as i64).unwrap().unwrap();
        outbox
            .apply_response(
                &batch,
                &UsageSubmitResponse {
                    accepted: Vec::new(),
                    duplicate: Vec::new(),
                    rejected: vec![catalyst_codex_runtime_client::UsageEventRejection {
                        event_id: event(index).event_id,
                        code: "event_invalid".into(),
                    }],
                },
                100 + index as i64,
            )
            .unwrap();
    }
    assert_eq!(outbox.dead_letter_count().unwrap(), 2);
    assert!(!outbox.dead_letter_contains(&event(1).event_id).unwrap());

    outbox.enqueue_event(event(4), 200).unwrap();
    let batch = outbox.ready_batch(200).unwrap().unwrap();
    let invalid = outbox.apply_response(
        &batch,
        &UsageSubmitResponse {
            accepted: Vec::new(),
            duplicate: Vec::new(),
            rejected: vec![catalyst_codex_runtime_client::UsageEventRejection {
                event_id: event(4).event_id,
                code: "private details must never be stored".into(),
            }],
        },
        200,
    );
    assert!(invalid.is_err());
    assert!(outbox.contains(&event(4).event_id).unwrap());
}

#[test]
fn quarantined_outboxes_are_disabled_and_discarded_before_reopen() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("usage.sqlite3");
    let outbox = UsageOutbox::open(&path).unwrap();
    outbox.enqueue_event(event(1), 100).unwrap();
    outbox.disable_and_quarantine().unwrap();
    assert!(!outbox.is_enabled());
    assert!(UsageOutbox::quarantine_marker_exists(&path));
    drop(outbox);

    let reopened = UsageOutbox::open(&path).unwrap();
    assert!(reopened.is_enabled());
    assert_eq!(reopened.pending_count().unwrap(), 0);
    assert!(!UsageOutbox::quarantine_marker_exists(&path));
}

#[test]
fn recovered_session_clears_quarantine_before_reenabling_and_preserves_new_events() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("usage.sqlite3");
    let marker = std::path::PathBuf::from(format!("{}.quarantine", path.display()));
    let outbox = UsageOutbox::open(&path).unwrap();
    outbox.activate_session("user-old", "device-old").unwrap();
    outbox.deactivate();

    std::fs::create_dir(&marker).unwrap();
    assert!(outbox.activate_session("user-new", "device-new").is_err());
    assert!(!outbox.is_enabled());

    std::fs::remove_dir(&marker).unwrap();
    outbox.activate_session("user-new", "device-new").unwrap();
    assert!(outbox.is_enabled());
    outbox.enqueue_event(event(9), 100).unwrap();
    drop(outbox);

    let reopened = UsageOutbox::open(&path).unwrap();
    assert_eq!(reopened.pending_count().unwrap(), 1);
}

#[test]
fn concurrent_first_open_uses_one_authoritative_installation_id() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("usage.sqlite3");
    let first_path = path.clone();
    let second_path = path.clone();
    let first = std::thread::spawn(move || {
        UsageOutbox::open(first_path)
            .unwrap()
            .installation_id()
            .to_string()
    });
    let second = std::thread::spawn(move || {
        UsageOutbox::open(second_path)
            .unwrap()
            .installation_id()
            .to_string()
    });
    assert_eq!(first.join().unwrap(), second.join().unwrap());
}

#[test]
fn session_binding_partitions_events_without_persisting_raw_identity() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("usage.sqlite3");
    let outbox = UsageOutbox::open(&path).unwrap();
    outbox.activate_session("user-old", "device-old").unwrap();
    let mut expected = event(1);
    expected.installation_id = outbox.installation_id().to_string();
    outbox.enqueue_event(expected.clone(), 100).unwrap();
    outbox.deactivate();
    outbox.activate_session("user-new", "device-new").unwrap();
    assert!(outbox.is_enabled());
    assert_eq!(outbox.pending_count().unwrap(), 0);
    assert!(outbox.ready_batch(100).unwrap().is_none());

    outbox.activate_session("user-old", "device-old").unwrap();
    let restored = outbox.ready_batch(100).unwrap().unwrap();
    assert_eq!(restored.events, [expected]);

    drop(outbox);
    let bytes = std::fs::read(path).unwrap();
    for forbidden in [
        b"user-old".as_slice(),
        b"device-old",
        b"user-new",
        b"device-new",
    ] {
        assert!(
            !bytes
                .windows(forbidden.len())
                .any(|window| window == forbidden)
        );
    }
}

#[test]
fn rejected_events_keep_the_complete_payload_in_quarantine() {
    let directory = tempfile::tempdir().unwrap();
    let outbox = UsageOutbox::open(directory.path().join("usage.sqlite3")).unwrap();
    outbox.activate_session("user-a", "device-a").unwrap();
    let mut rejected = event(41);
    rejected.installation_id = outbox.installation_id().to_string();
    outbox.enqueue_event(rejected.clone(), 100).unwrap();
    let batch = outbox.ready_batch(100).unwrap().unwrap();
    outbox
        .apply_response(
            &batch,
            &UsageSubmitResponse {
                accepted: Vec::new(),
                duplicate: Vec::new(),
                rejected: vec![catalyst_codex_runtime_client::UsageEventRejection {
                    event_id: rejected.event_id.clone(),
                    code: "event_invalid".into(),
                }],
            },
            101,
        )
        .unwrap();

    assert_eq!(
        outbox.quarantined_event(&rejected.event_id).unwrap(),
        Some(rejected)
    );
}

// These are synthetic historical shapes derived from today's writer, not released artifacts.
fn legacy_outbox_fixture(path: &std::path::Path, version: i64) -> (String, UsageEvent) {
    let outbox = UsageOutbox::open(path).unwrap();
    let installation_id = outbox.installation_id().to_owned();
    outbox
        .activate_session("fixture-owner", "fixture-device")
        .unwrap();
    let mut pending = event(990);
    pending.installation_id.clone_from(&installation_id);
    outbox.enqueue_event(pending.clone(), 100).unwrap();
    drop(outbox);
    let connection = rusqlite::Connection::open(path).unwrap();
    connection
        .execute_batch("ALTER TABLE usage_events DROP COLUMN call_count;")
        .unwrap();
    connection
        .pragma_update(None, "user_version", version)
        .unwrap();
    (installation_id, pending)
}

#[test]
fn outbox_backup_failure_preserves_unversioned_and_same_version_pending_data() {
    for version in [0, 1] {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("model-usage-v1.sqlite3");
        let (identity, _) = legacy_outbox_fixture(&path, version);
        std::fs::write(directory.path().join(".schema-backups"), b"blocked").unwrap();
        for _ in 0..2 {
            assert!(matches!(
                UsageOutbox::open(&path),
                Err(catalyst_core_service::UsageOutboxError::Migration(_))
            ));
            let connection = rusqlite::Connection::open(&path).unwrap();
            assert_eq!(
                connection
                    .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
                    .unwrap(),
                version
            );
            assert_eq!(
                connection
                    .query_row(
                        "SELECT value FROM usage_metadata WHERE key = 'installation_id'",
                        [],
                        |row| row.get::<_, String>(0)
                    )
                    .unwrap(),
                identity
            );
            assert_eq!(
                connection
                    .query_row("SELECT event_id FROM usage_events", [], |row| row
                        .get::<_, String>(0))
                    .unwrap(),
                event(990).event_id
            );
            assert!(
                connection
                    .query_row(
                        "SELECT session_binding <> '' FROM usage_events",
                        [],
                        |row| row.get::<_, bool>(0)
                    )
                    .unwrap()
            );
            assert_eq!(connection.query_row("SELECT COUNT(*) FROM pragma_table_info('usage_events') WHERE name = 'call_count'", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
            assert!(!UsageOutbox::quarantine_marker_exists(&path));
        }
    }
}

#[test]
fn interrupted_outbox_migration_rolls_back_then_resumes_with_original_identity_and_event() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("model-usage-v1.sqlite3");
    let (identity, expected_event) = legacy_outbox_fixture(&path, 0);
    let connection = rusqlite::Connection::open(&path).unwrap();
    // Abort a real migration statement after ALTER, without adding a production failure hook.
    connection
        .execute_batch(
            "UPDATE usage_events SET session_binding = '';
        CREATE TRIGGER fail_binding_backfill BEFORE UPDATE ON usage_events
        BEGIN SELECT RAISE(ABORT, 'fixture interrupted migration'); END;",
        )
        .unwrap();
    drop(connection);
    assert!(UsageOutbox::open(&path).is_err());
    let connection = rusqlite::Connection::open(&path).unwrap();
    assert_eq!(
        connection
            .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(
        connection
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('usage_events') WHERE name = 'call_count'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
    assert_eq!(
        connection
            .query_row("SELECT event_id FROM usage_events", [], |row| row
                .get::<_, String>(0))
            .unwrap(),
        event(990).event_id
    );
    connection
        .execute_batch("DROP TRIGGER fail_binding_backfill;")
        .unwrap();
    drop(connection);
    let reopened = UsageOutbox::open(&path).unwrap();
    assert_eq!(reopened.installation_id(), identity);
    let batch = reopened.ready_batch(100).unwrap().unwrap();
    assert_eq!(batch.events, vec![expected_event]);
    drop(reopened);
    let reopened = UsageOutbox::open(&path).unwrap();
    assert_eq!(reopened.installation_id(), identity);
    assert_eq!(reopened.pending_count().unwrap(), 1);
    assert!(directory.path().join(".schema-backups").is_dir());
    let manifest = migration_support::manifest::read_manifest(directory.path())
        .unwrap()
        .unwrap();
    assert_eq!(manifest.databases["model-usage"].version, 1);
    assert_eq!(
        manifest.databases["model-usage"].status,
        migration_support::manifest::DatabaseState::Ready
    );
}

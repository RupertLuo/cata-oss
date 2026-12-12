// Responsibility (core): EventJournal sequencing, byte/count retention, replay/resync horizons
// and subscriber continuity; shared_event_fixture_matches_rust_serde_envelope owns Rust producer
// serialization against fixtures/event-contract.json, also consumed by Renderer contract tests.
// Fixture owner: this file's fresh in-memory journal per case; the shared JSON belongs to the
// Local API event producer, so schema/fixture changes also trigger its Renderer consumer.
// Trigger: journal retention/delivery or envelope schema; choose the corresponding named case.
// Minimum: cargo test --locked -p catalyst-local-api --test events <case> -- --exact (320 rules).
// Does not prove WebSocket/stdio ordering or cross-process delivery; transports own those proofs.

use catalyst_local_api::{EventJournal, EventJournalLimits, ProductState, Replay};

#[test]
fn shared_event_fixture_matches_rust_serde_envelope() {
    let journal = EventJournal::new("service-contract-fixture", 1);
    let event = journal.publish(
        17,
        "runtime.stateChanged",
        serde_json::json!({"state": ProductState::Ready}),
    );
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/event-contract.json")).unwrap();

    assert_eq!(serde_json::to_value(event).unwrap(), fixture);
}

#[test]
fn journal_sequences_events_and_detects_replay_gaps() {
    let journal = EventJournal::new("service-1", 2);
    let first = journal.publish(1, "runtime.ready", serde_json::json!({}));
    let second = journal.publish(2, "account.updated", serde_json::json!({}));
    let third = journal.publish(3, "thread.updated", serde_json::json!({}));
    assert_eq!(
        (first.sequence(), second.sequence(), third.sequence()),
        (1, 2, 3)
    );
    assert!(matches!(
        journal.replay_after(0),
        Replay::ResyncRequired { latest: 3 }
    ));
    let Replay::Events(events) = journal.replay_after(1) else {
        panic!("expected replay")
    };
    assert_eq!(
        events
            .iter()
            .map(|event| event.sequence())
            .collect::<Vec<_>>(),
        vec![2, 3]
    );
}

#[test]
fn empty_and_current_replays_are_empty() {
    let journal = EventJournal::new("service-1", 2);
    assert_eq!(journal.replay_after(0), Replay::Events(Vec::new()));
    journal.publish(1, "runtime.ready", serde_json::json!({}));
    assert_eq!(journal.replay_after(1), Replay::Events(Vec::new()));
}

#[tokio::test]
async fn subscribers_receive_new_events_in_sequence() {
    let journal = EventJournal::new("service-1", 4);
    let mut receiver = journal.subscribe();
    journal.publish(1, "runtime.ready", serde_json::json!({}));
    journal.publish(2, "account.updated", serde_json::json!({}));
    assert_eq!(receiver.recv().await.unwrap().sequence(), 1);
    assert_eq!(receiver.recv().await.unwrap().sequence(), 2);
}

#[tokio::test]
async fn small_events_do_not_lag_because_of_the_max_event_byte_budget() {
    let limits = EventJournalLimits::new(256, 1024);
    let journal = EventJournal::with_limits("service-1", 8, limits);
    let mut receiver = journal.subscribe();

    for revision in 1..=6 {
        journal.publish(revision, "ready", serde_json::json!({}));
    }

    assert_eq!(
        limits.max_retained_bytes / limits.max_event_bytes,
        4,
        "the old worst-case payload budget would only allocate four broadcast slots"
    );
    for expected in 1..=6 {
        assert_eq!(receiver.recv().await.unwrap().sequence(), expected);
    }
}

#[tokio::test]
async fn journal_horizon_lag_reports_the_gap_and_recovers_at_the_oldest_event() {
    let payload = serde_json::json!({});
    let one_event_budget = EventJournal::new("service-1", 1)
        .publish(1, "ready", payload.clone())
        .serialized()
        .len();
    let journal = EventJournal::with_limits(
        "service-1",
        8,
        EventJournalLimits::new(one_event_budget, one_event_budget),
    );
    let mut receiver = journal.subscribe();

    for revision in 1..=3 {
        journal.publish(revision, "ready", payload.clone());
    }

    assert!(matches!(
        receiver.recv().await,
        Err(tokio::sync::broadcast::error::RecvError::Lagged(2))
    ));
    assert_eq!(receiver.recv().await.unwrap().sequence(), 3);
    assert_eq!(
        journal.replay_after(0),
        Replay::ResyncRequired { latest: 3 }
    );

    journal.publish(4, "ready", payload);
    assert_eq!(receiver.recv().await.unwrap().sequence(), 4);
}

#[tokio::test]
async fn oversized_event_is_replaced_without_a_sequence_hole() {
    let journal = EventJournal::with_limits("service-1", 8, EventJournalLimits::new(256, 1024));
    let mut receiver = journal.subscribe();

    let first = journal.publish(1, "runtime.ready", serde_json::json!({}));
    let replacement = journal.publish(
        2,
        "thread.updated",
        serde_json::json!({"body": "x".repeat(512)}),
    );
    let third = journal.publish(3, "account.updated", serde_json::json!({}));

    assert_eq!(
        (first.sequence(), replacement.sequence(), third.sequence()),
        (1, 2, 3)
    );
    assert_eq!(replacement.kind(), "runtime.resyncRequired");
    assert_eq!(replacement.payload()["reason"], "event_too_large");
    assert!(
        !replacement
            .serialized()
            .windows(32)
            .any(|bytes| bytes == b"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx")
    );
    assert_eq!(receiver.recv().await.unwrap().kind(), "runtime.ready");
    assert_eq!(
        receiver.recv().await.unwrap().kind(),
        "runtime.resyncRequired"
    );
    assert_eq!(receiver.recv().await.unwrap().kind(), "account.updated");
}

#[test]
fn event_size_limit_is_inclusive_and_uses_the_smaller_budget() {
    let payload = serde_json::json!({"body": "boundary-body"});
    let probe = EventJournal::new("service-boundary", 1).publish(1, "probe", payload.clone());
    let exact_size = probe.serialized().len();

    let exact = EventJournal::with_limits(
        "service-boundary",
        1,
        EventJournalLimits::new(exact_size, exact_size),
    )
    .publish(1, "probe", payload.clone());
    assert_eq!(exact.kind(), "probe");
    assert_eq!(exact.serialized().len(), exact_size);

    for limits in [
        EventJournalLimits::new(exact_size - 1, usize::MAX),
        EventJournalLimits::new(usize::MAX, exact_size - 1),
    ] {
        let marker = EventJournal::with_limits("service-boundary", 1, limits).publish(
            1,
            "probe",
            payload.clone(),
        );
        assert_eq!(marker.kind(), "runtime.resyncRequired");
        assert!(
            !marker
                .serialized()
                .windows(13)
                .any(|bytes| bytes == b"boundary-body")
        );
    }
}

#[test]
fn retained_bytes_evict_old_events_and_move_the_replay_horizon() {
    let probe = EventJournal::new("service-probe", 1).publish(
        1,
        "probe",
        serde_json::json!({"value": "x".repeat(32)}),
    );
    let one_event_budget = probe.serialized().len();
    let journal = EventJournal::with_limits(
        "service-probe",
        8,
        EventJournalLimits::new(one_event_budget, one_event_budget),
    );

    journal.publish(1, "probe", serde_json::json!({"value": "x".repeat(32)}));
    journal.publish(2, "probe", serde_json::json!({"value": "x".repeat(32)}));

    assert!(journal.retained_serialized_bytes() <= one_event_budget);
    assert_eq!(
        journal.replay_after(0),
        Replay::ResyncRequired { latest: 2 }
    );
    let Replay::Events(events) = journal.replay_after(1) else {
        panic!("expected the retained byte window")
    };
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].sequence(), 2);
}

#[test]
fn empty_retained_window_requires_resync_behind_latest() {
    let journal = EventJournal::with_limits("service-1", 4, EventJournalLimits::new(0, 0));
    let marker = journal.publish(1, "too-large", serde_json::json!({}));

    assert_eq!(marker.kind(), "runtime.resyncRequired");
    assert_eq!(journal.retained_serialized_bytes(), 0);
    assert_eq!(
        journal.replay_after(0),
        Replay::ResyncRequired { latest: 1 }
    );
    assert_eq!(journal.replay_after(1), Replay::Events(Vec::new()));
}

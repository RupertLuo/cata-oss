use catalyst_local_api::{BeginMutation, MutationLedger, MutationLedgerError};

#[test]
fn completed_mutation_replays_response_without_second_execution() {
    let ledger = MutationLedger::<String>::default();
    assert_eq!(ledger.begin("turn", "request-1"), BeginMutation::Started);
    ledger
        .complete("turn", "request-1", &"turn-42".to_string())
        .unwrap();
    assert_eq!(
        ledger.begin("turn", "request-1"),
        BeginMutation::Replay("turn-42".to_string())
    );
}

#[test]
fn in_flight_duplicate_is_rejected_and_abort_allows_retry() {
    let ledger = MutationLedger::<String>::default();
    assert_eq!(
        ledger.begin("credential", "request-2"),
        BeginMutation::Started
    );
    assert_eq!(
        ledger.begin("credential", "request-2"),
        BeginMutation::InFlight
    );
    ledger.abort("credential", "request-2");
    assert_eq!(
        ledger.begin("credential", "request-2"),
        BeginMutation::Started
    );
}

#[test]
fn exclusive_begin_rejects_a_different_request_for_the_same_resource_only() {
    let ledger = MutationLedger::<String>::default();
    assert_eq!(
        ledger.begin("thread.start", "request-1"),
        BeginMutation::Started
    );
    assert_eq!(
        ledger.begin("thread.start", "request-2"),
        BeginMutation::Started,
        "ordinary mutation scopes retain their existing concurrency"
    );

    let exclusive = MutationLedger::<String>::default();
    assert_eq!(
        exclusive.begin_exclusive(
            "integration.plugin.install:drive",
            "integration.plugin:drive",
            "request-1",
        ),
        BeginMutation::Started
    );
    assert_eq!(
        exclusive.begin_exclusive(
            "integration.plugin.uninstall:drive",
            "integration.plugin:drive",
            "request-2",
        ),
        BeginMutation::ResourceInFlight
    );
    assert_eq!(
        exclusive.begin_exclusive(
            "integration.plugin.install:calendar",
            "integration.plugin:calendar",
            "request-3",
        ),
        BeginMutation::Started
    );
}

#[test]
fn completing_an_unknown_mutation_fails_closed() {
    let ledger = MutationLedger::<String>::default();
    assert_eq!(
        ledger.complete("turn", "missing", &"turn-42".to_string()),
        Err(MutationLedgerError::NotInFlight)
    );
}

#[test]
fn completed_response_cache_is_bounded() {
    let ledger = MutationLedger::<String>::with_capacity(1);
    assert_eq!(ledger.begin("turn", "request-1"), BeginMutation::Started);
    ledger
        .complete("turn", "request-1", &"turn-1".to_string())
        .unwrap();
    assert_eq!(ledger.begin("turn", "request-2"), BeginMutation::Started);
    ledger
        .complete("turn", "request-2", &"turn-2".to_string())
        .unwrap();
    assert_eq!(ledger.begin("turn", "request-1"), BeginMutation::Started);
    assert_eq!(
        ledger.begin("turn", "request-2"),
        BeginMutation::Replay("turn-2".to_string())
    );
}

#[test]
fn completed_response_cache_downgrades_oldest_entries_by_retained_bytes() {
    let ledger = MutationLedger::<String>::with_limits(10, 6);
    assert_eq!(ledger.begin("turn", "request-1"), BeginMutation::Started);
    ledger
        .complete("turn", "request-1", &"1234".to_string())
        .unwrap();
    assert_eq!(ledger.begin("turn", "request-2"), BeginMutation::Started);
    ledger
        .complete("turn", "request-2", &"5678".to_string())
        .unwrap();

    assert_eq!(
        ledger.begin("turn", "request-1"),
        BeginMutation::ReplayUnavailable
    );
    assert_eq!(
        ledger.begin("turn", "request-2"),
        BeginMutation::Replay("5678".to_string())
    );
}

#[test]
fn oversized_response_keeps_a_deny_tombstone_instead_of_reexecuting() {
    let ledger = MutationLedger::<String>::with_limits(10, 3);
    assert_eq!(
        ledger.begin_with_fingerprint("turn", "request-1", "body=a"),
        BeginMutation::Started
    );
    ledger
        .complete("turn", "request-1", &"oversized".to_string())
        .unwrap();

    assert_eq!(
        ledger.begin_with_fingerprint("turn", "request-1", "body=a"),
        BeginMutation::ReplayUnavailable
    );
    assert_eq!(
        ledger.begin_with_fingerprint("turn", "request-1", "body=b"),
        BeginMutation::FingerprintMismatch
    );
}

#[test]
fn response_byte_limit_is_inclusive() {
    let ledger = MutationLedger::<String>::with_limits(10, 6);
    assert_eq!(ledger.begin("turn", "at-limit"), BeginMutation::Started);
    ledger
        .complete("turn", "at-limit", &"1234".to_string())
        .unwrap();
    assert_eq!(
        ledger.begin("turn", "at-limit"),
        BeginMutation::Replay("1234".to_string())
    );

    assert_eq!(ledger.begin("turn", "over-limit"), BeginMutation::Started);
    ledger
        .complete("turn", "over-limit", &"12345".to_string())
        .unwrap();
    assert_eq!(
        ledger.begin("turn", "over-limit"),
        BeginMutation::ReplayUnavailable
    );
}

#[test]
fn fingerprint_storage_is_independent_of_input_length() {
    let ledger = MutationLedger::<String>::with_limits(10, 64);
    let fingerprint = "x".repeat(1024 * 1024);
    assert_eq!(
        ledger.begin_with_fingerprint("turn", "request-1", &fingerprint),
        BeginMutation::Started
    );
    ledger
        .complete("turn", "request-1", &"ok".to_string())
        .unwrap();
    assert_eq!(
        ledger.begin_with_fingerprint("turn", "request-1", &fingerprint),
        BeginMutation::Replay("ok".to_string())
    );
    assert_eq!(
        ledger.begin_with_fingerprint("turn", "request-1", "different"),
        BeginMutation::FingerprintMismatch
    );
}

#[test]
fn replay_requires_the_exact_same_mutation_fingerprint() {
    let ledger = MutationLedger::<String>::default();
    assert_eq!(
        ledger.begin_with_fingerprint("context", "request-1", "revision=3;file=a"),
        BeginMutation::Started
    );
    ledger
        .complete("context", "request-1", &"context-4".to_string())
        .unwrap();
    assert_eq!(
        ledger.begin_with_fingerprint("context", "request-1", "revision=3;file=a"),
        BeginMutation::Replay("context-4".to_string())
    );
    assert_eq!(
        ledger.begin_with_fingerprint("context", "request-1", "revision=3;file=b"),
        BeginMutation::FingerprintMismatch
    );
}

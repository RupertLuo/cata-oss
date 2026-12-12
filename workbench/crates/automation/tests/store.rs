use catalyst_automation::{
    AutomationDefinition, AutomationDraft, AutomationId, AutomationSchedule, AutomationStore,
    DefinitionMutationIntent, DefinitionMutationOutcome, ExecutionPhase, FailurePolicy,
    OverlapPolicy, ProviderModelRef, RunState, RunTerminalState, StoreError,
};
use chrono::{DateTime, Utc};
use rusqlite::Connection;
use std::sync::{
    Arc, Barrier,
    atomic::{AtomicU64, Ordering},
};
use tempfile::tempdir;

const ACCOUNT: &str = "account-a";
const ACCOUNT_B: &str = "account-b";
const SERVICE: &str = "service-a";

static TEST_MUTATION_REQUEST: AtomicU64 = AtomicU64::new(1);

fn next_mutation_request() -> String {
    format!(
        "automation-store-test-{}",
        TEST_MUTATION_REQUEST.fetch_add(1, Ordering::Relaxed)
    )
}

trait TestDefinitionMutations {
    fn test_create(
        &mut self,
        account_id: &str,
        draft: AutomationDraft,
        now_ms: i64,
    ) -> Result<AutomationDefinition, StoreError>;
    fn test_update(
        &mut self,
        account_id: &str,
        id: &AutomationId,
        expected_revision: u64,
        draft: AutomationDraft,
        now_ms: i64,
    ) -> Result<AutomationDefinition, StoreError>;
    fn test_pause(
        &mut self,
        account_id: &str,
        id: &AutomationId,
        expected_revision: u64,
        now_ms: i64,
    ) -> Result<AutomationDefinition, StoreError>;
    fn test_resume(
        &mut self,
        account_id: &str,
        id: &AutomationId,
        expected_revision: u64,
        now_ms: i64,
    ) -> Result<AutomationDefinition, StoreError>;
    fn test_delete(
        &mut self,
        account_id: &str,
        id: &AutomationId,
        expected_revision: u64,
        now_ms: i64,
    ) -> Result<AutomationDefinition, StoreError>;
}

impl TestDefinitionMutations for AutomationStore {
    fn test_create(
        &mut self,
        account_id: &str,
        draft: AutomationDraft,
        now_ms: i64,
    ) -> Result<AutomationDefinition, StoreError> {
        let request_id = next_mutation_request();
        let outcome = AutomationStore::create(
            self,
            account_id,
            &request_id,
            1,
            DefinitionMutationIntent::ExecuteOrReplay,
            draft,
            now_ms,
        )?;
        self.acknowledge_mutation_delivery_by_request(account_id, &request_id, now_ms)?;
        Ok(outcome.into_definition())
    }

    fn test_update(
        &mut self,
        account_id: &str,
        id: &AutomationId,
        expected_revision: u64,
        draft: AutomationDraft,
        now_ms: i64,
    ) -> Result<AutomationDefinition, StoreError> {
        let request_id = next_mutation_request();
        let outcome = AutomationStore::update(
            self,
            account_id,
            &request_id,
            1,
            DefinitionMutationIntent::ExecuteOrReplay,
            id,
            expected_revision,
            draft,
            now_ms,
        )?;
        self.acknowledge_mutation_delivery_by_request(account_id, &request_id, now_ms)?;
        Ok(outcome.into_definition())
    }

    fn test_pause(
        &mut self,
        account_id: &str,
        id: &AutomationId,
        expected_revision: u64,
        now_ms: i64,
    ) -> Result<AutomationDefinition, StoreError> {
        let request_id = next_mutation_request();
        let outcome = AutomationStore::pause(
            self,
            account_id,
            &request_id,
            1,
            DefinitionMutationIntent::ExecuteOrReplay,
            id,
            expected_revision,
            now_ms,
        )?;
        self.acknowledge_mutation_delivery_by_request(account_id, &request_id, now_ms)?;
        Ok(outcome.into_definition())
    }

    fn test_resume(
        &mut self,
        account_id: &str,
        id: &AutomationId,
        expected_revision: u64,
        now_ms: i64,
    ) -> Result<AutomationDefinition, StoreError> {
        let request_id = next_mutation_request();
        let outcome = AutomationStore::resume(
            self,
            account_id,
            &request_id,
            1,
            DefinitionMutationIntent::ExecuteOrReplay,
            id,
            expected_revision,
            now_ms,
        )?;
        self.acknowledge_mutation_delivery_by_request(account_id, &request_id, now_ms)?;
        Ok(outcome.into_definition())
    }

    fn test_delete(
        &mut self,
        account_id: &str,
        id: &AutomationId,
        expected_revision: u64,
        now_ms: i64,
    ) -> Result<AutomationDefinition, StoreError> {
        let request_id = next_mutation_request();
        let outcome = AutomationStore::delete(
            self,
            account_id,
            &request_id,
            1,
            DefinitionMutationIntent::ExecuteOrReplay,
            id,
            expected_revision,
            now_ms,
        )?;
        self.acknowledge_mutation_delivery_by_request(account_id, &request_id, now_ms)?;
        Ok(outcome.into_definition())
    }
}

fn at(value: &str) -> DateTime<Utc> {
    value.parse().unwrap()
}

fn draft(at_value: &str) -> AutomationDraft {
    AutomationDraft {
        name: "Daily brief".into(),
        workspace: r"D:\workspace".into(),
        prompt: "Prepare the daily brief.".into(),
        model: ProviderModelRef {
            provider_id: "deepseek".into(),
            model_id: "deepseek-v4".into(),
        },
        permission_profile_id: ":read-only".into(),
        private_skills: vec!["evidence-draft".into()],
        timeout_seconds: 900,
        overlap_policy: OverlapPolicy::Skip,
        max_concurrency: 1,
        failure_policy: FailurePolicy::Stop,
        schedule: AutomationSchedule::Once { at: at(at_value) },
    }
}

fn queued_draft() -> AutomationDraft {
    let mut value = draft("2026-07-11T00:00:00Z");
    value.overlap_policy = OverlapPolicy::Queue;
    value.max_concurrency = 2;
    value.schedule = AutomationSchedule::Cron {
        expression: "* * * * *".into(),
        timezone: "UTC".into(),
    };
    value
}

#[test]
fn definition_pages_use_stable_newest_first_keysets_and_bind_authority() {
    let dir = tempdir().unwrap();
    let mut store = AutomationStore::open(dir.path().join("automations.sqlite3")).unwrap();
    for _ in 0..3 {
        store
            .test_create(ACCOUNT, draft("2026-07-10T00:00:01Z"), 100)
            .unwrap();
    }

    let first = store.list_page(SERVICE, ACCOUNT, 7, None, 2).unwrap();
    assert_eq!(first.data.len(), 2);
    assert!(first.data[0].id.as_str() > first.data[1].id.as_str());
    let second = store
        .list_page(SERVICE, ACCOUNT, 7, first.next_cursor.as_deref(), 2)
        .unwrap();
    assert_eq!(second.data.len(), 1);
    assert!(second.next_cursor.is_none());
    assert!(first.data[1].id.as_str() > second.data[0].id.as_str());
    assert!(matches!(
        store.list_page(
            SERVICE,
            ACCOUNT,
            7,
            Some("definitions.v2:100:automation_0123456789abcdef0123456789abcdef"),
            2
        ),
        Err(StoreError::InvalidCursor)
    ));
    assert!(matches!(
        store.list_page(SERVICE, "account-b", 7, first.next_cursor.as_deref(), 2),
        Err(StoreError::InvalidCursor)
    ));
    assert!(matches!(
        store.list_page(SERVICE, ACCOUNT, 8, first.next_cursor.as_deref(), 2),
        Err(StoreError::InvalidCursor)
    ));
    assert!(matches!(
        store.list_page("service-b", ACCOUNT, 7, first.next_cursor.as_deref(), 2),
        Err(StoreError::InvalidCursor)
    ));
}

#[test]
fn run_pages_use_descending_keysets_and_bind_the_definition() {
    let dir = tempdir().unwrap();
    let mut store = AutomationStore::open(dir.path().join("automations.sqlite3")).unwrap();
    let definition = store.test_create(ACCOUNT, queued_draft(), 0).unwrap();
    let other = store.test_create(ACCOUNT, queued_draft(), 0).unwrap();
    for _ in 0..3 {
        store.enqueue_run(ACCOUNT, &definition.id, 100).unwrap();
    }

    let first = store
        .list_runs_page(SERVICE, ACCOUNT, 7, &definition.id, None, 2)
        .unwrap();
    assert_eq!(first.data.len(), 2);
    assert!(first.data[0].id.as_str() > first.data[1].id.as_str());
    let cursor = first.next_cursor.as_deref().unwrap();
    let definition_cursor = store
        .list_page(SERVICE, ACCOUNT, 7, None, 1)
        .unwrap()
        .next_cursor
        .unwrap();
    let second = store
        .list_runs_page(SERVICE, ACCOUNT, 7, &definition.id, Some(cursor), 2)
        .unwrap();
    assert_eq!(second.data.len(), 1);
    assert!(second.next_cursor.is_none());
    assert!(first.data[1].id.as_str() > second.data[0].id.as_str());
    assert!(matches!(
        store.list_runs_page(SERVICE, ACCOUNT, 7, &other.id, Some(cursor), 2),
        Err(StoreError::InvalidCursor)
    ));
    assert!(matches!(
        store.list_runs_page(SERVICE, ACCOUNT, 8, &definition.id, Some(cursor), 2),
        Err(StoreError::InvalidCursor)
    ));
    assert!(matches!(
        store.list_runs_page(SERVICE, "account-b", 7, &definition.id, Some(cursor), 2),
        Err(StoreError::InvalidCursor)
    ));
    assert!(matches!(
        store.list_runs_page(
            SERVICE,
            ACCOUNT,
            7,
            &definition.id,
            Some(&definition_cursor),
            2
        ),
        Err(StoreError::InvalidCursor)
    ));
    assert!(matches!(
        store.list_page(SERVICE, ACCOUNT, 7, Some(cursor), 2),
        Err(StoreError::InvalidCursor)
    ));
    assert!(matches!(
        store.list_runs_page("service-b", ACCOUNT, 7, &definition.id, Some(cursor), 2),
        Err(StoreError::InvalidCursor)
    ));
}

fn downgrade_current_database_to_v5(path: &std::path::Path) {
    let connection = Connection::open(path).unwrap();
    connection
        .pragma_update(None, "foreign_keys", "OFF")
        .unwrap();
    connection
        .execute_batch(
            "DROP INDEX automation_runs_due;
             DROP INDEX automation_runs_history;
             DROP INDEX automation_definitions_due;
             DROP INDEX automation_definitions_owner_key;
             DROP TABLE automation_mutation_deliveries;
             DROP TABLE automation_mutation_receipts;
             DROP TABLE automation_legacy_owner;
             ALTER TABLE automation_runs RENAME TO automation_runs_v6;
             ALTER TABLE automation_definitions RENAME TO automation_definitions_v6;
             CREATE TABLE automation_definitions (
                id TEXT PRIMARY KEY NOT NULL,
                revision INTEGER NOT NULL CHECK (revision >= 1),
                paused INTEGER NOT NULL CHECK (paused IN (0, 1)),
                next_run_at_ms INTEGER,
                max_concurrency INTEGER NOT NULL CHECK (max_concurrency BETWEEN 1 AND 8),
                draft_json TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL,
                deleted_at_ms INTEGER
             );
             INSERT INTO automation_definitions
             SELECT id, revision, paused, next_run_at_ms, max_concurrency, draft_json,
                    created_at_ms, updated_at_ms, deleted_at_ms
               FROM automation_definitions_v6;
             CREATE TABLE automation_runs (
                id TEXT PRIMARY KEY NOT NULL,
                automation_id TEXT NOT NULL REFERENCES automation_definitions(id),
                execution_intent_id TEXT NOT NULL UNIQUE,
                attempt INTEGER NOT NULL CHECK (attempt >= 0),
                state TEXT NOT NULL,
                execution_phase TEXT NOT NULL,
                scheduled_for_ms INTEGER NOT NULL,
                lease_owner TEXT,
                lease_fence TEXT,
                lease_expires_at_ms INTEGER,
                thread_id TEXT,
                turn_id TEXT,
                error_code TEXT,
                failure_json TEXT,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL,
                completed_at_ms INTEGER,
                definition_revision INTEGER,
                execution_draft_json TEXT,
                termination_intent TEXT
             );
             INSERT INTO automation_runs
             SELECT id, automation_id, execution_intent_id, attempt, state, execution_phase,
                    scheduled_for_ms, lease_owner, lease_fence, lease_expires_at_ms,
                    thread_id, turn_id, error_code, failure_json, created_at_ms,
                    updated_at_ms, completed_at_ms, definition_revision,
                    execution_draft_json, termination_intent
               FROM automation_runs_v6;
             DROP TABLE automation_runs_v6;
             DROP TABLE automation_definitions_v6;
             CREATE INDEX automation_definitions_due
                ON automation_definitions(paused, deleted_at_ms, next_run_at_ms);
             CREATE INDEX automation_runs_due
                ON automation_runs(state, scheduled_for_ms, lease_expires_at_ms);
             CREATE INDEX automation_runs_history
                ON automation_runs(automation_id, created_at_ms DESC);
             PRAGMA user_version = 5;",
        )
        .unwrap();
}

#[test]
fn unstarted_transient_failures_schedule_bounded_atomic_retries_with_backoff() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let due = at("2026-07-10T00:00:01Z").timestamp_millis();
    let mut retrying = draft("2026-07-10T00:00:01Z");
    retrying.failure_policy = FailurePolicy::Retry {
        max_attempts: 2,
        backoff_seconds: 30,
    };
    let definition = store.test_create(ACCOUNT, retrying, 0).unwrap();
    let first = store
        .claim_due(ACCOUNT, due, "core-a", 60_000, 1)
        .unwrap()
        .remove(0);
    assert_eq!(first.attempt, 1);
    let guard = first.lease_guard().unwrap();

    store
        .finish_run(
            ACCOUNT,
            &first.id,
            &guard,
            RunTerminalState::Failed,
            Some("runtime_unavailable"),
            due + 1,
        )
        .unwrap();

    assert!(
        store
            .claim_due(ACCOUNT, due + 30_000, "core-b", 60_000, 1)
            .unwrap()
            .is_empty()
    );
    let second = store
        .claim_due(ACCOUNT, due + 30_001, "core-b", 60_000, 1)
        .unwrap()
        .remove(0);
    assert_eq!(second.attempt, 2);
    assert_ne!(second.id, first.id);
    assert_ne!(second.execution_intent_id, first.execution_intent_id);
    assert_eq!(second.execution_draft, first.execution_draft);
    let second_guard = second.lease_guard().unwrap();
    store
        .finish_run(
            ACCOUNT,
            &second.id,
            &second_guard,
            RunTerminalState::Failed,
            Some("runtime_unavailable"),
            due + 30_002,
        )
        .unwrap();

    assert_eq!(
        store.list_runs(ACCOUNT, &definition.id, 10).unwrap().len(),
        2
    );
    assert!(
        store
            .claim_due(ACCOUNT, due + 90_000, "core-c", 60_000, 1)
            .unwrap()
            .is_empty()
    );
}

// Core retry safety: isolated SQLite fixtures prove persisted execution evidence
// and transient-error admission, not native Runtime receipt semantics.
#[test]
fn retries_require_both_confirmed_non_execution_and_a_transient_error() {
    for (phase, code, retries) in [
        (ExecutionPhase::Ready, "account_required", false),
        (ExecutionPhase::Ready, "unrecognized_failure", false),
        (ExecutionPhase::ThreadCreated, "quota_unavailable", true),
        (ExecutionPhase::ThreadCreated, "points_exhausted", false),
        (ExecutionPhase::Running, "runtime_unavailable", false),
        (ExecutionPhase::Running, "turn_failed", false),
        (
            ExecutionPhase::ThreadStartRequested,
            "runtime_unavailable",
            false,
        ),
        (
            ExecutionPhase::TurnStartRequested,
            "quota_unavailable",
            false,
        ),
    ] {
        let dir = tempdir().unwrap();
        let mut store = AutomationStore::open(dir.path().join("automations.sqlite3")).unwrap();
        let now = at("2026-07-10T00:00:01Z").timestamp_millis();
        let mut value = draft("2026-07-10T00:00:01Z");
        value.failure_policy = FailurePolicy::Retry {
            max_attempts: 2,
            backoff_seconds: 1,
        };
        let definition = store.test_create(ACCOUNT, value, 0).unwrap();
        let run = store
            .claim_due(ACCOUNT, now, "worker", 60_000, 1)
            .unwrap()
            .remove(0);
        let guard = run.lease_guard().unwrap();
        if phase != ExecutionPhase::Ready {
            store
                .begin_thread_start(ACCOUNT, &run.id, &guard, now + 1)
                .unwrap();
        }
        if matches!(
            phase,
            ExecutionPhase::ThreadCreated
                | ExecutionPhase::TurnStartRequested
                | ExecutionPhase::Running
        ) {
            store
                .record_thread_identity(ACCOUNT, &run.id, &guard, "original-thread", now + 2)
                .unwrap();
        }
        if matches!(
            phase,
            ExecutionPhase::TurnStartRequested | ExecutionPhase::Running
        ) {
            store
                .begin_turn_start(ACCOUNT, &run.id, &guard, now + 3)
                .unwrap();
        }
        if phase == ExecutionPhase::Running {
            store
                .record_turn_identity(ACCOUNT, &run.id, &guard, "original-turn", now + 4)
                .unwrap();
        }
        let finished = store.finish_run(
            ACCOUNT,
            &run.id,
            &guard,
            RunTerminalState::Failed,
            Some(code),
            now + 5,
        );
        let pending = matches!(
            phase,
            ExecutionPhase::ThreadStartRequested | ExecutionPhase::TurnStartRequested
        );
        assert_eq!(finished.is_err(), pending, "{phase:?}/{code}");
        let saved = store.get_run(ACCOUNT, &run.id).unwrap();
        assert_eq!(saved.execution_phase, phase);
        assert_eq!(saved.execution_intent_id, run.execution_intent_id);
        if phase == ExecutionPhase::Running {
            assert_eq!(saved.thread_id.as_deref(), Some("original-thread"));
            assert_eq!(saved.turn_id.as_deref(), Some("original-turn"));
        }
        assert_eq!(
            store.list_runs(ACCOUNT, &definition.id, 10).unwrap().len(),
            if retries { 2 } else { 1 },
            "{phase:?}/{code}"
        );
    }
}

fn non_overlapping_cron_draft() -> AutomationDraft {
    let mut value = draft("2026-07-11T00:00:00Z");
    value.schedule = AutomationSchedule::Cron {
        expression: "* * * * *".into(),
        timezone: "UTC".into(),
    };
    value
}

#[test]
fn concurrent_first_open_serializes_schema_version_check_with_migration() {
    for iteration in 0..16 {
        let dir = tempdir().unwrap();
        let path = Arc::new(dir.path().join(format!("concurrent-{iteration}.sqlite3")));
        let barrier = Arc::new(Barrier::new(8));
        let handles = (0..8)
            .map(|_| {
                let path = Arc::clone(&path);
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    AutomationStore::open(path.as_path()).map(|store| store.schema_version())
                })
            })
            .collect::<Vec<_>>();

        for handle in handles {
            let opened = handle.join().unwrap();
            assert!(opened.is_ok(), "CONCURRENT_MIGRATION_FAILED: {opened:?}");
            assert_eq!(opened.unwrap().unwrap(), 9);
        }
    }
}

#[test]
fn stale_worker_cannot_mutate_a_run_after_a_new_worker_claims_it() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    store
        .test_create(ACCOUNT, draft("2026-07-10T00:00:01Z"), 0)
        .unwrap();
    let due = at("2026-07-10T00:00:01Z").timestamp_millis();
    let first = store
        .claim_due(ACCOUNT, due, "core-a", 10, 1)
        .unwrap()
        .remove(0);
    let first_guard = first.lease_guard().unwrap();
    store.recover_expired(ACCOUNT, due + 11).unwrap();
    let second = store
        .claim_due(ACCOUNT, due + 11, "core-b", 10, 1)
        .unwrap()
        .remove(0);
    assert_eq!(first.id, second.id);
    assert_eq!(second.attempt, first.attempt + 1);
    assert_ne!(second.lease_fence, first.lease_fence);
    let second_guard = second.lease_guard().unwrap();

    let delayed = store.begin_thread_start(ACCOUNT, &first.id, &first_guard, due + 12);
    assert!(
        matches!(delayed, Err(StoreError::LeaseLost)),
        "STALE_WRITE_ACCEPTED: {delayed:?}"
    );
    store
        .begin_thread_start(ACCOUNT, &second.id, &second_guard, due + 12)
        .unwrap();
    let delayed = store.record_thread_identity(
        ACCOUNT,
        &first.id,
        &first_guard,
        "thread-from-stale-worker",
        due + 13,
    );
    assert!(
        matches!(delayed, Err(StoreError::LeaseLost)),
        "STALE_WRITE_ACCEPTED: {delayed:?}"
    );
    store
        .record_thread_identity(
            ACCOUNT,
            &second.id,
            &second_guard,
            "thread-native",
            due + 13,
        )
        .unwrap();
    store
        .begin_turn_start(ACCOUNT, &second.id, &second_guard, due + 14)
        .unwrap();
    let delayed = store.record_turn_identity(
        ACCOUNT,
        &first.id,
        &first_guard,
        "turn-from-stale-worker",
        due + 15,
    );
    assert!(
        matches!(delayed, Err(StoreError::LeaseLost)),
        "STALE_WRITE_ACCEPTED: {delayed:?}"
    );
    store
        .record_turn_identity(ACCOUNT, &second.id, &second_guard, "turn-native", due + 15)
        .unwrap();
    let delayed = store.renew_lease(ACCOUNT, &first.id, &first_guard, due + 16, 10);
    assert!(
        matches!(delayed, Err(StoreError::LeaseLost)),
        "STALE_WRITE_ACCEPTED: {delayed:?}"
    );
    let delayed = store.finish_run(
        ACCOUNT,
        &first.id,
        &first_guard,
        RunTerminalState::Completed,
        None,
        due + 16,
    );
    assert!(
        matches!(delayed, Err(StoreError::LeaseLost)),
        "STALE_WRITE_ACCEPTED: {delayed:?}"
    );
    store
        .finish_run(
            ACCOUNT,
            &second.id,
            &second_guard,
            RunTerminalState::Completed,
            None,
            due + 16,
        )
        .unwrap();
}

#[test]
fn runs_persist_stable_execution_intent_and_reconcile_ambiguous_side_effects() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let definition = store
        .test_create(ACCOUNT, draft("2026-07-10T00:00:01Z"), 0)
        .unwrap();
    let due = at("2026-07-10T00:00:01Z").timestamp_millis();
    let run = store
        .claim_due(ACCOUNT, due, "core-a", 10, 1)
        .unwrap()
        .remove(0);
    let first_guard = run.lease_guard().unwrap();
    let json = serde_json::to_value(&run).unwrap();
    assert!(
        json.get("executionIntentId").is_some(),
        "MISSING_EXECUTION_INTENT: {json}"
    );
    let intent = run.execution_intent_id.clone();
    store
        .begin_thread_start(ACCOUNT, &run.id, &first_guard, due + 1)
        .unwrap();
    store.recover_expired(ACCOUNT, due + 11).unwrap();
    let history = store.list_runs(ACCOUNT, &definition.id, 10).unwrap();
    assert_eq!(history[0].state, RunState::ReconcileRequired);
    assert_eq!(
        history[0].execution_phase,
        ExecutionPhase::ThreadStartRequested
    );

    let second = store
        .claim_due(ACCOUNT, due + 11, "core-b", 10, 1)
        .unwrap()
        .remove(0);
    let second_guard = second.lease_guard().unwrap();
    assert_eq!(second.execution_intent_id, intent);
    assert!(
        store
            .begin_thread_start(ACCOUNT, &second.id, &second_guard, due + 12)
            .is_err()
    );
    store
        .confirm_no_native_side_effect(ACCOUNT, &second.id, &second_guard, due + 12)
        .unwrap();
    store
        .begin_thread_start(ACCOUNT, &second.id, &second_guard, due + 13)
        .unwrap();
    store
        .record_thread_identity(
            ACCOUNT,
            &second.id,
            &second_guard,
            "thread-native",
            due + 14,
        )
        .unwrap();
    store
        .begin_turn_start(ACCOUNT, &second.id, &second_guard, due + 15)
        .unwrap();
    store.recover_expired(ACCOUNT, due + 22).unwrap();
    let history = store.list_runs(ACCOUNT, &definition.id, 10).unwrap();
    assert_eq!(history[0].state, RunState::ReconcileRequired);
    assert_eq!(
        history[0].execution_phase,
        ExecutionPhase::TurnStartRequested
    );
    assert_eq!(history[0].thread_id.as_deref(), Some("thread-native"));

    let third = store
        .claim_due(ACCOUNT, due + 22, "core-c", 10, 1)
        .unwrap()
        .remove(0);
    let third_guard = third.lease_guard().unwrap();
    assert_eq!(third.execution_intent_id, intent);
    assert!(
        store
            .begin_turn_start(ACCOUNT, &third.id, &third_guard, due + 23)
            .is_err()
    );
    store
        .confirm_no_native_side_effect(ACCOUNT, &third.id, &third_guard, due + 23)
        .unwrap();
    store
        .begin_turn_start(ACCOUNT, &third.id, &third_guard, due + 24)
        .unwrap();
    let running = store
        .record_turn_identity(ACCOUNT, &third.id, &third_guard, "turn-native", due + 25)
        .unwrap();
    assert_eq!(running.state, RunState::Running);
    assert_eq!(running.execution_intent_id, intent);
}

#[test]
fn runs_bind_an_immutable_definition_snapshot_when_they_are_created() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let original = draft("2026-07-10T00:00:01Z");
    let definition = store.test_create(ACCOUNT, original.clone(), 0).unwrap();
    let due = at("2026-07-10T00:00:01Z").timestamp_millis();

    let run = store
        .claim_due(ACCOUNT, due, "core-a", 10, 1)
        .unwrap()
        .remove(0);
    assert_eq!(run.definition_revision, definition.revision);
    assert_eq!(run.execution_draft, original);

    let mut edited = draft("2026-07-10T00:00:02Z");
    edited.prompt = "A newly edited prompt".into();
    store
        .test_update(
            ACCOUNT,
            &definition.id,
            definition.revision,
            edited,
            due + 1,
        )
        .unwrap();

    let persisted = store.get_run(ACCOUNT, &run.id).unwrap();
    assert_eq!(persisted.definition_revision, definition.revision);
    assert_eq!(persisted.execution_draft.prompt, "Prepare the daily brief.");
}

#[test]
fn queued_claims_respect_the_definition_concurrency_limit() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let start = at("2026-07-10T00:00:00Z").timestamp_millis();
    let definition = store.test_create(ACCOUNT, queued_draft(), start).unwrap();
    let minute_one = at("2026-07-10T00:01:00Z").timestamp_millis();
    let minute_two = at("2026-07-10T00:02:00Z").timestamp_millis();
    assert_eq!(
        store
            .claim_due(ACCOUNT, minute_one, "core-a", 1, 4)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        store
            .claim_due(ACCOUNT, minute_two, "core-a", 1, 4)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(store.recover_expired(ACCOUNT, minute_two + 2).unwrap(), 2);

    let mut limited = draft("2026-07-11T00:00:00Z");
    limited.overlap_policy = OverlapPolicy::Queue;
    limited.max_concurrency = 1;
    store
        .test_update(
            ACCOUNT,
            &definition.id,
            definition.revision,
            limited,
            minute_two + 2,
        )
        .unwrap();
    let claimed = store
        .claim_due(ACCOUNT, minute_two + 2, "core-b", 10, 4)
        .unwrap();
    assert_eq!(claimed.len(), 1, "CAP_BYPASS_ACCEPTED: {claimed:?}");
}

#[test]
fn redundant_concurrency_column_cannot_override_the_validated_definition_policy() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let start = at("2026-07-10T00:00:00Z").timestamp_millis();
    let definition = store
        .test_create(ACCOUNT, non_overlapping_cron_draft(), start)
        .unwrap();
    let minute_one = at("2026-07-10T00:01:00Z").timestamp_millis();
    let minute_two = at("2026-07-10T00:02:00Z").timestamp_millis();
    let run = store
        .claim_due(ACCOUNT, minute_one, "core-a", 180_000, 4)
        .unwrap()
        .remove(0);
    let guard = run.lease_guard().unwrap();
    store
        .begin_thread_start(ACCOUNT, &run.id, &guard, minute_one + 1)
        .unwrap();
    store
        .record_thread_identity(ACCOUNT, &run.id, &guard, "thread-native", minute_one + 2)
        .unwrap();
    store
        .begin_turn_start(ACCOUNT, &run.id, &guard, minute_one + 3)
        .unwrap();
    store
        .record_turn_identity(ACCOUNT, &run.id, &guard, "turn-native", minute_one + 4)
        .unwrap();
    drop(store);

    let connection = Connection::open(&path).unwrap();
    connection
        .execute(
            "UPDATE automation_definitions SET max_concurrency = 8 WHERE id = ?1",
            [definition.id.as_str()],
        )
        .unwrap();
    drop(connection);

    let mut store = AutomationStore::open(&path).unwrap();
    let result = store.claim_due(ACCOUNT, minute_two, "core-b", 30_000, 4);
    assert!(result.is_err(), "CORRUPT_MAX_ACCEPTED: {result:?}");
    drop(store);
    let connection = Connection::open(&path).unwrap();
    let run_count: i64 = connection
        .query_row("SELECT COUNT(*) FROM automation_runs", [], |row| row.get(0))
        .unwrap();
    assert_eq!(run_count, 1, "CORRUPT_MAX_MUTATED_STORE");
}

#[test]
fn claim_rejects_invalid_or_overflowing_lease_timestamps_without_mutation() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let definition = store
        .test_create(ACCOUNT, draft("2026-07-10T00:00:01Z"), 0)
        .unwrap();

    let error = store
        .claim_due(ACCOUNT, i64::MAX, "core-a", 1, 1)
        .unwrap_err();
    assert!(
        matches!(error, StoreError::InvalidTimestamp),
        "SATURATED_LEASE_ACCEPTED: {error:?}"
    );
    assert!(
        store
            .list_runs(ACCOUNT, &definition.id, 10)
            .unwrap()
            .is_empty()
    );
}

fn corrupt_claimed_run(column: &str, value: &str) -> bool {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let definition = store
        .test_create(ACCOUNT, draft("2026-07-10T00:00:01Z"), 0)
        .unwrap();
    let due = at("2026-07-10T00:00:01Z").timestamp_millis();
    let run = store
        .claim_due(ACCOUNT, due, "core-a", 100, 1)
        .unwrap()
        .remove(0);
    drop(store);

    let connection = Connection::open(&path).unwrap();
    connection
        .pragma_update(None, "foreign_keys", "OFF")
        .unwrap();
    connection
        .execute_batch("DROP TRIGGER automation_run_owner_update;")
        .unwrap();
    connection
        .execute(
            &format!("UPDATE automation_runs SET {column} = ?1 WHERE id = ?2"),
            (value, run.id.as_str()),
        )
        .unwrap();
    drop(connection);
    let store = AutomationStore::open(&path).unwrap();
    store.list_runs(ACCOUNT, &definition.id, 10).is_err()
}

fn corrupt_claimed_run_and_get(column: &str, value: &str) -> bool {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    store
        .test_create(ACCOUNT, draft("2026-07-10T00:00:01Z"), 0)
        .unwrap();
    let due = at("2026-07-10T00:00:01Z").timestamp_millis();
    let run = store
        .claim_due(ACCOUNT, due, "core-a", 100, 1)
        .unwrap()
        .remove(0);
    drop(store);
    let connection = Connection::open(&path).unwrap();
    connection
        .pragma_update(None, "foreign_keys", "OFF")
        .unwrap();
    connection
        .execute_batch("DROP TRIGGER automation_run_owner_update;")
        .unwrap();
    connection
        .execute(
            &format!("UPDATE automation_runs SET {column} = ?1 WHERE id = ?2"),
            (value, run.id.as_str()),
        )
        .unwrap();
    drop(connection);
    let store = AutomationStore::open(&path).unwrap();
    store.get_run(ACCOUNT, &run.id).is_err()
}

#[test]
fn persisted_definition_ids_are_revalidated_on_read() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let definition = store
        .test_create(ACCOUNT, draft("2026-07-10T00:00:01Z"), 0)
        .unwrap();
    drop(store);
    let connection = Connection::open(&path).unwrap();
    connection
        .pragma_update(None, "foreign_keys", "OFF")
        .unwrap();
    connection
        .execute(
            "UPDATE automation_definitions SET id = 'automation_bad' WHERE id = ?1",
            [definition.id.as_str()],
        )
        .unwrap();
    drop(connection);
    let store = AutomationStore::open(&path).unwrap();
    assert!(
        store.list(ACCOUNT).is_err(),
        "CORRUPT_DEFINITION_ID_ACCEPTED"
    );
}

#[test]
fn persisted_run_ids_are_revalidated_on_read() {
    assert!(
        corrupt_claimed_run("id", "run_bad"),
        "CORRUPT_RUN_ID_ACCEPTED"
    );
}

#[test]
fn persisted_run_foreign_and_execution_ids_are_revalidated_on_read() {
    assert!(
        corrupt_claimed_run_and_get("automation_id", "automation_bad"),
        "CORRUPT_RUN_AUTOMATION_ID_ACCEPTED"
    );
    assert!(
        corrupt_claimed_run_and_get("execution_intent_id", "intent_bad"),
        "CORRUPT_EXECUTION_INTENT_ID_ACCEPTED"
    );
}

#[test]
fn persisted_lease_owners_are_revalidated_on_read() {
    assert!(
        corrupt_claimed_run("lease_owner", "bad owner"),
        "CORRUPT_LEASE_OWNER_ACCEPTED"
    );
}

#[test]
fn persisted_lease_fences_are_revalidated_on_read() {
    assert!(
        corrupt_claimed_run("lease_fence", "lease_bad"),
        "CORRUPT_LEASE_FENCE_ACCEPTED"
    );
}

#[test]
fn persisted_native_ids_are_revalidated_on_read() {
    assert!(
        corrupt_claimed_run("thread_id", "bad native id"),
        "CORRUPT_NATIVE_ID_ACCEPTED"
    );
    assert!(
        corrupt_claimed_run("turn_id", "bad native id"),
        "CORRUPT_NATIVE_ID_ACCEPTED"
    );
}

#[test]
fn persisted_error_codes_are_revalidated_on_read() {
    assert!(
        corrupt_claimed_run("error_code", "Raw Error: token=secret"),
        "CORRUPT_ERROR_CODE_ACCEPTED"
    );
}

#[test]
fn previous_schema_eight_preserves_definition_and_owner_when_upgraded() {
    // Synthetic schema-8 shape: remove only schema 9's added column from a populated current
    // fixture. This proves the 8 -> 9 reader/migration behavior, not an old released binary.
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let expected = store
        .test_create(ACCOUNT, draft("2026-07-11T00:00:00Z"), 100)
        .unwrap();
    drop(store);
    let connection = Connection::open(&path).unwrap();
    connection
        .execute_batch(
            "ALTER TABLE automation_runs DROP COLUMN quarantined; PRAGMA user_version=8;",
        )
        .unwrap();
    drop(connection);
    let store = AutomationStore::open(&path).unwrap();
    assert_eq!(store.schema_version().unwrap(), 9);
    assert_eq!(
        store.get_including_deleted(ACCOUNT, &expected.id).unwrap(),
        expected
    );
    assert!(dir.path().join(".schema-backups").is_dir());
}

#[test]
fn store_migrates_and_revision_checks_all_definition_mutations() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    assert_eq!(store.schema_version().unwrap(), 9);

    let created = store
        .test_create(ACCOUNT, draft("2026-07-11T00:00:00Z"), 100)
        .unwrap();
    assert_eq!(created.revision, 1);
    assert!(!created.paused);

    let stale = store.test_pause(ACCOUNT, &created.id, 99, 200).unwrap_err();
    assert!(matches!(stale, StoreError::RevisionConflict { current: 1 }));
    let paused = store.test_pause(ACCOUNT, &created.id, 1, 200).unwrap();
    assert!(paused.paused);
    assert_eq!(paused.revision, 2);
    let resumed = store.test_resume(ACCOUNT, &created.id, 2, 300).unwrap();
    assert!(!resumed.paused);
    let deleted = store.test_delete(ACCOUNT, &created.id, 3, 400).unwrap();
    assert!(deleted.deleted_at_ms.is_some());
    assert!(store.list(ACCOUNT).unwrap().is_empty());
    assert_eq!(
        store
            .get_including_deleted(ACCOUNT, &created.id)
            .unwrap()
            .revision,
        4
    );
}

#[test]
fn definition_mutations_commit_and_replay_receipts_with_the_definition() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let original = draft("2026-07-11T00:00:00Z");

    let created = store
        .create(
            ACCOUNT,
            "create-request",
            7,
            DefinitionMutationIntent::ExecuteOrReplay,
            original.clone(),
            100,
        )
        .unwrap();
    assert!(matches!(created, DefinitionMutationOutcome::Committed(_)));
    let created = created.into_definition();
    let replayed = store
        .create(
            ACCOUNT,
            "create-request",
            99,
            DefinitionMutationIntent::RequireCommittedReplay,
            original.clone(),
            200,
        )
        .unwrap();
    assert!(matches!(replayed, DefinitionMutationOutcome::Replayed(_)));
    assert_eq!(replayed.into_definition(), created);
    store
        .acknowledge_mutation_delivery_by_request(ACCOUNT, "create-request", 200)
        .unwrap();

    let mut edited = original;
    edited.prompt = "Updated prompt".into();
    let updated = store
        .update(
            ACCOUNT,
            "update-request",
            7,
            DefinitionMutationIntent::ExecuteOrReplay,
            &created.id,
            created.revision,
            edited.clone(),
            300,
        )
        .unwrap();
    assert!(matches!(updated, DefinitionMutationOutcome::Committed(_)));
    let updated = updated.into_definition();
    assert!(matches!(
        store
            .update(
                ACCOUNT,
                "update-request",
                100,
                DefinitionMutationIntent::RequireCommittedReplay,
                &created.id,
                created.revision,
                edited,
                400,
            )
            .unwrap(),
        DefinitionMutationOutcome::Replayed(_)
    ));
    store
        .acknowledge_mutation_delivery_by_request(ACCOUNT, "update-request", 400)
        .unwrap();

    let paused = store
        .pause(
            ACCOUNT,
            "pause-request",
            7,
            DefinitionMutationIntent::ExecuteOrReplay,
            &created.id,
            updated.revision,
            500,
        )
        .unwrap()
        .into_definition();
    assert!(matches!(
        store
            .pause(
                ACCOUNT,
                "pause-request",
                101,
                DefinitionMutationIntent::RequireCommittedReplay,
                &created.id,
                updated.revision,
                600,
            )
            .unwrap(),
        DefinitionMutationOutcome::Replayed(_)
    ));
    store
        .acknowledge_mutation_delivery_by_request(ACCOUNT, "pause-request", 600)
        .unwrap();
    let resumed = store
        .resume(
            ACCOUNT,
            "resume-request",
            7,
            DefinitionMutationIntent::ExecuteOrReplay,
            &created.id,
            paused.revision,
            700,
        )
        .unwrap()
        .into_definition();
    assert!(matches!(
        store
            .resume(
                ACCOUNT,
                "resume-request",
                102,
                DefinitionMutationIntent::RequireCommittedReplay,
                &created.id,
                paused.revision,
                800,
            )
            .unwrap(),
        DefinitionMutationOutcome::Replayed(_)
    ));
    store
        .acknowledge_mutation_delivery_by_request(ACCOUNT, "resume-request", 800)
        .unwrap();
    let deleted = store
        .delete(
            ACCOUNT,
            "delete-request",
            7,
            DefinitionMutationIntent::ExecuteOrReplay,
            &created.id,
            resumed.revision,
            900,
        )
        .unwrap()
        .into_definition();
    drop(store);

    let mut reopened = AutomationStore::open(&path).unwrap();
    let replayed = reopened
        .delete(
            ACCOUNT,
            "delete-request",
            103,
            DefinitionMutationIntent::RequireCommittedReplay,
            &created.id,
            resumed.revision,
            1_000,
        )
        .unwrap();
    assert!(matches!(replayed, DefinitionMutationOutcome::Replayed(_)));
    assert_eq!(replayed.into_definition(), deleted);
    assert!(matches!(
        reopened.create(
            ACCOUNT,
            "missing-request",
            7,
            DefinitionMutationIntent::RequireCommittedReplay,
            queued_draft(),
            1_100,
        ),
        Err(StoreError::MutationReceiptMissing)
    ));
    assert!(matches!(
        reopened.create(
            ACCOUNT,
            "create-request",
            7,
            DefinitionMutationIntent::ExecuteOrReplay,
            queued_draft(),
            1_200,
        ),
        Err(StoreError::MutationReceiptConflict)
    ));
    assert!(matches!(
        reopened.create(
            ACCOUNT,
            "create-request",
            7,
            DefinitionMutationIntent::ExecuteOrReplay,
            draft("2026-07-11T00:00:00Z"),
            1_300,
        ),
        Err(StoreError::MutationReceiptSuperseded {
            committed_revision: 1,
            current_revision: 5
        })
    ));

    reopened
        .acknowledge_mutation_delivery_by_request(ACCOUNT, "delete-request", 1_300)
        .unwrap();

    let foreign = reopened
        .create(
            ACCOUNT_B,
            "create-request",
            9,
            DefinitionMutationIntent::ExecuteOrReplay,
            draft("2026-07-11T00:00:00Z"),
            1_400,
        )
        .unwrap()
        .into_definition();
    assert_eq!(foreign.account_id, ACCOUNT_B);
}

#[test]
fn definition_receipts_are_append_only_secret_free_and_rollback_with_business_state() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let definition = store
        .create(
            ACCOUNT,
            "private-request-id",
            4,
            DefinitionMutationIntent::ExecuteOrReplay,
            draft("2026-07-11T00:00:00Z"),
            100,
        )
        .unwrap()
        .into_definition();
    store
        .acknowledge_mutation_delivery_by_request(ACCOUNT, "private-request-id", 100)
        .unwrap();

    let connection = Connection::open(&path).unwrap();
    let receipt: (i64, i64, String) = connection
        .query_row(
            "SELECT length(owner_scope_hash), length(request_id_hash), operation
               FROM automation_mutation_receipts",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(receipt, (32, 32, "create".into()));
    let columns = connection
        .prepare("PRAGMA table_info(automation_mutation_receipts)")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert!(
        !columns
            .iter()
            .any(|name| matches!(name.as_str(), "account_id" | "draft_json" | "body"))
    );
    assert!(
        connection
            .execute("DELETE FROM automation_mutation_receipts", [])
            .is_err()
    );
    assert!(
        connection
            .execute(
                "UPDATE automation_mutation_receipts SET origin_epoch = 5",
                []
            )
            .is_err()
    );
    connection
        .execute_batch(
            "CREATE TRIGGER reject_update_receipt
             BEFORE INSERT ON automation_mutation_receipts
             WHEN NEW.operation = 'update'
             BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END;",
        )
        .unwrap();
    drop(connection);

    let mut edited = queued_draft();
    edited.prompt = "must roll back".into();
    assert!(
        store
            .update(
                ACCOUNT,
                "rollback-request",
                4,
                DefinitionMutationIntent::ExecuteOrReplay,
                &definition.id,
                definition.revision,
                edited,
                200,
            )
            .is_err()
    );
    assert_eq!(store.get(ACCOUNT, &definition.id).unwrap(), definition);

    let connection = Connection::open(&path).unwrap();
    connection
        .execute_batch(
            "DROP TRIGGER reject_update_receipt;
             CREATE TRIGGER reject_update_delivery
             BEFORE INSERT ON automation_mutation_deliveries
             WHEN NEW.operation = 'update'
             BEGIN SELECT RAISE(ABORT, 'injected delivery failure'); END;",
        )
        .unwrap();
    drop(connection);
    let mut edited = queued_draft();
    edited.prompt = "delivery must roll back".into();
    assert!(
        store
            .update(
                ACCOUNT,
                "delivery-rollback-request",
                4,
                DefinitionMutationIntent::ExecuteOrReplay,
                &definition.id,
                definition.revision,
                edited,
                300,
            )
            .is_err()
    );
    assert_eq!(store.get(ACCOUNT, &definition.id).unwrap(), definition);
    let connection = Connection::open(&path).unwrap();
    let update_receipts: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM automation_mutation_receipts WHERE operation = 'update'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(update_receipts, 0);
}

#[test]
fn pending_mutation_deliveries_replay_isolate_and_acknowledge_by_owner() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let original = draft("2026-07-11T00:00:00Z");

    let a = store
        .create(
            ACCOUNT,
            "request-r1",
            1,
            DefinitionMutationIntent::ExecuteOrReplay,
            original.clone(),
            100,
        )
        .unwrap()
        .into_definition();
    let a_pending = store.list_pending_mutation_deliveries(ACCOUNT).unwrap();
    assert_eq!(a_pending.len(), 1);
    assert_eq!(a_pending[0].automation_id, a.id);
    assert_eq!(a_pending[0].operation, "create");
    assert!(
        store
            .list_pending_mutation_deliveries(ACCOUNT_B)
            .unwrap()
            .is_empty()
    );

    let replay = store
        .create(
            ACCOUNT,
            "request-r1",
            99,
            DefinitionMutationIntent::RequireCommittedReplay,
            original.clone(),
            101,
        )
        .unwrap();
    assert!(matches!(replay, DefinitionMutationOutcome::Replayed(_)));
    assert_eq!(replay.into_definition(), a);
    assert!(matches!(
        store.create(
            ACCOUNT,
            "request-r2",
            1,
            DefinitionMutationIntent::ExecuteOrReplay,
            original.clone(),
            102,
        ),
        Err(StoreError::MutationDeliveryPending)
    ));

    let b = store
        .create(
            ACCOUNT_B,
            "request-r1",
            1,
            DefinitionMutationIntent::ExecuteOrReplay,
            original.clone(),
            103,
        )
        .unwrap()
        .into_definition();
    assert_eq!(b.account_id, ACCOUNT_B);
    let b_recovery = store
        .list_pending_mutation_deliveries(ACCOUNT_B)
        .unwrap()
        .remove(0)
        .recovery_id;
    assert!(matches!(
        store.acknowledge_mutation_delivery_by_recovery_id(ACCOUNT, &b_recovery, 104),
        Err(StoreError::NotFound)
    ));
    store
        .acknowledge_mutation_delivery_by_recovery_id(ACCOUNT_B, &b_recovery, 104)
        .unwrap();
    store
        .acknowledge_mutation_delivery_by_recovery_id(ACCOUNT_B, &b_recovery, 105)
        .unwrap();

    store
        .acknowledge_mutation_delivery_by_request(ACCOUNT, "request-r1", 106)
        .unwrap();
    store
        .acknowledge_mutation_delivery_by_request(ACCOUNT, "request-r1", 107)
        .unwrap();
    assert!(matches!(
        store.acknowledge_mutation_delivery_by_request(ACCOUNT, "unknown", 107),
        Err(StoreError::NotFound)
    ));
    let second = store
        .create(
            ACCOUNT,
            "request-r2",
            1,
            DefinitionMutationIntent::ExecuteOrReplay,
            original,
            108,
        )
        .unwrap()
        .into_definition();
    assert_ne!(second.id, a.id);
    store
        .acknowledge_mutation_delivery_by_request(ACCOUNT, "request-r2", 109)
        .unwrap();

    let deleted = store
        .delete(
            ACCOUNT,
            "request-r3",
            1,
            DefinitionMutationIntent::ExecuteOrReplay,
            &second.id,
            second.revision,
            110,
        )
        .unwrap()
        .into_definition();
    assert!(deleted.deleted_at_ms.is_some());
    let delete_recovery = store
        .list_pending_mutation_deliveries(ACCOUNT)
        .unwrap()
        .remove(0);
    assert_eq!(delete_recovery.automation_id, second.id);
    assert_eq!(delete_recovery.operation, "delete");
    assert_eq!(
        store
            .get_including_deleted(ACCOUNT, &delete_recovery.automation_id)
            .unwrap(),
        deleted
    );
    store
        .acknowledge_mutation_delivery_by_recovery_id(ACCOUNT, &delete_recovery.recovery_id, 111)
        .unwrap();
    assert!(
        store
            .list_pending_mutation_deliveries(ACCOUNT)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn mutation_delivery_acknowledgement_survives_clock_rollback() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    store
        .create(
            ACCOUNT,
            "clock-rollback-request",
            1,
            DefinitionMutationIntent::ExecuteOrReplay,
            draft("2026-07-11T00:00:00Z"),
            100,
        )
        .unwrap();

    store
        .acknowledge_mutation_delivery_by_request(ACCOUNT, "clock-rollback-request", 50)
        .unwrap();
    store
        .create(
            ACCOUNT,
            "clock-rollback-recovery-request",
            1,
            DefinitionMutationIntent::ExecuteOrReplay,
            queued_draft(),
            200,
        )
        .unwrap();
    let recovery_id = store
        .list_pending_mutation_deliveries(ACCOUNT)
        .unwrap()
        .remove(0)
        .recovery_id;
    store
        .acknowledge_mutation_delivery_by_recovery_id(ACCOUNT, &recovery_id, 150)
        .unwrap();
    assert!(
        store
            .list_pending_mutation_deliveries(ACCOUNT)
            .unwrap()
            .is_empty()
    );
    drop(store);

    let connection = Connection::open(&path).unwrap();
    let mut statement = connection
        .prepare(
            "SELECT acknowledged_at_ms FROM automation_mutation_deliveries
              ORDER BY created_at_ms",
        )
        .unwrap();
    let acknowledged_at_ms = statement
        .query_map([], |row| row.get::<_, i64>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(acknowledged_at_ms, vec![100, 200]);
}

#[test]
fn schema_seven_migration_backfills_acknowledged_deliveries_and_new_rows_are_private() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let legacy_draft = draft("2026-07-11T00:00:00Z");
    let legacy = store
        .create(
            ACCOUNT,
            "legacy-private-request",
            1,
            DefinitionMutationIntent::ExecuteOrReplay,
            legacy_draft.clone(),
            100,
        )
        .unwrap()
        .into_definition();
    store
        .acknowledge_mutation_delivery_by_request(ACCOUNT, "legacy-private-request", 100)
        .unwrap();
    drop(store);

    let connection = Connection::open(&path).unwrap();
    connection
        .execute_batch(
            "DROP TABLE automation_mutation_deliveries;
             PRAGMA user_version = 7;",
        )
        .unwrap();
    drop(connection);

    let mut store = AutomationStore::open(&path).unwrap();
    assert_eq!(store.schema_version().unwrap(), 9);
    assert!(
        store
            .list_pending_mutation_deliveries(ACCOUNT)
            .unwrap()
            .is_empty()
    );
    let replay = store
        .create(
            ACCOUNT,
            "legacy-private-request",
            99,
            DefinitionMutationIntent::RequireCommittedReplay,
            legacy_draft,
            150,
        )
        .unwrap();
    assert!(matches!(replay, DefinitionMutationOutcome::Replayed(_)));
    assert_eq!(replay.into_definition(), legacy);
    store
        .acknowledge_mutation_delivery_by_request(ACCOUNT, "legacy-private-request", 150)
        .unwrap();
    assert!(
        store
            .list_pending_mutation_deliveries(ACCOUNT)
            .unwrap()
            .is_empty()
    );
    store
        .create(
            ACCOUNT,
            "new-private-request",
            1,
            DefinitionMutationIntent::ExecuteOrReplay,
            queued_draft(),
            200,
        )
        .unwrap();
    let recovery_id = store
        .list_pending_mutation_deliveries(ACCOUNT)
        .unwrap()
        .remove(0)
        .recovery_id;
    drop(store);

    let connection = Connection::open(&path).unwrap();
    let columns = connection
        .prepare("PRAGMA table_info(automation_mutation_deliveries)")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert!(!columns.iter().any(|name| matches!(
        name.as_str(),
        "account_id" | "request_id" | "draft_json" | "prompt" | "workspace"
    )));
    let stored: (String, i64, i64) = connection
        .query_row(
            "SELECT recovery_id, length(owner_scope_hash), length(request_id_hash)
               FROM automation_mutation_deliveries
              WHERE acknowledged_at_ms IS NULL",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(stored, (recovery_id.clone(), 32, 32));
    assert!(!recovery_id.contains("new-private-request"));
    assert!(
        connection
            .execute(
                "UPDATE automation_mutation_deliveries SET operation = 'pause'",
                [],
            )
            .is_err()
    );
    assert!(
        connection
            .execute("DELETE FROM automation_mutation_deliveries", [])
            .is_err()
    );
}

#[test]
fn product_accounts_have_isolated_definitions_runs_and_scheduler_capacity() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let a = store
        .test_create(ACCOUNT, draft("2026-07-10T00:00:01Z"), 0)
        .unwrap();
    let b = store
        .test_create(ACCOUNT_B, draft("2026-07-10T00:00:01Z"), 0)
        .unwrap();
    let due = at("2026-07-10T00:00:01Z").timestamp_millis();

    assert_eq!(store.list(ACCOUNT).unwrap(), vec![a.clone()]);
    assert_eq!(store.list(ACCOUNT_B).unwrap(), vec![b.clone()]);
    assert_eq!(a.account_id, ACCOUNT);
    assert_eq!(b.account_id, ACCOUNT_B);
    assert!(matches!(
        store.get(ACCOUNT_B, &a.id),
        Err(StoreError::NotFound)
    ));
    assert!(matches!(
        store.test_update(ACCOUNT_B, &a.id, a.revision, queued_draft(), 1),
        Err(StoreError::NotFound)
    ));
    assert!(matches!(
        store.enqueue_run(ACCOUNT_B, &a.id, 1),
        Err(StoreError::NotFound)
    ));

    let b_run = store
        .claim_due(ACCOUNT_B, due, "worker-b", 30_000, 1)
        .unwrap()
        .remove(0);
    assert_eq!(b_run.automation_id, b.id);
    assert_eq!(b_run.account_id, ACCOUNT_B);
    assert!(matches!(
        store.get_run(ACCOUNT, &b_run.id),
        Err(StoreError::NotFound)
    ));
    assert!(matches!(
        store.list_runs(ACCOUNT, &b.id, 10),
        Err(StoreError::NotFound)
    ));

    let a_run = store
        .claim_due(ACCOUNT, due, "worker-a", 30_000, 1)
        .unwrap()
        .remove(0);
    assert_eq!(a_run.automation_id, a.id);
    assert_eq!(store.list(ACCOUNT_B).unwrap()[0].id, b.id);
    assert_eq!(store.list(ACCOUNT).unwrap()[0].id, a.id);
    assert!(matches!(
        store.finish_run(
            ACCOUNT_B,
            &a_run.id,
            &a_run.lease_guard().unwrap(),
            RunTerminalState::Completed,
            None,
            due + 1,
        ),
        Err(StoreError::NotFound)
    ));
}

#[test]
fn account_owners_are_validated_and_cannot_be_reassigned_in_storage() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    assert!(matches!(
        store.test_create("", queued_draft(), 0),
        Err(StoreError::InvalidAccount)
    ));
    assert!(matches!(
        store.list(" account-a"),
        Err(StoreError::InvalidAccount)
    ));
    let definition = store.test_create(ACCOUNT, queued_draft(), 0).unwrap();
    let run = store.enqueue_run(ACCOUNT, &definition.id, 1).unwrap();
    drop(store);

    let connection = Connection::open(&path).unwrap();
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .unwrap();
    assert!(
        connection
            .execute(
                "UPDATE automation_definitions SET account_id = ?1 WHERE id = ?2",
                (ACCOUNT_B, definition.id.as_str()),
            )
            .is_err()
    );
    assert!(
        connection
            .execute(
                "UPDATE automation_runs SET account_id = ?1 WHERE id = ?2",
                (ACCOUNT_B, run.id.as_str()),
            )
            .is_err()
    );
}

#[test]
fn active_work_count_is_global_durable_and_not_limited_by_history_pages() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let due = at("2026-07-10T00:00:01Z").timestamp_millis();
    let definition = store
        .test_create(ACCOUNT, draft("2026-07-10T00:00:01Z"), 0)
        .unwrap();
    let claimed = store
        .claim_due(ACCOUNT, due, "worker-a", 60_000, 1)
        .unwrap()
        .remove(0);
    let mut newest_queued = None;
    for offset in 1..=501 {
        newest_queued = Some(
            store
                .enqueue_run(ACCOUNT, &definition.id, due + offset)
                .unwrap(),
        );
    }
    assert!(
        store
            .list_runs(ACCOUNT, &definition.id, 500)
            .unwrap()
            .iter()
            .all(|run| run.id != claimed.id),
        "the active run must sit beyond the public history page"
    );
    store
        .test_delete(ACCOUNT, &definition.id, 1, due + 1_000)
        .unwrap();

    let other = store
        .test_create(ACCOUNT_B, draft("2026-07-10T00:00:01Z"), 0)
        .unwrap();
    let other_claimed = store
        .claim_due(ACCOUNT_B, due, "worker-b", 60_000, 1)
        .unwrap()
        .remove(0);
    assert_eq!(other_claimed.automation_id, other.id);
    assert_eq!(store.active_work_count().unwrap(), 2);
    drop(store);

    let connection = Connection::open(&path).unwrap();
    connection
        .execute(
            "UPDATE automation_runs SET state = 'reconcile_required'
             WHERE id = ?1 AND state = 'queued'",
            [newest_queued.unwrap().id.as_str()],
        )
        .unwrap();
    drop(connection);

    let store = AutomationStore::open(&path).unwrap();
    assert_eq!(store.active_work_count().unwrap(), 3);
}

#[test]
fn schema_five_rows_stay_unowned_until_atomic_same_owner_backfill() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let definition_id = {
        let mut store = AutomationStore::open(&path).unwrap();
        let definition = store.test_create(ACCOUNT, queued_draft(), 0).unwrap();
        store.enqueue_run(ACCOUNT, &definition.id, 100).unwrap();
        definition.id
    };
    downgrade_current_database_to_v5(&path);

    let mut store = AutomationStore::open(&path).unwrap();
    assert_eq!(store.schema_version().unwrap(), 9);
    let b = store
        .test_create(ACCOUNT_B, draft("2026-07-10T00:00:01Z"), 0)
        .unwrap();
    assert!(store.list(ACCOUNT).unwrap().is_empty());
    assert_eq!(store.list(ACCOUNT_B).unwrap(), vec![b.clone()]);
    assert!(
        store
            .claim_due(ACCOUNT, 100, "worker-a", 100, 1)
            .unwrap()
            .is_empty()
    );
    assert!(matches!(
        store.get(ACCOUNT, &definition_id),
        Err(StoreError::NotFound)
    ));

    let changed = store.backfill_legacy_owner(ACCOUNT).unwrap();
    assert_eq!(changed.definitions, 1);
    assert_eq!(changed.runs, 1);
    assert_eq!(
        store.get(ACCOUNT, &definition_id).unwrap().account_id,
        ACCOUNT
    );
    assert_eq!(
        store.list_runs(ACCOUNT, &definition_id, 10).unwrap()[0].account_id,
        ACCOUNT
    );
    assert_eq!(store.list(ACCOUNT_B).unwrap(), vec![b]);
    assert_eq!(
        store.backfill_legacy_owner(ACCOUNT).unwrap(),
        catalyst_automation::LegacyOwnerBackfill {
            definitions: 0,
            runs: 0,
        }
    );
    assert!(matches!(
        store.backfill_legacy_owner(ACCOUNT_B),
        Err(StoreError::OwnerConflict)
    ));
}

#[test]
fn failed_legacy_backfill_rolls_back_definition_and_run_owners_together() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    {
        let mut store = AutomationStore::open(&path).unwrap();
        let definition = store.test_create(ACCOUNT, queued_draft(), 0).unwrap();
        store.enqueue_run(ACCOUNT, &definition.id, 100).unwrap();
    }
    downgrade_current_database_to_v5(&path);
    AutomationStore::open(&path).unwrap();
    let connection = Connection::open(&path).unwrap();
    connection
        .execute_batch(
            "CREATE TRIGGER reject_owner_backfill
               BEFORE UPDATE OF account_id ON automation_runs
               BEGIN SELECT RAISE(ABORT, 'injected backfill failure'); END;",
        )
        .unwrap();
    drop(connection);

    let mut store = AutomationStore::open(&path).unwrap();
    assert!(store.backfill_legacy_owner(ACCOUNT).is_err());
    drop(store);
    let connection = Connection::open(&path).unwrap();
    let owned_definitions: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM automation_definitions WHERE account_id IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let owned_runs: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM automation_runs WHERE account_id IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!((owned_definitions, owned_runs), (0, 0));
    let receipts: i64 = connection
        .query_row("SELECT COUNT(*) FROM automation_legacy_owner", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(receipts, 0);
}

#[test]
fn store_rejects_schema_newer_than_the_binary() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    // The immediately following schema has no established read-only contract.
    Connection::open(&path)
        .unwrap()
        .pragma_update(None, "user_version", 10)
        .unwrap();
    assert!(matches!(
        AutomationStore::open(&path),
        Err(StoreError::SchemaTooNew(10))
    ));
}

#[test]
fn failed_run_snapshot_survives_restart_and_success_rows_stay_empty() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let (definition_id, failed_id, completed_id, occurred_at_ms) = {
        let mut store = AutomationStore::open(&path).unwrap();
        let definition = store.test_create(ACCOUNT, queued_draft(), 0).unwrap();
        store.enqueue_run(ACCOUNT, &definition.id, 100).unwrap();
        let failed = store
            .claim_due(ACCOUNT, 100, "core-a", 1_000, 1)
            .unwrap()
            .remove(0);
        let failed_id = failed.id.clone();
        let occurred_at_ms = 101;
        store
            .finish_run(
                ACCOUNT,
                &failed.id,
                &failed.lease_guard().unwrap(),
                RunTerminalState::Failed,
                Some("turn_failed"),
                occurred_at_ms,
            )
            .unwrap();

        store.enqueue_run(ACCOUNT, &definition.id, 200).unwrap();
        let completed = store
            .claim_due(ACCOUNT, 200, "core-b", 1_000, 1)
            .unwrap()
            .remove(0);
        let completed_id = completed.id.clone();
        store
            .finish_run(
                ACCOUNT,
                &completed.id,
                &completed.lease_guard().unwrap(),
                RunTerminalState::Completed,
                None,
                201,
            )
            .unwrap();
        (definition.id, failed_id, completed_id, occurred_at_ms)
    };

    let store = AutomationStore::open(&path).unwrap();
    let runs = store.list_runs(ACCOUNT, &definition_id, 10).unwrap();
    let failed = runs.iter().find(|run| run.id == failed_id).unwrap();
    assert_eq!(failed.failure.as_ref().unwrap().version, 1);
    assert_eq!(failed.failure.as_ref().unwrap().code, "turn_failed");
    assert_eq!(
        failed.failure.as_ref().unwrap().occurred_at_ms,
        occurred_at_ms
    );
    assert!(
        runs.iter()
            .find(|run| run.id == completed_id)
            .unwrap()
            .failure
            .is_none()
    );
}

#[test]
fn queued_attempt_zero_run_history_is_preserved_across_restart() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let definition_id = {
        let mut store = AutomationStore::open(&path).unwrap();
        let definition = store
            .test_create(ACCOUNT, draft("2026-07-11T00:00:00Z"), 100)
            .unwrap();
        store.enqueue_run(ACCOUNT, &definition.id, 200).unwrap();
        definition.id
    };
    let store = AutomationStore::open(&path).unwrap();

    assert_eq!(store.schema_version().unwrap(), 9);
    let runs = store.list_runs(ACCOUNT, &definition_id, 10).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].attempt, 0);
}

#[test]
fn store_rejects_an_exhausted_one_shot_instead_of_creating_an_inert_definition() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let now = at("2026-07-10T00:00:01Z").timestamp_millis();
    let error = store
        .test_create(ACCOUNT, draft("2026-07-10T00:00:01Z"), now)
        .unwrap_err();
    assert!(matches!(error, StoreError::NoFutureOccurrence));
    assert!(store.list(ACCOUNT).unwrap().is_empty());
}

#[test]
fn store_fails_closed_for_an_exhausted_revision_or_invalid_persisted_draft() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let definition = store
        .test_create(ACCOUNT, draft("2026-07-11T00:00:00Z"), 0)
        .unwrap();
    drop(store);

    let connection = Connection::open(&path).unwrap();
    connection
        .execute(
            "UPDATE automation_definitions SET revision = ?1 WHERE id = ?2",
            (i64::MAX, definition.id.as_str()),
        )
        .unwrap();
    drop(connection);
    let mut store = AutomationStore::open(&path).unwrap();
    let error = store
        .test_pause(ACCOUNT, &definition.id, i64::MAX as u64, 1)
        .unwrap_err();
    assert!(matches!(error, StoreError::RevisionExhausted));
    drop(store);

    let connection = Connection::open(&path).unwrap();
    let draft_json: String = connection
        .query_row(
            "SELECT draft_json FROM automation_definitions WHERE id = ?1",
            [definition.id.as_str()],
            |row| row.get(0),
        )
        .unwrap();
    let mut persisted: serde_json::Value = serde_json::from_str(&draft_json).unwrap();
    persisted["model"]["providerId"] = serde_json::json!("");
    connection
        .execute(
            "UPDATE automation_definitions SET revision = 1, draft_json = ?1 WHERE id = ?2",
            (persisted.to_string(), definition.id.as_str()),
        )
        .unwrap();
    drop(connection);
    let store = AutomationStore::open(&path).unwrap();
    assert!(store.get(ACCOUNT, &definition.id).is_err());
}

#[test]
fn due_claim_is_atomic_across_handles_and_history_survives_delete() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut first = AutomationStore::open(&path).unwrap();
    let mut second = AutomationStore::open(&path).unwrap();
    let definition = first
        .test_create(ACCOUNT, draft("2026-07-10T00:00:01Z"), 0)
        .unwrap();
    let now = at("2026-07-10T00:00:01Z").timestamp_millis();

    let claimed = first.claim_due(ACCOUNT, now, "core-a", 30_000, 4).unwrap();
    assert_eq!(claimed.len(), 1);
    assert!(
        second
            .claim_due(ACCOUNT, now, "core-b", 30_000, 4)
            .unwrap()
            .is_empty()
    );

    let run = &claimed[0];
    let guard = run.lease_guard().unwrap();
    first
        .begin_thread_start(ACCOUNT, &run.id, &guard, now + 1)
        .unwrap();
    first
        .record_thread_identity(ACCOUNT, &run.id, &guard, "thread-native", now + 2)
        .unwrap();
    first
        .begin_turn_start(ACCOUNT, &run.id, &guard, now + 3)
        .unwrap();
    first
        .record_turn_identity(ACCOUNT, &run.id, &guard, "turn-native", now + 4)
        .unwrap();
    first
        .finish_run(
            ACCOUNT,
            &run.id,
            &guard,
            RunTerminalState::Completed,
            None,
            now + 5,
        )
        .unwrap();
    let current = first.get(ACCOUNT, &definition.id).unwrap();
    first
        .test_delete(ACCOUNT, &definition.id, current.revision, now + 6)
        .unwrap();
    let history = first.list_runs(ACCOUNT, &definition.id, 10).unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].thread_id.as_deref(), Some("thread-native"));
}

#[test]
fn a_claimed_thread_without_a_turn_can_finish_before_any_turn_side_effect() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    store
        .test_create(ACCOUNT, draft("2026-07-10T00:00:01Z"), 0)
        .unwrap();
    let now = at("2026-07-10T00:00:01Z").timestamp_millis();
    let run = store
        .claim_due(ACCOUNT, now, "core-a", 30_000, 1)
        .unwrap()
        .remove(0);
    let guard = run.lease_guard().unwrap();
    store
        .begin_thread_start(ACCOUNT, &run.id, &guard, now + 1)
        .unwrap();
    store
        .record_thread_identity(ACCOUNT, &run.id, &guard, "thread-native", now + 2)
        .unwrap();

    let finished = store
        .finish_run(
            ACCOUNT,
            &run.id,
            &guard,
            RunTerminalState::Interrupted,
            Some("automation_cancelled"),
            now + 3,
        )
        .unwrap();

    assert_eq!(finished.state, RunState::Interrupted);
    assert_eq!(finished.thread_id.as_deref(), Some("thread-native"));
    assert_eq!(finished.turn_id, None);
}

#[test]
fn expired_lease_requeues_only_before_an_execution_intent_can_have_side_effects() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    store
        .test_create(ACCOUNT, draft("2026-07-10T00:00:01Z"), 0)
        .unwrap();
    let due = at("2026-07-10T00:00:01Z").timestamp_millis();
    let first = store
        .claim_due(ACCOUNT, due, "core-a", 10, 1)
        .unwrap()
        .remove(0);

    assert_eq!(store.recover_expired(ACCOUNT, due + 11).unwrap(), 1);
    let retried = store.claim_due(ACCOUNT, due + 11, "core-b", 10, 1).unwrap();
    assert_eq!(retried.len(), 1);
    assert_eq!(retried[0].attempt, first.attempt + 1);

    let guard = retried[0].lease_guard().unwrap();
    store
        .begin_thread_start(ACCOUNT, &retried[0].id, &guard, due + 12)
        .unwrap();
    assert_eq!(store.recover_expired(ACCOUNT, due + 30).unwrap(), 1);
    let reconcile = store.claim_due(ACCOUNT, due + 30, "core-c", 10, 1).unwrap();
    assert_eq!(reconcile.len(), 1);
    assert_eq!(
        reconcile[0].execution_phase,
        ExecutionPhase::ThreadStartRequested
    );
    assert_eq!(reconcile[0].execution_intent_id, first.execution_intent_id);
}

#[test]
fn persisted_definition_and_failure_codes_are_secret_free() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let definition = store
        .test_create(ACCOUNT, draft("2026-07-10T00:00:01Z"), 0)
        .unwrap();
    let due = at("2026-07-10T00:00:01Z").timestamp_millis();
    let run = store
        .claim_due(ACCOUNT, due, "core-a", 100, 1)
        .unwrap()
        .remove(0);
    let guard = run.lease_guard().unwrap();
    assert!(
        store
            .finish_run(
                ACCOUNT,
                &run.id,
                &guard,
                RunTerminalState::Failed,
                Some("raw provider error: token=secret"),
                due + 1
            )
            .is_err()
    );

    let json = serde_json::to_string(&store.get(ACCOUNT, &definition.id).unwrap()).unwrap();
    assert!(!json.to_ascii_lowercase().contains("credential"));
    assert!(!json.to_ascii_lowercase().contains("token"));
}

#[test]
fn next_wake_tracks_due_definitions_and_live_lease_recovery() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let due = at("2026-07-10T00:00:01Z").timestamp_millis();
    store
        .test_create(ACCOUNT, draft("2026-07-10T00:00:01Z"), 0)
        .unwrap();
    assert_eq!(store.next_wake_at_ms(ACCOUNT,).unwrap(), Some(due));

    let run = store
        .claim_due(ACCOUNT, due, "core-a", 30_000, 1)
        .unwrap()
        .remove(0);
    assert_eq!(store.next_wake_at_ms(ACCOUNT,).unwrap(), Some(due + 30_000));

    let guard = run.lease_guard().unwrap();
    store
        .finish_run(
            ACCOUNT,
            &run.id,
            &guard,
            RunTerminalState::Completed,
            None,
            due + 1,
        )
        .unwrap();
    assert_eq!(store.next_wake_at_ms(ACCOUNT,).unwrap(), None);
}

#[test]
fn manual_run_queues_an_immutable_snapshot_and_respects_pause() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let mut store = AutomationStore::open(&path).unwrap();
    let definition = store
        .test_create(ACCOUNT, draft("2026-07-12T00:00:00Z"), 1_000)
        .unwrap();

    let queued = store.enqueue_run(ACCOUNT, &definition.id, 2_000).unwrap();
    assert_eq!(queued.state, RunState::Queued);
    assert_eq!(queued.attempt, 0);
    assert_eq!(queued.definition_revision, definition.revision);
    assert_eq!(queued.execution_draft, definition.draft);
    let claimed = store
        .claim_due(ACCOUNT, 2_000, "core-manual", 30_000, 1)
        .unwrap();
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].id, queued.id);

    let paused = store
        .test_pause(ACCOUNT, &definition.id, definition.revision, 3_000)
        .unwrap();
    assert!(matches!(
        store.enqueue_run(ACCOUNT, &definition.id, 4_000),
        Err(StoreError::InvalidMutation)
    ));
    assert!(paused.paused);
}

#[test]
fn backup_failure_blocks_migration_and_preserves_customer_rows() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("automations.sqlite3");
    let connection = Connection::open(&path).unwrap();
    connection.execute_batch("CREATE TABLE customer_data(value TEXT); INSERT INTO customer_data VALUES ('preserve-me'); PRAGMA user_version=8;").unwrap();
    std::fs::write(dir.path().join(".schema-backups"), b"blocked directory").unwrap();

    assert!(matches!(
        AutomationStore::open(&path),
        Err(StoreError::Migration(_))
    ));
    assert_eq!(
        connection
            .query_row("SELECT value FROM customer_data", [], |row| row
                .get::<_, String>(0))
            .unwrap(),
        "preserve-me"
    );
    assert_eq!(
        connection
            .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        8
    );
    assert!(!dir.path().join(".quarantined-data").exists());
}

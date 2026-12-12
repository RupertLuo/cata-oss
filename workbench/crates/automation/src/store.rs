use crate::{
    AutomationDefinition, AutomationDraft, AutomationId, AutomationRun, AutomationSchedule,
    ExecutionIntentId, ExecutionPhase, FailurePolicy, RunId, RunLeaseGuard, RunState,
    RunTerminalState, RunTerminationIntent, StoredFailureSnapshot, ValidatedSchedule,
    ValidationError,
};
use chrono::{DateTime, Utc};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fmt::Write;
use std::path::Path;
use thiserror::Error;

const SCHEMA_VERSION: i64 = 9;
const MAX_ACCOUNT_ID_BYTES: usize = 1_024;
const MAX_SERVICE_INSTANCE_ID_BYTES: usize = 1_024;
const MAX_MUTATION_REQUEST_ID_BYTES: usize = 1_024;
const MAX_PENDING_MUTATION_DELIVERIES: usize = 10_000;
const MAX_PUBLIC_TIMESTAMP_MS: i64 = 8_640_000_000_000_000;
const MAX_PAGE_SIZE: usize = 100;
const MAX_CURSOR_BYTES: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutomationDefinitionPage {
    pub data: Vec<AutomationDefinition>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutomationRunPage {
    pub data: Vec<AutomationRun>,
    pub next_cursor: Option<String>,
}

pub struct AutomationStore {
    connection: Connection,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LegacyOwnerBackfill {
    pub definitions: usize,
    pub runs: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DefinitionMutationIntent {
    ExecuteOrReplay,
    RequireCommittedReplay,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DefinitionMutationOutcome {
    Committed(AutomationDefinition),
    Replayed(AutomationDefinition),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MutationDeliveryRecovery {
    pub recovery_id: String,
    pub automation_id: AutomationId,
    pub operation: String,
}

impl DefinitionMutationOutcome {
    pub fn definition(&self) -> &AutomationDefinition {
        match self {
            Self::Committed(definition) | Self::Replayed(definition) => definition,
        }
    }

    pub fn into_definition(self) -> AutomationDefinition {
        match self {
            Self::Committed(definition) | Self::Replayed(definition) => definition,
        }
    }

    pub fn is_committed(&self) -> bool {
        matches!(self, Self::Committed(_))
    }
}

impl AutomationStore {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, StoreError> {
        let path = path.as_ref();
        let data_root = path.parent().unwrap_or(path);

        // Detection is non-mutating; the desktop host owns user-confirmed recovery.
        if path.exists() {
            // Unknown extensions in a future schema are incompatibility, not corruption.
            if let Ok(version) = migration_support::envelope::read_schema_version_for_open(path) {
                if version > SCHEMA_VERSION {
                    return Err(StoreError::SchemaTooNew(version));
                }
            }
            if !matches!(
                migration_support::envelope::check_integrity(data_root, path),
                migration_support::envelope::IntegrityCheckResult::Ok
            ) {
                return Err(migration_support::MigrationError::IntegrityCheckFailed.into());
            }
        }

        let connection = Connection::open(path)?;
        connection.busy_timeout(std::time::Duration::from_secs(5))?;
        connection.pragma_update(None, "foreign_keys", "ON")?;

        // A verified backup is required before changing an existing schema.
        let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if version < SCHEMA_VERSION
            && (version > 0 || migration_support::envelope::has_user_schema(&connection)?)
        {
            migration_support::envelope::require_backup(data_root, path)?;
        }

        let mut store = Self { connection };
        store.migrate()?;
        let _ = store.connection.pragma_update(None, "journal_mode", "WAL");

        // Post-migration manifest update (advisory).
        let data_root = path.parent().unwrap_or(path);
        migration_support::envelope::try_update_manifest(
            data_root,
            "automations",
            SCHEMA_VERSION,
            migration_support::manifest::DatabaseState::Ready,
        );

        Ok(store)
    }

    fn migrate(&mut self) -> Result<(), StoreError> {
        // The schema version must be observed after taking the writer lock.
        // Otherwise two first-open callers can both observe version zero and
        // race the same CREATE TABLE statements.
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let version: i64 =
            transaction.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if migration_support::envelope::check_version_compatibility(SCHEMA_VERSION, version, &[])
            == migration_support::envelope::VersionCompatibility::TooNew
        {
            return Err(StoreError::SchemaTooNew(version));
        }
        if version == 0 {
            transaction.execute_batch(
                "CREATE TABLE automation_definitions (
                    id TEXT PRIMARY KEY NOT NULL,
                    account_id TEXT CHECK (
                        account_id IS NULL OR (
                            length(account_id) BETWEEN 1 AND 1024
                            AND trim(account_id) = account_id
                            AND instr(account_id, char(0)) = 0)),
                    revision INTEGER NOT NULL CHECK (revision >= 1),
                    paused INTEGER NOT NULL CHECK (paused IN (0, 1)),
                    next_run_at_ms INTEGER,
                    max_concurrency INTEGER NOT NULL CHECK (max_concurrency BETWEEN 1 AND 8),
                    draft_json TEXT NOT NULL,
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL,
                    deleted_at_ms INTEGER
                );
                CREATE UNIQUE INDEX automation_definitions_owner_key
                    ON automation_definitions(id, account_id);
                CREATE TABLE automation_legacy_owner (
                    singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
                    account_id TEXT NOT NULL CHECK (
                        length(account_id) BETWEEN 1 AND 1024
                        AND trim(account_id) = account_id
                        AND instr(account_id, char(0)) = 0)
                );
                CREATE INDEX automation_definitions_due
                    ON automation_definitions(account_id, paused, deleted_at_ms, next_run_at_ms);
                CREATE TABLE automation_runs (
                    id TEXT PRIMARY KEY NOT NULL,
                    automation_id TEXT NOT NULL REFERENCES automation_definitions(id),
                    account_id TEXT CHECK (
                        account_id IS NULL OR (
                            length(account_id) BETWEEN 1 AND 1024
                            AND trim(account_id) = account_id
                            AND instr(account_id, char(0)) = 0)),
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
                    quarantined INTEGER DEFAULT 0,
                    FOREIGN KEY (automation_id, account_id)
                        REFERENCES automation_definitions(id, account_id)
                        DEFERRABLE INITIALLY DEFERRED
                );
                CREATE INDEX automation_runs_due
                    ON automation_runs(account_id, state, scheduled_for_ms, lease_expires_at_ms);
                CREATE INDEX automation_runs_history
                    ON automation_runs(account_id, automation_id, created_at_ms DESC);
                CREATE TRIGGER automation_definition_owner_immutable
                    BEFORE UPDATE OF account_id ON automation_definitions
                    WHEN OLD.account_id IS NOT NULL
                     AND NEW.account_id IS NOT OLD.account_id
                    BEGIN SELECT RAISE(ABORT, 'automation definition owner is immutable'); END;
                CREATE TRIGGER automation_run_owner_insert
                    BEFORE INSERT ON automation_runs
                    WHEN NEW.account_id IS NOT NULL
                     AND NEW.account_id IS NOT (
                        SELECT account_id FROM automation_definitions WHERE id = NEW.automation_id)
                    BEGIN SELECT RAISE(ABORT, 'automation run owner mismatch'); END;
                CREATE TRIGGER automation_run_owner_update
                    BEFORE UPDATE OF account_id, automation_id ON automation_runs
                    WHEN (OLD.account_id IS NOT NULL AND NEW.account_id IS NOT OLD.account_id)
                      OR (NEW.account_id IS NOT NULL AND NEW.account_id IS NOT (
                        SELECT account_id FROM automation_definitions WHERE id = NEW.automation_id))
                    BEGIN SELECT RAISE(ABORT, 'automation run owner mismatch'); END;
                CREATE TABLE automation_mutation_receipts (
                    owner_scope_hash BLOB NOT NULL CHECK (length(owner_scope_hash) = 32),
                    request_id_hash BLOB NOT NULL CHECK (length(request_id_hash) = 32),
                    operation TEXT NOT NULL CHECK (
                        operation IN ('create', 'update', 'pause', 'resume', 'delete')),
                    fingerprint_hash BLOB NOT NULL CHECK (length(fingerprint_hash) = 32),
                    automation_id TEXT NOT NULL
                        REFERENCES automation_definitions(id) ON DELETE RESTRICT,
                    origin_epoch INTEGER NOT NULL CHECK (origin_epoch >= 0),
                    result_revision INTEGER NOT NULL CHECK (result_revision >= 1),
                    committed_at_ms INTEGER NOT NULL,
                    PRIMARY KEY (owner_scope_hash, request_id_hash)
                );
                CREATE INDEX automation_mutation_receipts_definition
                    ON automation_mutation_receipts(automation_id);
                CREATE TRIGGER automation_mutation_receipts_immutable_update
                    BEFORE UPDATE ON automation_mutation_receipts
                    BEGIN SELECT RAISE(ABORT, 'automation mutation receipt is immutable'); END;
                CREATE TRIGGER automation_mutation_receipts_immutable_delete
                    BEFORE DELETE ON automation_mutation_receipts
                    BEGIN SELECT RAISE(ABORT, 'automation mutation receipt is immutable'); END;
                CREATE TABLE automation_mutation_deliveries (
                    recovery_id TEXT PRIMARY KEY NOT NULL CHECK (
                        length(recovery_id) = 41
                        AND substr(recovery_id, 1, 9) = 'delivery_'),
                    owner_scope_hash BLOB NOT NULL CHECK (length(owner_scope_hash) = 32),
                    request_id_hash BLOB NOT NULL CHECK (length(request_id_hash) = 32),
                    automation_id TEXT NOT NULL
                        REFERENCES automation_definitions(id) ON DELETE RESTRICT,
                    operation TEXT NOT NULL CHECK (
                        operation IN ('create', 'update', 'pause', 'resume', 'delete')),
                    created_at_ms INTEGER NOT NULL,
                    acknowledged_at_ms INTEGER CHECK (
                        acknowledged_at_ms IS NULL OR acknowledged_at_ms >= created_at_ms),
                    FOREIGN KEY (owner_scope_hash, request_id_hash)
                        REFERENCES automation_mutation_receipts(owner_scope_hash, request_id_hash)
                        ON DELETE RESTRICT
                );
                CREATE INDEX automation_mutation_deliveries_owner_pending
                    ON automation_mutation_deliveries(
                        owner_scope_hash, acknowledged_at_ms, created_at_ms, recovery_id);
                CREATE TRIGGER automation_mutation_deliveries_immutable_identity
                    BEFORE UPDATE OF recovery_id, owner_scope_hash, request_id_hash,
                                     automation_id, operation, created_at_ms
                    ON automation_mutation_deliveries
                    BEGIN SELECT RAISE(ABORT, 'automation mutation delivery identity is immutable'); END;
                CREATE TRIGGER automation_mutation_deliveries_ack_once
                    BEFORE UPDATE OF acknowledged_at_ms ON automation_mutation_deliveries
                    WHEN NEW.acknowledged_at_ms IS NULL
                      OR (OLD.acknowledged_at_ms IS NOT NULL
                          AND NEW.acknowledged_at_ms IS NOT OLD.acknowledged_at_ms)
                    BEGIN SELECT RAISE(ABORT, 'automation mutation delivery acknowledgement is immutable'); END;
                CREATE TRIGGER automation_mutation_deliveries_immutable_delete
                    BEFORE DELETE ON automation_mutation_deliveries
                    BEGIN SELECT RAISE(ABORT, 'automation mutation delivery is immutable'); END;
                ALTER TABLE automation_runs ADD COLUMN definition_revision INTEGER;
                ALTER TABLE automation_runs ADD COLUMN execution_draft_json TEXT;
                ALTER TABLE automation_runs ADD COLUMN termination_intent TEXT;
                UPDATE automation_runs
                   SET definition_revision = (
                           SELECT revision FROM automation_definitions
                            WHERE id = automation_runs.automation_id),
                       execution_draft_json = (
                           SELECT draft_json FROM automation_definitions
                            WHERE id = automation_runs.automation_id);
                PRAGMA user_version = 9;",
            )?;
        } else if version == 1 {
            transaction.execute_batch(
                "ALTER TABLE automation_runs ADD COLUMN definition_revision INTEGER;
                 ALTER TABLE automation_runs ADD COLUMN execution_draft_json TEXT;
                 ALTER TABLE automation_runs ADD COLUMN termination_intent TEXT;
                 UPDATE automation_runs
                    SET definition_revision = (
                            SELECT revision FROM automation_definitions
                             WHERE id = automation_runs.automation_id),
                        execution_draft_json = (
                            SELECT draft_json FROM automation_definitions
                             WHERE id = automation_runs.automation_id);
                 PRAGMA user_version = 3;",
            )?;
        } else if version == 2 {
            transaction.execute_batch(
                "ALTER TABLE automation_runs ADD COLUMN termination_intent TEXT;
                 PRAGMA user_version = 3;",
            )?;
        }
        if (1..=3).contains(&version) {
            transaction.execute_batch(
                "ALTER TABLE automation_runs RENAME TO automation_runs_v3;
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
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL,
                    completed_at_ms INTEGER,
                    definition_revision INTEGER,
                    execution_draft_json TEXT,
                    termination_intent TEXT
                 );
                 INSERT INTO automation_runs (
                    id, automation_id, execution_intent_id, attempt, state, execution_phase,
                    scheduled_for_ms, lease_owner, lease_fence, lease_expires_at_ms,
                    thread_id, turn_id, error_code, created_at_ms, updated_at_ms,
                    completed_at_ms, definition_revision, execution_draft_json,
                    termination_intent
                 ) SELECT
                    id, automation_id, execution_intent_id, attempt, state, execution_phase,
                    scheduled_for_ms, lease_owner, lease_fence, lease_expires_at_ms,
                    thread_id, turn_id, error_code, created_at_ms, updated_at_ms,
                    completed_at_ms, definition_revision, execution_draft_json,
                    termination_intent
                 FROM automation_runs_v3;
                 DROP TABLE automation_runs_v3;
                 CREATE INDEX automation_runs_due
                    ON automation_runs(state, scheduled_for_ms, lease_expires_at_ms);
                 CREATE INDEX automation_runs_history
                    ON automation_runs(automation_id, created_at_ms DESC);
                 PRAGMA user_version = 4;",
            )?;
        }
        if (1..=4).contains(&version) {
            transaction
                .execute_batch("ALTER TABLE automation_runs ADD COLUMN failure_json TEXT;")?;
            let legacy = {
                let mut statement = transaction.prepare(
                    "SELECT id,error_code,COALESCE(completed_at_ms,updated_at_ms)
                       FROM automation_runs WHERE error_code IS NOT NULL",
                )?;
                statement
                    .query_map([], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, i64>(2)?,
                        ))
                    })?
                    .collect::<Result<Vec<_>, _>>()?
            };
            for (id, code, occurred_at_ms) in legacy {
                if !valid_error_code(&code)
                    || checked_stored_failure_timestamp(occurred_at_ms, 0).is_err()
                {
                    return Err(StoreError::InvalidState);
                }
                let failure_json = serde_json::to_string(&StoredFailureSnapshot {
                    version: 1,
                    code,
                    occurred_at_ms,
                })?;
                transaction.execute(
                    "UPDATE automation_runs SET failure_json=?1 WHERE id=?2",
                    params![failure_json, id],
                )?;
            }
            transaction.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        }
        if (1..=5).contains(&version) {
            transaction.execute_batch(
                "ALTER TABLE automation_definitions ADD COLUMN account_id TEXT CHECK (
                    account_id IS NULL OR (
                        length(account_id) BETWEEN 1 AND 1024
                        AND trim(account_id) = account_id
                        AND instr(account_id, char(0)) = 0));
                 CREATE UNIQUE INDEX automation_definitions_owner_key
                    ON automation_definitions(id, account_id);
                 CREATE TABLE automation_legacy_owner (
                    singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
                    account_id TEXT NOT NULL CHECK (
                        length(account_id) BETWEEN 1 AND 1024
                        AND trim(account_id) = account_id
                        AND instr(account_id, char(0)) = 0)
                 );
                 DROP INDEX automation_definitions_due;
                 CREATE INDEX automation_definitions_due
                    ON automation_definitions(account_id, paused, deleted_at_ms, next_run_at_ms);
                 ALTER TABLE automation_runs RENAME TO automation_runs_v5;
                 CREATE TABLE automation_runs (
                    id TEXT PRIMARY KEY NOT NULL,
                    automation_id TEXT NOT NULL REFERENCES automation_definitions(id),
                    account_id TEXT CHECK (
                        account_id IS NULL OR (
                            length(account_id) BETWEEN 1 AND 1024
                            AND trim(account_id) = account_id
                            AND instr(account_id, char(0)) = 0)),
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
                    termination_intent TEXT,
                    FOREIGN KEY (automation_id, account_id)
                        REFERENCES automation_definitions(id, account_id)
                        DEFERRABLE INITIALLY DEFERRED
                 );
                 INSERT INTO automation_runs (
                    id, automation_id, account_id, execution_intent_id, attempt, state,
                    execution_phase, scheduled_for_ms, lease_owner, lease_fence,
                    lease_expires_at_ms, thread_id, turn_id, error_code, failure_json,
                    created_at_ms, updated_at_ms, completed_at_ms, definition_revision,
                    execution_draft_json, termination_intent
                 ) SELECT
                    id, automation_id, NULL, execution_intent_id, attempt, state,
                    execution_phase, scheduled_for_ms, lease_owner, lease_fence,
                    lease_expires_at_ms, thread_id, turn_id, error_code, failure_json,
                    created_at_ms, updated_at_ms, completed_at_ms, definition_revision,
                    execution_draft_json, termination_intent
                 FROM automation_runs_v5;
                 DROP TABLE automation_runs_v5;
                 CREATE INDEX automation_runs_due
                    ON automation_runs(account_id, state, scheduled_for_ms, lease_expires_at_ms);
                 CREATE INDEX automation_runs_history
                    ON automation_runs(account_id, automation_id, created_at_ms DESC);
                 CREATE TRIGGER automation_definition_owner_immutable
                    BEFORE UPDATE OF account_id ON automation_definitions
                    WHEN OLD.account_id IS NOT NULL
                     AND NEW.account_id IS NOT OLD.account_id
                    BEGIN SELECT RAISE(ABORT, 'automation definition owner is immutable'); END;
                 CREATE TRIGGER automation_run_owner_insert
                    BEFORE INSERT ON automation_runs
                    WHEN NEW.account_id IS NOT NULL
                     AND NEW.account_id IS NOT (
                        SELECT account_id FROM automation_definitions WHERE id = NEW.automation_id)
                    BEGIN SELECT RAISE(ABORT, 'automation run owner mismatch'); END;
                 CREATE TRIGGER automation_run_owner_update
                    BEFORE UPDATE OF account_id, automation_id ON automation_runs
                    WHEN (OLD.account_id IS NOT NULL AND NEW.account_id IS NOT OLD.account_id)
                      OR (NEW.account_id IS NOT NULL AND NEW.account_id IS NOT (
                        SELECT account_id FROM automation_definitions WHERE id = NEW.automation_id))
                    BEGIN SELECT RAISE(ABORT, 'automation run owner mismatch'); END;
                 PRAGMA user_version = 6;",
            )?;
        }
        if (1..=6).contains(&version) {
            transaction.execute_batch(
                "CREATE TABLE automation_mutation_receipts (
                    owner_scope_hash BLOB NOT NULL CHECK (length(owner_scope_hash) = 32),
                    request_id_hash BLOB NOT NULL CHECK (length(request_id_hash) = 32),
                    operation TEXT NOT NULL CHECK (
                        operation IN ('create', 'update', 'pause', 'resume', 'delete')),
                    fingerprint_hash BLOB NOT NULL CHECK (length(fingerprint_hash) = 32),
                    automation_id TEXT NOT NULL
                        REFERENCES automation_definitions(id) ON DELETE RESTRICT,
                    origin_epoch INTEGER NOT NULL CHECK (origin_epoch >= 0),
                    result_revision INTEGER NOT NULL CHECK (result_revision >= 1),
                    committed_at_ms INTEGER NOT NULL,
                    PRIMARY KEY (owner_scope_hash, request_id_hash)
                 );
                 CREATE INDEX automation_mutation_receipts_definition
                    ON automation_mutation_receipts(automation_id);
                 CREATE TRIGGER automation_mutation_receipts_immutable_update
                    BEFORE UPDATE ON automation_mutation_receipts
                    BEGIN SELECT RAISE(ABORT, 'automation mutation receipt is immutable'); END;
                 CREATE TRIGGER automation_mutation_receipts_immutable_delete
                    BEFORE DELETE ON automation_mutation_receipts
                    BEGIN SELECT RAISE(ABORT, 'automation mutation receipt is immutable'); END;
                 PRAGMA user_version = 7;",
            )?;
        }
        if (1..=7).contains(&version) {
            transaction.execute_batch(
                "CREATE TABLE automation_mutation_deliveries (
                    recovery_id TEXT PRIMARY KEY NOT NULL CHECK (
                        length(recovery_id) = 41
                        AND substr(recovery_id, 1, 9) = 'delivery_'),
                    owner_scope_hash BLOB NOT NULL CHECK (length(owner_scope_hash) = 32),
                    request_id_hash BLOB NOT NULL CHECK (length(request_id_hash) = 32),
                    automation_id TEXT NOT NULL
                        REFERENCES automation_definitions(id) ON DELETE RESTRICT,
                    operation TEXT NOT NULL CHECK (
                        operation IN ('create', 'update', 'pause', 'resume', 'delete')),
                    created_at_ms INTEGER NOT NULL,
                    acknowledged_at_ms INTEGER CHECK (
                        acknowledged_at_ms IS NULL OR acknowledged_at_ms >= created_at_ms),
                    FOREIGN KEY (owner_scope_hash, request_id_hash)
                        REFERENCES automation_mutation_receipts(owner_scope_hash, request_id_hash)
                        ON DELETE RESTRICT
                 );
                 CREATE INDEX automation_mutation_deliveries_owner_pending
                    ON automation_mutation_deliveries(
                        owner_scope_hash, acknowledged_at_ms, created_at_ms, recovery_id);
                 CREATE TRIGGER automation_mutation_deliveries_immutable_identity
                    BEFORE UPDATE OF recovery_id, owner_scope_hash, request_id_hash,
                                     automation_id, operation, created_at_ms
                    ON automation_mutation_deliveries
                    BEGIN SELECT RAISE(ABORT, 'automation mutation delivery identity is immutable'); END;
                 CREATE TRIGGER automation_mutation_deliveries_ack_once
                    BEFORE UPDATE OF acknowledged_at_ms ON automation_mutation_deliveries
                    WHEN NEW.acknowledged_at_ms IS NULL
                      OR (OLD.acknowledged_at_ms IS NOT NULL
                          AND NEW.acknowledged_at_ms IS NOT OLD.acknowledged_at_ms)
                    BEGIN SELECT RAISE(ABORT, 'automation mutation delivery acknowledgement is immutable'); END;
                 CREATE TRIGGER automation_mutation_deliveries_immutable_delete
                    BEFORE DELETE ON automation_mutation_deliveries
                    BEGIN SELECT RAISE(ABORT, 'automation mutation delivery is immutable'); END;
                 INSERT INTO automation_mutation_deliveries
                    (recovery_id, owner_scope_hash, request_id_hash, automation_id, operation,
                     created_at_ms, acknowledged_at_ms)
                 SELECT 'delivery_' || lower(hex(randomblob(16))), owner_scope_hash,
                        request_id_hash, automation_id, operation, committed_at_ms,
                        committed_at_ms
                   FROM automation_mutation_receipts;
                 PRAGMA user_version = 8;",
            )?;
        }
        if (1..=8).contains(&version) {
            // Add quarantined column idempotently (may already exist if user_version
            // was manually reset in tests or after a failed partial migration).
            let has_quarantined: bool = transaction
                .prepare(
                    "SELECT 1 FROM pragma_table_info('automation_runs') WHERE name = 'quarantined'",
                )?
                .exists([])?;
            if !has_quarantined {
                transaction.execute_batch(
                    "ALTER TABLE automation_runs ADD COLUMN quarantined INTEGER DEFAULT 0;",
                )?;
            }
            transaction.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn schema_version(&self) -> Result<i64, StoreError> {
        Ok(self
            .connection
            .pragma_query_value(None, "user_version", |row| row.get(0))?)
    }

    pub fn create(
        &mut self,
        account_id: &str,
        request_id: &str,
        origin_epoch: u64,
        intent: DefinitionMutationIntent,
        draft: AutomationDraft,
        now_ms: i64,
    ) -> Result<DefinitionMutationOutcome, StoreError> {
        validate_account_id(account_id)?;
        validate_mutation_request_id(request_id)?;
        timestamp(now_ms)?;
        let origin_epoch = stored_origin_epoch(origin_epoch)?;
        let draft = draft.validate()?.into_draft();
        let draft_json = serde_json::to_string(&draft)?;
        let receipt = DefinitionMutationReceiptKey::new(
            account_id,
            request_id,
            "create",
            &[draft_json.as_bytes()],
            origin_epoch,
        );
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(definition) =
            replay_definition_mutation(&transaction, account_id, &receipt, intent)?
        {
            transaction.commit()?;
            return Ok(DefinitionMutationOutcome::Replayed(definition));
        }
        ensure_no_pending_mutation_delivery(&transaction, &receipt.owner_scope_hash)?;
        let next_run_at_ms = initial_next_run(&draft.schedule, now_ms)?;
        let id = AutomationId(random_id(&transaction, "automation")?);
        transaction.execute(
            "INSERT INTO automation_definitions
             (id, account_id, revision, paused, next_run_at_ms, max_concurrency, draft_json,
              created_at_ms, updated_at_ms)
             VALUES (?1, ?2, 1, 0, ?3, ?4, ?5, ?6, ?6)",
            params![
                id.as_str(),
                account_id,
                next_run_at_ms,
                draft.max_concurrency,
                draft_json,
                now_ms
            ],
        )?;
        let definition = read_definition_from_connection(&transaction, account_id, &id, false)?;
        insert_definition_mutation_receipt(
            &transaction,
            &receipt,
            &id,
            definition.revision,
            now_ms,
        )?;
        transaction.commit()?;
        Ok(DefinitionMutationOutcome::Committed(definition))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update(
        &mut self,
        account_id: &str,
        request_id: &str,
        origin_epoch: u64,
        intent: DefinitionMutationIntent,
        id: &AutomationId,
        expected_revision: u64,
        draft: AutomationDraft,
        now_ms: i64,
    ) -> Result<DefinitionMutationOutcome, StoreError> {
        validate_account_id(account_id)?;
        validate_mutation_request_id(request_id)?;
        timestamp(now_ms)?;
        let origin_epoch = stored_origin_epoch(origin_epoch)?;
        let draft = draft.validate()?.into_draft();
        let draft_json = serde_json::to_string(&draft)?;
        let expected_revision_bytes = expected_revision.to_be_bytes();
        let receipt = DefinitionMutationReceiptKey::new(
            account_id,
            request_id,
            "update",
            &[
                id.as_str().as_bytes(),
                &expected_revision_bytes,
                draft_json.as_bytes(),
            ],
            origin_epoch,
        );
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(definition) =
            replay_definition_mutation(&transaction, account_id, &receipt, intent)?
        {
            transaction.commit()?;
            return Ok(DefinitionMutationOutcome::Replayed(definition));
        }
        ensure_no_pending_mutation_delivery(&transaction, &receipt.owner_scope_hash)?;
        let next_run_at_ms = initial_next_run(&draft.schedule, now_ms)?;
        ensure_revision(&transaction, account_id, id, expected_revision, false)?;
        transaction.execute(
            "UPDATE automation_definitions
             SET revision = revision + 1, next_run_at_ms = ?1, max_concurrency = ?2,
                 draft_json = ?3, updated_at_ms = ?4
             WHERE id = ?5 AND account_id = ?6 AND deleted_at_ms IS NULL",
            params![
                next_run_at_ms,
                draft.max_concurrency,
                draft_json,
                now_ms,
                id.as_str(),
                account_id,
            ],
        )?;
        let definition = read_definition_from_connection(&transaction, account_id, id, false)?;
        insert_definition_mutation_receipt(
            &transaction,
            &receipt,
            id,
            definition.revision,
            now_ms,
        )?;
        transaction.commit()?;
        Ok(DefinitionMutationOutcome::Committed(definition))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn pause(
        &mut self,
        account_id: &str,
        request_id: &str,
        origin_epoch: u64,
        intent: DefinitionMutationIntent,
        id: &AutomationId,
        expected_revision: u64,
        now_ms: i64,
    ) -> Result<DefinitionMutationOutcome, StoreError> {
        self.set_paused(
            account_id,
            request_id,
            origin_epoch,
            intent,
            id,
            expected_revision,
            true,
            now_ms,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn resume(
        &mut self,
        account_id: &str,
        request_id: &str,
        origin_epoch: u64,
        intent: DefinitionMutationIntent,
        id: &AutomationId,
        expected_revision: u64,
        now_ms: i64,
    ) -> Result<DefinitionMutationOutcome, StoreError> {
        self.set_paused(
            account_id,
            request_id,
            origin_epoch,
            intent,
            id,
            expected_revision,
            false,
            now_ms,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn set_paused(
        &mut self,
        account_id: &str,
        request_id: &str,
        origin_epoch: u64,
        intent: DefinitionMutationIntent,
        id: &AutomationId,
        expected_revision: u64,
        paused: bool,
        now_ms: i64,
    ) -> Result<DefinitionMutationOutcome, StoreError> {
        validate_account_id(account_id)?;
        validate_mutation_request_id(request_id)?;
        timestamp(now_ms)?;
        let origin_epoch = stored_origin_epoch(origin_epoch)?;
        let expected_revision_bytes = expected_revision.to_be_bytes();
        let operation = if paused { "pause" } else { "resume" };
        let receipt = DefinitionMutationReceiptKey::new(
            account_id,
            request_id,
            operation,
            &[id.as_str().as_bytes(), &expected_revision_bytes],
            origin_epoch,
        );
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(definition) =
            replay_definition_mutation(&transaction, account_id, &receipt, intent)?
        {
            transaction.commit()?;
            return Ok(DefinitionMutationOutcome::Replayed(definition));
        }
        ensure_no_pending_mutation_delivery(&transaction, &receipt.owner_scope_hash)?;
        ensure_revision(&transaction, account_id, id, expected_revision, false)?;
        transaction.execute(
            "UPDATE automation_definitions
             SET revision = revision + 1, paused = ?1, updated_at_ms = ?2
             WHERE id = ?3 AND account_id = ?4 AND deleted_at_ms IS NULL",
            params![paused, now_ms, id.as_str(), account_id],
        )?;
        let definition = read_definition_from_connection(&transaction, account_id, id, false)?;
        insert_definition_mutation_receipt(
            &transaction,
            &receipt,
            id,
            definition.revision,
            now_ms,
        )?;
        transaction.commit()?;
        Ok(DefinitionMutationOutcome::Committed(definition))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn delete(
        &mut self,
        account_id: &str,
        request_id: &str,
        origin_epoch: u64,
        intent: DefinitionMutationIntent,
        id: &AutomationId,
        expected_revision: u64,
        now_ms: i64,
    ) -> Result<DefinitionMutationOutcome, StoreError> {
        validate_account_id(account_id)?;
        validate_mutation_request_id(request_id)?;
        timestamp(now_ms)?;
        let origin_epoch = stored_origin_epoch(origin_epoch)?;
        let expected_revision_bytes = expected_revision.to_be_bytes();
        let receipt = DefinitionMutationReceiptKey::new(
            account_id,
            request_id,
            "delete",
            &[id.as_str().as_bytes(), &expected_revision_bytes],
            origin_epoch,
        );
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(definition) =
            replay_definition_mutation(&transaction, account_id, &receipt, intent)?
        {
            transaction.commit()?;
            return Ok(DefinitionMutationOutcome::Replayed(definition));
        }
        ensure_no_pending_mutation_delivery(&transaction, &receipt.owner_scope_hash)?;
        ensure_revision(&transaction, account_id, id, expected_revision, false)?;
        transaction.execute(
            "UPDATE automation_definitions
             SET revision = revision + 1, paused = 1, next_run_at_ms = NULL,
                 updated_at_ms = ?1, deleted_at_ms = ?1
             WHERE id = ?2 AND account_id = ?3 AND deleted_at_ms IS NULL",
            params![now_ms, id.as_str(), account_id],
        )?;
        let definition = read_definition_from_connection(&transaction, account_id, id, true)?;
        insert_definition_mutation_receipt(
            &transaction,
            &receipt,
            id,
            definition.revision,
            now_ms,
        )?;
        transaction.commit()?;
        Ok(DefinitionMutationOutcome::Committed(definition))
    }

    pub fn list_pending_mutation_deliveries(
        &self,
        account_id: &str,
    ) -> Result<Vec<MutationDeliveryRecovery>, StoreError> {
        validate_account_id(account_id)?;
        let owner_scope_hash = owner_scope_hash(account_id);
        let mut statement = self.connection.prepare(
            "SELECT deliveries.recovery_id, deliveries.automation_id, deliveries.operation,
                    receipts.automation_id, receipts.operation
               FROM automation_mutation_deliveries AS deliveries
               LEFT JOIN automation_mutation_receipts AS receipts
                 ON receipts.owner_scope_hash = deliveries.owner_scope_hash
                AND receipts.request_id_hash = deliveries.request_id_hash
              WHERE deliveries.owner_scope_hash = ?1
                AND deliveries.acknowledged_at_ms IS NULL
              ORDER BY deliveries.created_at_ms, deliveries.recovery_id
              LIMIT ?2",
        )?;
        let mut recoveries = statement
            .query_map(
                params![
                    owner_scope_hash.as_slice(),
                    (MAX_PENDING_MUTATION_DELIVERIES + 1) as i64
                ],
                |row| {
                    let recovery_id = row.get::<_, String>(0)?;
                    if !valid_mutation_delivery_recovery_id(&recovery_id) {
                        return Err(invalid_text(0, "invalid mutation delivery recovery id"));
                    }
                    let automation_id = AutomationId::parse(row.get::<_, String>(1)?)
                        .map_err(|_| invalid_text(1, "invalid automation id"))?;
                    let operation = row.get::<_, String>(2)?;
                    if !valid_definition_mutation_operation(&operation) {
                        return Err(invalid_text(2, "invalid definition mutation operation"));
                    }
                    let receipt_automation_id = row.get::<_, Option<String>>(3)?;
                    let receipt_operation = row.get::<_, Option<String>>(4)?;
                    if receipt_automation_id.as_deref() != Some(automation_id.as_str())
                        || receipt_operation.as_deref() != Some(operation.as_str())
                    {
                        return Err(invalid_text(3, "mutation delivery receipt mismatch"));
                    }
                    Ok(MutationDeliveryRecovery {
                        recovery_id,
                        automation_id,
                        operation,
                    })
                },
            )?
            .collect::<Result<Vec<_>, _>>()?;
        if recoveries.len() > MAX_PENDING_MUTATION_DELIVERIES {
            return Err(StoreError::InvalidState);
        }
        recoveries.shrink_to_fit();
        Ok(recoveries)
    }

    pub fn acknowledge_mutation_delivery_by_request(
        &mut self,
        account_id: &str,
        request_id: &str,
        now_ms: i64,
    ) -> Result<(), StoreError> {
        validate_account_id(account_id)?;
        validate_mutation_request_id(request_id)?;
        timestamp(now_ms)?;
        let owner_scope_hash = owner_scope_hash(account_id);
        let request_id_hash = request_id_hash(request_id);
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let exists = transaction
            .query_row(
                "SELECT 1 FROM automation_mutation_deliveries
                  WHERE owner_scope_hash = ?1 AND request_id_hash = ?2",
                params![owner_scope_hash.as_slice(), request_id_hash.as_slice()],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if !exists {
            return Err(StoreError::NotFound);
        }
        transaction.execute(
            "UPDATE automation_mutation_deliveries
                SET acknowledged_at_ms = max(?1, created_at_ms)
              WHERE owner_scope_hash = ?2 AND request_id_hash = ?3
                AND acknowledged_at_ms IS NULL",
            params![
                now_ms,
                owner_scope_hash.as_slice(),
                request_id_hash.as_slice()
            ],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn acknowledge_mutation_delivery_by_recovery_id(
        &mut self,
        account_id: &str,
        recovery_id: &str,
        now_ms: i64,
    ) -> Result<(), StoreError> {
        validate_account_id(account_id)?;
        if !valid_mutation_delivery_recovery_id(recovery_id) {
            return Err(StoreError::InvalidMutation);
        }
        timestamp(now_ms)?;
        let owner_scope_hash = owner_scope_hash(account_id);
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let exists = transaction
            .query_row(
                "SELECT 1 FROM automation_mutation_deliveries
                  WHERE recovery_id = ?1 AND owner_scope_hash = ?2",
                params![recovery_id, owner_scope_hash.as_slice()],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if !exists {
            return Err(StoreError::NotFound);
        }
        transaction.execute(
            "UPDATE automation_mutation_deliveries
                SET acknowledged_at_ms = max(?1, created_at_ms)
              WHERE recovery_id = ?2 AND owner_scope_hash = ?3
                AND acknowledged_at_ms IS NULL",
            params![now_ms, recovery_id, owner_scope_hash.as_slice()],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn get(
        &self,
        account_id: &str,
        id: &AutomationId,
    ) -> Result<AutomationDefinition, StoreError> {
        validate_account_id(account_id)?;
        self.read_definition(account_id, id, false)
    }

    pub fn get_including_deleted(
        &self,
        account_id: &str,
        id: &AutomationId,
    ) -> Result<AutomationDefinition, StoreError> {
        validate_account_id(account_id)?;
        self.read_definition(account_id, id, true)
    }

    fn read_definition(
        &self,
        account_id: &str,
        id: &AutomationId,
        including_deleted: bool,
    ) -> Result<AutomationDefinition, StoreError> {
        read_definition_from_connection(&self.connection, account_id, id, including_deleted)
    }

    pub fn list(&self, account_id: &str) -> Result<Vec<AutomationDefinition>, StoreError> {
        validate_account_id(account_id)?;
        let mut statement = self.connection.prepare(
            "SELECT id, revision, paused, next_run_at_ms, draft_json, max_concurrency,
                    created_at_ms, updated_at_ms, deleted_at_ms, account_id
             FROM automation_definitions
             WHERE account_id = ?1 AND deleted_at_ms IS NULL
             ORDER BY created_at_ms, id",
        )?;
        let definitions = statement
            .query_map([account_id], definition_from_row)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(definitions)
    }

    pub fn list_page(
        &self,
        service_instance_id: &str,
        account_id: &str,
        account_epoch: u64,
        cursor: Option<&str>,
        page_size: usize,
    ) -> Result<AutomationDefinitionPage, StoreError> {
        validate_cursor_scope(service_instance_id, account_id)?;
        validate_page_size(page_size)?;
        let cursor = cursor
            .map(|value| {
                parse_definition_cursor(value, service_instance_id, account_id, account_epoch)
            })
            .transpose()?;
        let mut statement = self.connection.prepare(
            "SELECT id, revision, paused, next_run_at_ms, draft_json, max_concurrency,
                    created_at_ms, updated_at_ms, deleted_at_ms, account_id
             FROM automation_definitions
             WHERE account_id = ?1 AND deleted_at_ms IS NULL
               AND (?2 IS NULL OR created_at_ms < ?2 OR (created_at_ms = ?2 AND id < ?3))
             ORDER BY created_at_ms DESC, id DESC LIMIT ?4",
        )?;
        let (created_at_ms, id) = cursor
            .map(|(created_at_ms, id)| (Some(created_at_ms), Some(id)))
            .unwrap_or((None, None));
        let mut data = statement
            .query_map(
                params![
                    account_id,
                    created_at_ms,
                    id.as_ref().map(AutomationId::as_str),
                    i64::try_from(page_size + 1).unwrap_or(i64::MAX),
                ],
                definition_from_row,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        let has_more = data.len() > page_size;
        data.truncate(page_size);
        let next_cursor = has_more
            .then(|| {
                data.last().map(|item| {
                    definition_cursor(service_instance_id, account_id, account_epoch, item)
                })
            })
            .flatten();
        Ok(AutomationDefinitionPage { data, next_cursor })
    }

    pub fn claim_due(
        &mut self,
        account_id: &str,
        now_ms: i64,
        lease_owner: &str,
        lease_ms: i64,
        global_limit: usize,
    ) -> Result<Vec<AutomationRun>, StoreError> {
        validate_account_id(account_id)?;
        if !valid_lease_owner(lease_owner) || lease_ms <= 0 || global_limit == 0 {
            return Err(StoreError::InvalidMutation);
        }
        let lease_expires_at_ms = checked_lease_expiry(now_ms, lease_ms)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let active: i64 = transaction.query_row(
            "SELECT COUNT(*) FROM automation_runs
              WHERE account_id = ?1 AND state IN ('claimed', 'running')
                AND quarantined = 0",
            [account_id],
            |row| row.get(0),
        )?;
        let active = usize::try_from(active).map_err(|_| StoreError::InvalidState)?;
        let available = global_limit.saturating_sub(active);
        if available == 0 {
            transaction.commit()?;
            return Ok(Vec::new());
        }

        let mut claimed_ids = claim_queued(
            &transaction,
            account_id,
            now_ms,
            lease_owner,
            lease_expires_at_ms,
            available,
        )?;
        let remaining = available.saturating_sub(claimed_ids.len());
        if remaining > 0 {
            let due = due_definitions(&transaction, account_id, now_ms, remaining)?;
            for (id, revision, execution_draft, scheduled_for_ms) in due {
                let run_id = RunId(random_id(&transaction, "run")?);
                let execution_intent_id = ExecutionIntentId(random_id(&transaction, "intent")?);
                let lease_fence = random_id(&transaction, "lease")?;
                let execution_draft_json = serde_json::to_string(&execution_draft)?;
                let revision = i64::try_from(revision).map_err(|_| StoreError::InvalidState)?;
                transaction.execute(
                    "INSERT INTO automation_runs
                     (id, automation_id, account_id, execution_intent_id, attempt, state, execution_phase,
                      scheduled_for_ms, lease_owner, lease_fence, lease_expires_at_ms,
                      created_at_ms, updated_at_ms, definition_revision, execution_draft_json)
                     VALUES (?1, ?2, ?3, ?4, 1, 'claimed', 'ready', ?5, ?6, ?7, ?8, ?9, ?9, ?10, ?11)",
                    params![
                        run_id.as_str(),
                        id.as_str(),
                        account_id,
                        execution_intent_id.as_str(),
                        scheduled_for_ms,
                        lease_owner,
                        lease_fence,
                        lease_expires_at_ms,
                        now_ms,
                        revision,
                        execution_draft_json,
                    ],
                )?;
                let next = next_after_ms(&execution_draft.schedule, scheduled_for_ms)?;
                transaction.execute(
                    "UPDATE automation_definitions SET next_run_at_ms = ?1
                      WHERE id = ?2 AND account_id = ?3",
                    params![next, id.as_str(), account_id],
                )?;
                claimed_ids.push(run_id);
            }
        }
        let runs = claimed_ids
            .iter()
            .map(|id| read_run(&transaction, account_id, id))
            .collect::<Result<Vec<_>, _>>()?;
        transaction.commit()?;
        Ok(runs)
    }

    pub fn next_wake_at_ms(&self, account_id: &str) -> Result<Option<i64>, StoreError> {
        validate_account_id(account_id)?;
        let definition_due: Option<i64> = self.connection.query_row(
            "SELECT MIN(next_run_at_ms) FROM automation_definitions
             WHERE account_id = ?1 AND paused = 0 AND deleted_at_ms IS NULL
               AND next_run_at_ms IS NOT NULL",
            [account_id],
            |row| row.get(0),
        )?;
        let queued_due: Option<i64> = self.connection.query_row(
            "SELECT MIN(r.scheduled_for_ms)
              FROM automation_runs r
              JOIN automation_definitions d ON d.id = r.automation_id
              WHERE r.state IN ('queued', 'reconcile_required')
                AND r.account_id = ?1 AND d.account_id = ?1
                AND d.paused = 0 AND d.deleted_at_ms IS NULL
                AND r.quarantined = 0",
            [account_id],
            |row| row.get(0),
        )?;
        let lease_due: Option<i64> = self.connection.query_row(
            "SELECT MIN(lease_expires_at_ms) FROM automation_runs
              WHERE account_id = ?1 AND state IN ('claimed', 'running')
                AND lease_expires_at_ms IS NOT NULL AND quarantined = 0",
            [account_id],
            |row| row.get(0),
        )?;
        Ok([definition_due, queued_due, lease_due]
            .into_iter()
            .flatten()
            .min())
    }

    pub fn active_work_count(&self) -> Result<usize, StoreError> {
        let count: i64 = self.connection.query_row(
            "SELECT COUNT(*) FROM automation_runs
              WHERE state IN ('claimed', 'running', 'reconcile_required')
                AND quarantined = 0",
            [],
            |row| row.get(0),
        )?;
        usize::try_from(count).map_err(|_| StoreError::InvalidState)
    }

    pub fn enqueue_run(
        &mut self,
        account_id: &str,
        id: &AutomationId,
        now_ms: i64,
    ) -> Result<AutomationRun, StoreError> {
        validate_account_id(account_id)?;
        timestamp(now_ms)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let definition = transaction
            .query_row(
                "SELECT id, revision, paused, next_run_at_ms, draft_json, max_concurrency,
                        created_at_ms, updated_at_ms, deleted_at_ms, account_id
                 FROM automation_definitions
                 WHERE id = ?1 AND account_id = ?2 AND deleted_at_ms IS NULL",
                params![id.as_str(), account_id],
                definition_from_row,
            )
            .optional()?
            .ok_or(StoreError::NotFound)?;
        if definition.paused {
            return Err(StoreError::InvalidMutation);
        }
        let run_id = RunId(random_id(&transaction, "run")?);
        let execution_intent_id = ExecutionIntentId(random_id(&transaction, "intent")?);
        let execution_draft_json = serde_json::to_string(&definition.draft)?;
        let revision = i64::try_from(definition.revision).map_err(|_| StoreError::InvalidState)?;
        transaction.execute(
            "INSERT INTO automation_runs
             (id, automation_id, account_id, execution_intent_id, attempt, state, execution_phase,
              scheduled_for_ms, created_at_ms, updated_at_ms, definition_revision,
              execution_draft_json)
             VALUES (?1, ?2, ?3, ?4, 0, 'queued', 'ready', ?5, ?5, ?5, ?6, ?7)",
            params![
                run_id.as_str(),
                id.as_str(),
                account_id,
                execution_intent_id.as_str(),
                now_ms,
                revision,
                execution_draft_json,
            ],
        )?;
        let run = read_run(&transaction, account_id, &run_id)?;
        transaction.commit()?;
        Ok(run)
    }

    pub fn begin_thread_start(
        &mut self,
        account_id: &str,
        run_id: &RunId,
        guard: &RunLeaseGuard,
        now_ms: i64,
    ) -> Result<AutomationRun, StoreError> {
        self.guarded_phase_update(
            account_id,
            run_id,
            guard,
            now_ms,
            "UPDATE automation_runs
             SET execution_phase = 'thread_start_requested', updated_at_ms = ?1
             WHERE id = ?2 AND state = 'claimed' AND execution_phase = 'ready'
               AND thread_id IS NULL AND turn_id IS NULL
               AND lease_owner = ?3 AND attempt = ?4 AND lease_fence = ?5
               AND lease_expires_at_ms >= ?1",
        )
    }

    pub fn record_thread_identity(
        &mut self,
        account_id: &str,
        run_id: &RunId,
        guard: &RunLeaseGuard,
        thread_id: &str,
        now_ms: i64,
    ) -> Result<AutomationRun, StoreError> {
        validate_account_id(account_id)?;
        ensure_run_owner(&self.connection, account_id, run_id)?;
        if !valid_native_id(thread_id) {
            return Err(StoreError::InvalidMutation);
        }
        validate_guard(guard)?;
        timestamp(now_ms)?;
        let changed = self.connection.execute(
            "UPDATE automation_runs
             SET execution_phase = 'thread_created', thread_id = ?1, updated_at_ms = ?2
             WHERE id = ?3 AND account_id = ?7 AND state = 'claimed'
               AND execution_phase = 'thread_start_requested'
               AND thread_id IS NULL AND turn_id IS NULL
               AND lease_owner = ?4 AND attempt = ?5 AND lease_fence = ?6
               AND lease_expires_at_ms >= ?2",
            params![
                thread_id,
                now_ms,
                run_id.as_str(),
                guard.lease_owner,
                guard.attempt,
                guard.lease_fence,
                account_id,
            ],
        )?;
        require_guarded_change(changed)?;
        read_run(&self.connection, account_id, run_id)
    }

    pub fn begin_turn_start(
        &mut self,
        account_id: &str,
        run_id: &RunId,
        guard: &RunLeaseGuard,
        now_ms: i64,
    ) -> Result<AutomationRun, StoreError> {
        self.guarded_phase_update(
            account_id,
            run_id,
            guard,
            now_ms,
            "UPDATE automation_runs
             SET execution_phase = 'turn_start_requested', updated_at_ms = ?1
             WHERE id = ?2 AND state = 'claimed' AND execution_phase = 'thread_created'
               AND thread_id IS NOT NULL AND turn_id IS NULL
               AND lease_owner = ?3 AND attempt = ?4 AND lease_fence = ?5
               AND lease_expires_at_ms >= ?1",
        )
    }

    pub fn record_turn_identity(
        &mut self,
        account_id: &str,
        run_id: &RunId,
        guard: &RunLeaseGuard,
        turn_id: &str,
        now_ms: i64,
    ) -> Result<AutomationRun, StoreError> {
        validate_account_id(account_id)?;
        ensure_run_owner(&self.connection, account_id, run_id)?;
        if !valid_native_id(turn_id) {
            return Err(StoreError::InvalidMutation);
        }
        validate_guard(guard)?;
        timestamp(now_ms)?;
        let changed = self.connection.execute(
            "UPDATE automation_runs
             SET state = 'running', execution_phase = 'running', turn_id = ?1,
                 updated_at_ms = ?2
             WHERE id = ?3 AND account_id = ?7 AND state = 'claimed'
               AND execution_phase = 'turn_start_requested'
               AND thread_id IS NOT NULL AND turn_id IS NULL
               AND lease_owner = ?4 AND attempt = ?5 AND lease_fence = ?6
               AND lease_expires_at_ms >= ?2",
            params![
                turn_id,
                now_ms,
                run_id.as_str(),
                guard.lease_owner,
                guard.attempt,
                guard.lease_fence,
                account_id,
            ],
        )?;
        require_guarded_change(changed)?;
        read_run(&self.connection, account_id, run_id)
    }

    /// Records the result of an authoritative reconciliation proving that a
    /// previously requested native start produced no side effect. This is the
    /// only transition that makes such an intent replayable again.
    pub fn confirm_no_native_side_effect(
        &mut self,
        account_id: &str,
        run_id: &RunId,
        guard: &RunLeaseGuard,
        now_ms: i64,
    ) -> Result<AutomationRun, StoreError> {
        validate_account_id(account_id)?;
        ensure_run_owner(&self.connection, account_id, run_id)?;
        validate_guard(guard)?;
        timestamp(now_ms)?;
        let changed = self.connection.execute(
            "UPDATE automation_runs
             SET execution_phase = CASE execution_phase
                    WHEN 'thread_start_requested' THEN 'ready'
                    WHEN 'turn_start_requested' THEN 'thread_created'
                 END,
                 updated_at_ms = ?1
             WHERE id = ?2 AND account_id = ?6 AND state = 'claimed'
               AND ((execution_phase = 'thread_start_requested'
                     AND thread_id IS NULL AND turn_id IS NULL)
                 OR (execution_phase = 'turn_start_requested'
                     AND thread_id IS NOT NULL AND turn_id IS NULL))
               AND lease_owner = ?3 AND attempt = ?4 AND lease_fence = ?5
               AND lease_expires_at_ms >= ?1",
            params![
                now_ms,
                run_id.as_str(),
                guard.lease_owner,
                guard.attempt,
                guard.lease_fence,
                account_id,
            ],
        )?;
        require_guarded_change(changed)?;
        read_run(&self.connection, account_id, run_id)
    }

    pub fn renew_lease(
        &mut self,
        account_id: &str,
        run_id: &RunId,
        guard: &RunLeaseGuard,
        now_ms: i64,
        lease_ms: i64,
    ) -> Result<AutomationRun, StoreError> {
        validate_account_id(account_id)?;
        ensure_run_owner(&self.connection, account_id, run_id)?;
        validate_guard(guard)?;
        let lease_expires_at_ms = checked_lease_expiry(now_ms, lease_ms)?;
        let changed = self.connection.execute(
            "UPDATE automation_runs SET lease_expires_at_ms = ?1, updated_at_ms = ?2
             WHERE id = ?3 AND account_id = ?7 AND state IN ('claimed', 'running')
               AND lease_owner = ?4 AND attempt = ?5 AND lease_fence = ?6
               AND lease_expires_at_ms >= ?2",
            params![
                lease_expires_at_ms,
                now_ms,
                run_id.as_str(),
                guard.lease_owner,
                guard.attempt,
                guard.lease_fence,
                account_id,
            ],
        )?;
        require_guarded_change(changed)?;
        read_run(&self.connection, account_id, run_id)
    }

    pub fn assert_live_lease(
        &self,
        account_id: &str,
        run_id: &RunId,
        guard: &RunLeaseGuard,
        now_ms: i64,
    ) -> Result<(), StoreError> {
        validate_account_id(account_id)?;
        ensure_run_owner(&self.connection, account_id, run_id)?;
        validate_guard(guard)?;
        timestamp(now_ms)?;
        let live: bool = self.connection.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM automation_runs
                 WHERE id = ?1 AND account_id = ?6 AND state IN ('claimed', 'running')
                   AND lease_owner = ?2 AND attempt = ?3 AND lease_fence = ?4
                   AND lease_expires_at_ms >= ?5 AND quarantined = 0)",
            params![
                run_id.as_str(),
                guard.lease_owner,
                guard.attempt,
                guard.lease_fence,
                now_ms,
                account_id,
            ],
            |row| row.get(0),
        )?;
        if live {
            Ok(())
        } else {
            Err(StoreError::LeaseLost)
        }
    }

    pub fn begin_termination(
        &mut self,
        account_id: &str,
        run_id: &RunId,
        guard: &RunLeaseGuard,
        intent: RunTerminationIntent,
        now_ms: i64,
    ) -> Result<AutomationRun, StoreError> {
        validate_account_id(account_id)?;
        ensure_run_owner(&self.connection, account_id, run_id)?;
        validate_guard(guard)?;
        timestamp(now_ms)?;
        let changed = self.connection.execute(
            "UPDATE automation_runs SET termination_intent = ?1, updated_at_ms = ?2
             WHERE id = ?3 AND account_id = ?7
               AND state = 'running' AND execution_phase = 'running'
               AND termination_intent IS NULL
               AND lease_owner = ?4 AND attempt = ?5 AND lease_fence = ?6
               AND lease_expires_at_ms >= ?2",
            params![
                termination_intent_text(intent),
                now_ms,
                run_id.as_str(),
                guard.lease_owner,
                guard.attempt,
                guard.lease_fence,
                account_id,
            ],
        )?;
        require_guarded_change(changed)?;
        read_run(&self.connection, account_id, run_id)
    }

    pub fn finish_run(
        &mut self,
        account_id: &str,
        run_id: &RunId,
        guard: &RunLeaseGuard,
        state: RunTerminalState,
        error_code: Option<&str>,
        now_ms: i64,
    ) -> Result<AutomationRun, StoreError> {
        validate_account_id(account_id)?;
        ensure_run_owner(&self.connection, account_id, run_id)?;
        validate_guard(guard)?;
        timestamp(now_ms)?;
        if error_code.is_some_and(|code| !valid_error_code(code)) {
            return Err(StoreError::UnsafeErrorCode);
        }
        if state == RunTerminalState::Completed && error_code.is_some() {
            return Err(StoreError::InvalidMutation);
        }
        if error_code.is_some() {
            validate_failure_timestamp(now_ms)?;
        }
        let failure_json = error_code
            .map(|code| {
                serde_json::to_string(&StoredFailureSnapshot {
                    version: 1,
                    code: code.to_owned(),
                    occurred_at_ms: now_ms,
                })
            })
            .transpose()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = transaction.execute(
            "UPDATE automation_runs
             SET state = ?1, error_code = ?2, failure_json = ?3,
                  lease_owner = NULL, lease_expires_at_ms = NULL,
                  lease_fence = NULL, updated_at_ms = ?4, completed_at_ms = ?4
              WHERE id = ?5 AND account_id = ?9 AND state IN ('claimed', 'running')
                AND execution_phase IN ('ready', 'thread_created', 'running')
                AND lease_owner = ?6 AND attempt = ?7 AND lease_fence = ?8
                AND lease_expires_at_ms >= ?4",
            params![
                state.as_state().as_str(),
                error_code,
                failure_json,
                now_ms,
                run_id.as_str(),
                guard.lease_owner,
                guard.attempt,
                guard.lease_fence,
                account_id,
            ],
        )?;
        require_guarded_change(changed)?;
        let finished = read_run(&transaction, account_id, run_id)?;
        // A failed turn can already have changed customer data. Only a known
        // pre-execution phase plus a transient failure permits a new intent.
        // Pending start phases remain fenced by the UPDATE above.
        if state == RunTerminalState::Failed
            && matches!(
                finished.execution_phase,
                ExecutionPhase::Ready | ExecutionPhase::ThreadCreated
            )
            && finished.turn_id.is_none()
            && matches!(
                error_code,
                Some("runtime_unavailable" | "quota_unavailable")
            )
            && let FailurePolicy::Retry {
                max_attempts,
                backoff_seconds,
            } = finished.execution_draft.failure_policy
            && finished.attempt < u32::from(max_attempts)
        {
            let retry_at_ms = now_ms
                .checked_add(i64::from(backoff_seconds).saturating_mul(1_000))
                .ok_or(StoreError::InvalidMutation)?;
            timestamp(retry_at_ms)?;
            let retry_id = RunId(random_id(&transaction, "run")?);
            let execution_intent_id = ExecutionIntentId(random_id(&transaction, "intent")?);
            let execution_draft_json = serde_json::to_string(&finished.execution_draft)?;
            let definition_revision = i64::try_from(finished.definition_revision)
                .map_err(|_| StoreError::InvalidState)?;
            let retry_attempt = i64::from(finished.attempt);
            transaction.execute(
                "INSERT INTO automation_runs
                 (id, automation_id, account_id, execution_intent_id, attempt, state, execution_phase,
                  scheduled_for_ms, created_at_ms, updated_at_ms, definition_revision,
                  execution_draft_json)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'queued', 'ready', ?6, ?7, ?7, ?8, ?9)",
                params![
                    retry_id.as_str(),
                    finished.automation_id.as_str(),
                    account_id,
                    execution_intent_id.as_str(),
                    retry_attempt,
                    retry_at_ms,
                    now_ms,
                    definition_revision,
                    execution_draft_json,
                ],
            )?;
        }
        transaction.commit()?;
        Ok(finished)
    }

    pub fn recover_expired(&mut self, account_id: &str, now_ms: i64) -> Result<usize, StoreError> {
        validate_account_id(account_id)?;
        timestamp(now_ms)?;
        Ok(self.connection.execute(
            "UPDATE automation_runs
             SET state = CASE
                    WHEN state = 'claimed' AND execution_phase = 'ready'
                         AND thread_id IS NULL AND turn_id IS NULL THEN 'queued'
                    ELSE 'reconcile_required'
                 END,
                 lease_owner = NULL, lease_fence = NULL, lease_expires_at_ms = NULL,
                  updated_at_ms = ?1
              WHERE account_id = ?2 AND state IN ('claimed', 'running')
                AND lease_expires_at_ms < ?1",
            params![now_ms, account_id],
        )?)
    }

    pub fn list_runs(
        &self,
        account_id: &str,
        automation_id: &AutomationId,
        limit: usize,
    ) -> Result<Vec<AutomationRun>, StoreError> {
        validate_account_id(account_id)?;
        if limit == 0 || limit > 500 {
            return Err(StoreError::InvalidMutation);
        }
        ensure_definition_owner(&self.connection, account_id, automation_id)?;
        let mut statement = self.connection.prepare(
            "SELECT id, automation_id, execution_intent_id, attempt, state, execution_phase,
                    scheduled_for_ms, lease_owner, lease_fence, lease_expires_at_ms,
                    thread_id, turn_id, error_code, created_at_ms, updated_at_ms,
                    completed_at_ms, definition_revision, execution_draft_json,
                    termination_intent, failure_json, account_id
             FROM automation_runs WHERE automation_id = ?1 AND account_id = ?2
                AND quarantined = 0
              ORDER BY created_at_ms DESC, id DESC LIMIT ?3",
        )?;
        let runs = statement
            .query_map(
                params![
                    automation_id.as_str(),
                    account_id,
                    i64::try_from(limit).unwrap_or(i64::MAX)
                ],
                run_from_row,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(runs)
    }

    pub fn list_runs_page(
        &self,
        service_instance_id: &str,
        account_id: &str,
        account_epoch: u64,
        automation_id: &AutomationId,
        cursor: Option<&str>,
        page_size: usize,
    ) -> Result<AutomationRunPage, StoreError> {
        validate_cursor_scope(service_instance_id, account_id)?;
        validate_page_size(page_size)?;
        let cursor = cursor
            .map(|value| {
                parse_run_cursor(
                    value,
                    service_instance_id,
                    account_id,
                    account_epoch,
                    automation_id,
                )
            })
            .transpose()?;
        ensure_definition_owner(&self.connection, account_id, automation_id)?;
        let mut statement = self.connection.prepare(
            "SELECT id, automation_id, execution_intent_id, attempt, state, execution_phase,
                    scheduled_for_ms, lease_owner, lease_fence, lease_expires_at_ms,
                    thread_id, turn_id, error_code, created_at_ms, updated_at_ms,
                    completed_at_ms, definition_revision, execution_draft_json,
                    termination_intent, failure_json, account_id
             FROM automation_runs
              WHERE automation_id = ?1 AND account_id = ?2
                AND (?3 IS NULL OR created_at_ms < ?3 OR (created_at_ms = ?3 AND id < ?4))
                AND quarantined = 0
              ORDER BY created_at_ms DESC, id DESC LIMIT ?5",
        )?;
        let (created_at_ms, id) = cursor
            .map(|(created_at_ms, id)| (Some(created_at_ms), Some(id)))
            .unwrap_or((None, None));
        let mut data = statement
            .query_map(
                params![
                    automation_id.as_str(),
                    account_id,
                    created_at_ms,
                    id.as_ref().map(RunId::as_str),
                    i64::try_from(page_size + 1).unwrap_or(i64::MAX),
                ],
                run_from_row,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        let has_more = data.len() > page_size;
        data.truncate(page_size);
        let next_cursor = has_more
            .then(|| {
                data.last()
                    .map(|item| run_cursor(service_instance_id, account_id, account_epoch, item))
            })
            .flatten();
        Ok(AutomationRunPage { data, next_cursor })
    }

    pub fn get_run(&self, account_id: &str, id: &RunId) -> Result<AutomationRun, StoreError> {
        validate_account_id(account_id)?;
        read_run(&self.connection, account_id, id)
    }

    /// Atomically assigns every legacy unowned definition and run to one
    /// already-authorized Product Account. This primitive intentionally has no
    /// "unknown" mode: the caller must resolve account evidence before calling.
    /// Repeating it for the same receipt owner is idempotent; attempting to
    /// change the singleton legacy receipt fails without modifying any row.
    /// Rows already created for other accounts are unrelated and stay intact.
    pub fn backfill_legacy_owner(
        &mut self,
        account_id: &str,
    ) -> Result<LegacyOwnerBackfill, StoreError> {
        validate_account_id(account_id)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let receipt = transaction
            .query_row(
                "SELECT account_id FROM automation_legacy_owner WHERE singleton = 1",
                [],
                |row| stored_account_id(row.get(0)?, 0),
            )
            .optional()?;
        if let Some(receipt) = receipt {
            if receipt != account_id {
                return Err(StoreError::OwnerConflict);
            }
        } else {
            transaction.execute(
                "INSERT INTO automation_legacy_owner(singleton, account_id) VALUES (1, ?1)",
                [account_id],
            )?;
        }
        // `automation_definitions_owner_key` is UNIQUE over (id, account_id), and a NULL
        // account_id does not collide with the account's own row, so an upgraded install can
        // hold the same definition twice. Rewriting the unowned copy then collides and aborts
        // the backfill on every launch. The account's row is the live one, so the legacy
        // duplicate is dropped instead of failing the claim.
        let definitions = transaction.execute(
            "UPDATE OR IGNORE automation_definitions SET account_id = ?1
             WHERE account_id IS NULL",
            [account_id],
        )?;
        transaction.execute(
            "DELETE FROM automation_definitions WHERE account_id IS NULL",
            [],
        )?;
        // Runs need no such guard: `id` is the primary key and `execution_intent_id` is
        // globally UNIQUE, so a legacy run and an account run can never share either value.
        let runs = transaction.execute(
            "UPDATE automation_runs SET account_id = ?1 WHERE account_id IS NULL",
            [account_id],
        )?;
        transaction.commit()?;
        Ok(LegacyOwnerBackfill { definitions, runs })
    }

    fn guarded_phase_update(
        &mut self,
        account_id: &str,
        run_id: &RunId,
        guard: &RunLeaseGuard,
        now_ms: i64,
        sql: &str,
    ) -> Result<AutomationRun, StoreError> {
        validate_account_id(account_id)?;
        ensure_run_owner(&self.connection, account_id, run_id)?;
        validate_guard(guard)?;
        timestamp(now_ms)?;
        let changed = self.connection.execute(
            sql,
            params![
                now_ms,
                run_id.as_str(),
                guard.lease_owner,
                guard.attempt,
                guard.lease_fence
            ],
        )?;
        require_guarded_change(changed)?;
        read_run(&self.connection, account_id, run_id)
    }
}

struct DefinitionMutationReceiptKey {
    owner_scope_hash: [u8; 32],
    request_id_hash: [u8; 32],
    operation: &'static str,
    fingerprint_hash: [u8; 32],
    origin_epoch: i64,
}

impl DefinitionMutationReceiptKey {
    fn new(
        account_id: &str,
        request_id: &str,
        operation: &'static str,
        fingerprint_parts: &[&[u8]],
        origin_epoch: i64,
    ) -> Self {
        let mut fingerprint = Vec::with_capacity(fingerprint_parts.len() + 1);
        fingerprint.push(operation.as_bytes());
        fingerprint.extend_from_slice(fingerprint_parts);
        Self {
            owner_scope_hash: owner_scope_hash(account_id),
            request_id_hash: request_id_hash(request_id),
            operation,
            fingerprint_hash: domain_hash(
                b"catalyst.automation.definition-fingerprint.v1",
                &fingerprint,
            ),
            origin_epoch,
        }
    }
}

fn owner_scope_hash(account_id: &str) -> [u8; 32] {
    domain_hash(
        b"catalyst.automation.owner-scope.v1",
        &[account_id.as_bytes()],
    )
}

fn request_id_hash(request_id: &str) -> [u8; 32] {
    domain_hash(
        b"catalyst.automation.mutation-request.v1",
        &[request_id.as_bytes()],
    )
}

fn domain_hash(domain: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    let mut digest = Sha256::new();
    digest.update((domain.len() as u64).to_be_bytes());
    digest.update(domain);
    for part in parts {
        digest.update((part.len() as u64).to_be_bytes());
        digest.update(part);
    }
    digest.finalize().into()
}

fn replay_definition_mutation(
    transaction: &Transaction<'_>,
    account_id: &str,
    receipt: &DefinitionMutationReceiptKey,
    intent: DefinitionMutationIntent,
) -> Result<Option<AutomationDefinition>, StoreError> {
    let persisted = transaction
        .query_row(
            "SELECT operation, fingerprint_hash, automation_id, result_revision
               FROM automation_mutation_receipts
              WHERE owner_scope_hash = ?1 AND request_id_hash = ?2",
            params![
                receipt.owner_scope_hash.as_slice(),
                receipt.request_id_hash.as_slice()
            ],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Vec<u8>>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((operation, fingerprint_hash, automation_id, result_revision)) = persisted else {
        return match intent {
            DefinitionMutationIntent::ExecuteOrReplay => Ok(None),
            DefinitionMutationIntent::RequireCommittedReplay => {
                Err(StoreError::MutationReceiptMissing)
            }
        };
    };
    if operation != receipt.operation
        || fingerprint_hash.as_slice() != receipt.fingerprint_hash.as_slice()
    {
        return Err(StoreError::MutationReceiptConflict);
    }
    let id = AutomationId::parse(automation_id).map_err(|_| StoreError::InvalidState)?;
    let definition = read_definition_from_connection(transaction, account_id, &id, true)?;
    let result_revision = u64::try_from(result_revision).map_err(|_| StoreError::InvalidState)?;
    match definition.revision.cmp(&result_revision) {
        std::cmp::Ordering::Equal => Ok(Some(definition)),
        std::cmp::Ordering::Greater => Err(StoreError::MutationReceiptSuperseded {
            committed_revision: result_revision,
            current_revision: definition.revision,
        }),
        std::cmp::Ordering::Less => Err(StoreError::InvalidState),
    }
}

fn ensure_no_pending_mutation_delivery(
    transaction: &Transaction<'_>,
    owner_scope_hash: &[u8; 32],
) -> Result<(), StoreError> {
    let pending = transaction
        .query_row(
            "SELECT 1 FROM automation_mutation_deliveries
              WHERE owner_scope_hash = ?1 AND acknowledged_at_ms IS NULL
              LIMIT 1",
            [owner_scope_hash.as_slice()],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if pending {
        Err(StoreError::MutationDeliveryPending)
    } else {
        Ok(())
    }
}

fn insert_definition_mutation_receipt(
    transaction: &Transaction<'_>,
    receipt: &DefinitionMutationReceiptKey,
    id: &AutomationId,
    result_revision: u64,
    committed_at_ms: i64,
) -> Result<(), StoreError> {
    let result_revision = i64::try_from(result_revision).map_err(|_| StoreError::InvalidState)?;
    let changed = transaction.execute(
        "INSERT INTO automation_mutation_receipts
         (owner_scope_hash, request_id_hash, operation, fingerprint_hash, automation_id,
          origin_epoch, result_revision, committed_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            receipt.owner_scope_hash.as_slice(),
            receipt.request_id_hash.as_slice(),
            receipt.operation,
            receipt.fingerprint_hash.as_slice(),
            id.as_str(),
            receipt.origin_epoch,
            result_revision,
            committed_at_ms,
        ],
    )?;
    if changed == 1 {
        let recovery_id = random_id(transaction, "delivery")?;
        let changed = transaction.execute(
            "INSERT INTO automation_mutation_deliveries
             (recovery_id, owner_scope_hash, request_id_hash, automation_id, operation,
              created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                recovery_id,
                receipt.owner_scope_hash.as_slice(),
                receipt.request_id_hash.as_slice(),
                id.as_str(),
                receipt.operation,
                committed_at_ms,
            ],
        )?;
        if changed == 1 {
            Ok(())
        } else {
            Err(StoreError::InvalidState)
        }
    } else {
        Err(StoreError::InvalidState)
    }
}

fn read_definition_from_connection(
    connection: &Connection,
    account_id: &str,
    id: &AutomationId,
    including_deleted: bool,
) -> Result<AutomationDefinition, StoreError> {
    let suffix = if including_deleted {
        ""
    } else {
        " AND deleted_at_ms IS NULL"
    };
    connection
        .query_row(
            &format!(
                "SELECT id, revision, paused, next_run_at_ms, draft_json,
                        max_concurrency, created_at_ms, updated_at_ms, deleted_at_ms,
                        account_id
                 FROM automation_definitions WHERE id = ?1 AND account_id = ?2{suffix}"
            ),
            params![id.as_str(), account_id],
            definition_from_row,
        )
        .optional()?
        .ok_or(StoreError::NotFound)
}

fn ensure_revision(
    transaction: &Transaction<'_>,
    account_id: &str,
    id: &AutomationId,
    expected: u64,
    including_deleted: bool,
) -> Result<(), StoreError> {
    let row: Option<(i64, Option<i64>)> = transaction
        .query_row(
            "SELECT revision, deleted_at_ms FROM automation_definitions
              WHERE id = ?1 AND account_id = ?2",
            params![id.as_str(), account_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((current, deleted_at)) = row else {
        return Err(StoreError::NotFound);
    };
    if current == i64::MAX {
        return Err(StoreError::RevisionExhausted);
    }
    let current = u64::try_from(current).map_err(|_| StoreError::InvalidState)?;
    if !including_deleted && deleted_at.is_some() {
        return Err(StoreError::NotFound);
    }
    if current != expected {
        return Err(StoreError::RevisionConflict { current });
    }
    Ok(())
}

fn ensure_run_owner(
    connection: &Connection,
    account_id: &str,
    id: &RunId,
) -> Result<(), StoreError> {
    let found: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM automation_runs WHERE id = ?1 AND account_id = ?2 AND quarantined = 0)",
        params![id.as_str(), account_id],
        |row| row.get(0),
    )?;
    if found {
        Ok(())
    } else {
        Err(StoreError::NotFound)
    }
}

fn ensure_definition_owner(
    connection: &Connection,
    account_id: &str,
    id: &AutomationId,
) -> Result<(), StoreError> {
    let found: bool = connection.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM automation_definitions WHERE id = ?1 AND account_id = ?2
        )",
        params![id.as_str(), account_id],
        |row| row.get(0),
    )?;
    if found {
        Ok(())
    } else {
        Err(StoreError::NotFound)
    }
}

fn initial_next_run(schedule: &AutomationSchedule, now_ms: i64) -> Result<Option<i64>, StoreError> {
    let now = timestamp(now_ms)?;
    let validated = ValidatedSchedule::new(schedule.clone())?;
    validated
        .next_after(now)
        .map(|value| Some(value.timestamp_millis()))
        .ok_or(StoreError::NoFutureOccurrence)
}

fn next_after_ms(schedule: &AutomationSchedule, after_ms: i64) -> Result<Option<i64>, StoreError> {
    let after = timestamp(after_ms)?;
    Ok(ValidatedSchedule::new(schedule.clone())?
        .next_after(after)
        .map(|value| value.timestamp_millis()))
}

fn timestamp(value: i64) -> Result<DateTime<Utc>, StoreError> {
    DateTime::from_timestamp_millis(value).ok_or(StoreError::InvalidTimestamp)
}

struct StoredDefinitionFields {
    id: AutomationId,
    revision: u64,
    draft: AutomationDraft,
    next_run_at_ms: Option<i64>,
    max_concurrency: usize,
}

fn strict_definition_fields(
    row: &rusqlite::Row<'_>,
    id_column: usize,
    revision_column: usize,
    draft_column: usize,
    next_run_column: usize,
    max_concurrency_column: usize,
) -> rusqlite::Result<StoredDefinitionFields> {
    let id = parse_automation_id(row.get(id_column)?, id_column)?;
    let revision = non_negative_u64(row.get(revision_column)?, revision_column)?;
    if revision == 0 {
        return Err(invalid_integer(
            revision_column,
            "invalid automation revision",
        ));
    }
    let draft_json: String = row.get(draft_column)?;
    let draft = stored_draft(&draft_json)?;
    let next_run_at_ms: Option<i64> = row.get(next_run_column)?;
    if let Some(value) = next_run_at_ms {
        checked_stored_timestamp(value, next_run_column)?;
    }
    let stored_max: i64 = row.get(max_concurrency_column)?;
    let max_concurrency = u8::try_from(stored_max)
        .ok()
        .filter(|value| (1..=8).contains(value))
        .ok_or_else(|| {
            invalid_integer(max_concurrency_column, "invalid automation max concurrency")
        })?;
    if max_concurrency != draft.max_concurrency {
        return Err(invalid_integer(
            max_concurrency_column,
            "automation concurrency policy mismatch",
        ));
    }
    Ok(StoredDefinitionFields {
        id,
        revision,
        draft,
        next_run_at_ms,
        max_concurrency: usize::from(max_concurrency),
    })
}

fn due_definitions(
    transaction: &Transaction<'_>,
    account_id: &str,
    now_ms: i64,
    limit: usize,
) -> Result<Vec<(AutomationId, u64, AutomationDraft, i64)>, StoreError> {
    let mut statement = transaction.prepare(
        "SELECT id, revision, draft_json, next_run_at_ms, max_concurrency,
                (SELECT COUNT(*) FROM automation_runs r
                  WHERE r.automation_id = d.id AND r.state IN ('claimed', 'running')
                    AND r.quarantined = 0)
         FROM automation_definitions d
         WHERE account_id = ?1 AND paused = 0 AND deleted_at_ms IS NULL
           AND next_run_at_ms <= ?2
         ORDER BY next_run_at_ms, id",
    )?;
    let candidates = statement
        .query_map(params![account_id, now_ms], |row| {
            let definition = strict_definition_fields(row, 0, 1, 2, 3, 4)?;
            let active: i64 = row.get(5)?;
            Ok((definition, active))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut due = Vec::new();
    for (definition, active) in candidates {
        let active = usize::try_from(active).map_err(|_| StoreError::InvalidState)?;
        if active >= definition.max_concurrency {
            continue;
        }
        let scheduled_for_ms = definition.next_run_at_ms.ok_or(StoreError::InvalidState)?;
        due.push((
            definition.id,
            definition.revision,
            definition.draft,
            scheduled_for_ms,
        ));
        if due.len() == limit {
            break;
        }
    }
    Ok(due)
}

fn claim_queued(
    transaction: &Transaction<'_>,
    account_id: &str,
    now_ms: i64,
    owner: &str,
    lease_expires_at_ms: i64,
    limit: usize,
) -> Result<Vec<RunId>, StoreError> {
    let candidates = {
        let mut statement = transaction.prepare(
            "SELECT r.id, r.state, d.id, d.revision, d.draft_json, d.next_run_at_ms,
                    d.max_concurrency,
                    (SELECT COUNT(*) FROM automation_runs active
                      WHERE active.automation_id = r.automation_id
                        AND active.state IN ('claimed', 'running')
                        AND active.quarantined = 0)
              FROM automation_runs r
              JOIN automation_definitions d
                ON d.id = r.automation_id AND d.account_id = r.account_id
              WHERE r.state IN ('queued', 'reconcile_required')
                AND r.account_id = ?1 AND r.scheduled_for_ms <= ?2
                 AND d.paused = 0 AND d.deleted_at_ms IS NULL
                AND r.quarantined = 0
             ORDER BY CASE r.state WHEN 'reconcile_required' THEN 0 ELSE 1 END,
                      r.scheduled_for_ms, r.id",
        )?;
        statement
            .query_map(params![account_id, now_ms], |row| {
                let run_id = parse_run_id(row.get(0)?, 0)?;
                let state: String = row.get(1)?;
                if !matches!(state.as_str(), "queued" | "reconcile_required") {
                    return Err(invalid_text(1, "invalid claimable run state"));
                }
                let definition = strict_definition_fields(row, 2, 3, 4, 5, 6)?;
                let active: i64 = row.get(7)?;
                Ok((run_id, definition, state, active))
            })?
            .collect::<Result<Vec<_>, _>>()?
    };

    let mut selected_by_definition = HashMap::<String, usize>::new();
    let mut ids = Vec::new();
    for (id, definition, prior_state, active) in candidates {
        let active = usize::try_from(active).map_err(|_| StoreError::InvalidState)?;
        let selected = selected_by_definition
            .entry(definition.id.as_str().to_owned())
            .or_default();
        if active.saturating_add(*selected) >= definition.max_concurrency {
            continue;
        }
        let lease_fence = random_id(transaction, "lease")?;
        let changed = transaction.execute(
            "UPDATE automation_runs SET state = 'claimed', attempt = attempt + 1,
                 lease_owner = ?1, lease_fence = ?2, lease_expires_at_ms = ?3,
                 updated_at_ms = ?4
             WHERE id = ?5 AND account_id = ?8 AND state = ?6 AND attempt < ?7",
            params![
                owner,
                lease_fence,
                lease_expires_at_ms,
                now_ms,
                id.as_str(),
                prior_state,
                i64::from(u32::MAX),
                account_id
            ],
        )?;
        if changed != 1 {
            return Err(StoreError::InvalidState);
        }
        *selected += 1;
        ids.push(id);
        if ids.len() == limit {
            break;
        }
    }
    Ok(ids)
}

fn random_id(transaction: &Transaction<'_>, prefix: &str) -> Result<String, StoreError> {
    let random: String =
        transaction.query_row("SELECT lower(hex(randomblob(16)))", [], |row| row.get(0))?;
    Ok(format!("{prefix}_{random}"))
}

fn validate_page_size(page_size: usize) -> Result<(), StoreError> {
    if (1..=MAX_PAGE_SIZE).contains(&page_size) {
        Ok(())
    } else {
        Err(StoreError::InvalidCursor)
    }
}

fn validate_cursor_scope(service_instance_id: &str, account_id: &str) -> Result<(), StoreError> {
    validate_account_id(account_id)?;
    if service_instance_id.is_empty()
        || service_instance_id.len() > MAX_SERVICE_INSTANCE_ID_BYTES
        || service_instance_id.contains('\0')
    {
        return Err(StoreError::InvalidCursor);
    }
    Ok(())
}

fn definition_cursor(
    service_instance_id: &str,
    account_id: &str,
    account_epoch: u64,
    definition: &AutomationDefinition,
) -> String {
    format!(
        "definitions.v1:{}:{account_epoch}:{}:{}",
        scope_hash_cursor(service_instance_id, account_id),
        definition.created_at_ms,
        definition.id.as_str(),
    )
}

fn parse_definition_cursor(
    value: &str,
    service_instance_id: &str,
    account_id: &str,
    account_epoch: u64,
) -> Result<(i64, AutomationId), StoreError> {
    if value.is_empty() || value.len() > MAX_CURSOR_BYTES {
        return Err(StoreError::InvalidCursor);
    }
    let mut fields = value.split(':');
    let version = fields.next();
    let scope_hash = fields.next();
    let bound_epoch = fields.next().and_then(|value| value.parse::<u64>().ok());
    let created_at_ms = fields.next().and_then(|value| value.parse::<i64>().ok());
    let id = fields
        .next()
        .and_then(|value| AutomationId::parse(value.to_owned()).ok());
    let expected_scope_hash = scope_hash_cursor(service_instance_id, account_id);
    if version != Some("definitions.v1")
        || scope_hash != Some(expected_scope_hash.as_str())
        || bound_epoch != Some(account_epoch)
        || fields.next().is_some()
    {
        return Err(StoreError::InvalidCursor);
    }
    let created_at_ms = created_at_ms.ok_or(StoreError::InvalidCursor)?;
    timestamp(created_at_ms).map_err(|_| StoreError::InvalidCursor)?;
    Ok((created_at_ms, id.ok_or(StoreError::InvalidCursor)?))
}

fn run_cursor(
    service_instance_id: &str,
    account_id: &str,
    account_epoch: u64,
    run: &AutomationRun,
) -> String {
    format!(
        "runs.v1:{}:{account_epoch}:{}:{}:{}",
        scope_hash_cursor(service_instance_id, account_id),
        run.automation_id.as_str(),
        run.created_at_ms,
        run.id.as_str(),
    )
}

fn parse_run_cursor(
    value: &str,
    service_instance_id: &str,
    account_id: &str,
    account_epoch: u64,
    automation_id: &AutomationId,
) -> Result<(i64, RunId), StoreError> {
    if value.is_empty() || value.len() > MAX_CURSOR_BYTES {
        return Err(StoreError::InvalidCursor);
    }
    let mut fields = value.split(':');
    let version = fields.next();
    let scope_hash = fields.next();
    let bound_epoch = fields.next().and_then(|value| value.parse::<u64>().ok());
    let bound_automation_id = fields
        .next()
        .and_then(|value| AutomationId::parse(value.to_owned()).ok());
    let created_at_ms = fields.next().and_then(|value| value.parse::<i64>().ok());
    let id = fields
        .next()
        .and_then(|value| RunId::parse(value.to_owned()).ok());
    let expected_scope_hash = scope_hash_cursor(service_instance_id, account_id);
    if version != Some("runs.v1")
        || scope_hash != Some(expected_scope_hash.as_str())
        || bound_epoch != Some(account_epoch)
        || fields.next().is_some()
        || bound_automation_id.as_ref() != Some(automation_id)
    {
        return Err(StoreError::InvalidCursor);
    }
    let created_at_ms = created_at_ms.ok_or(StoreError::InvalidCursor)?;
    timestamp(created_at_ms).map_err(|_| StoreError::InvalidCursor)?;
    Ok((created_at_ms, id.ok_or(StoreError::InvalidCursor)?))
}

fn scope_hash_cursor(service_instance_id: &str, account_id: &str) -> String {
    domain_hash(
        b"catalyst.automation.page-scope.v1",
        &[service_instance_id.as_bytes(), account_id.as_bytes()],
    )
    .iter()
    .fold(String::with_capacity(64), |mut encoded, byte| {
        write!(&mut encoded, "{byte:02x}").expect("writing to a String cannot fail");
        encoded
    })
}

fn definition_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AutomationDefinition> {
    let fields = strict_definition_fields(row, 0, 1, 4, 3, 5)?;
    let created_at_ms = checked_stored_timestamp(row.get(6)?, 6)?;
    let updated_at_ms = checked_stored_timestamp(row.get(7)?, 7)?;
    let deleted_at_ms: Option<i64> = row.get(8)?;
    if let Some(value) = deleted_at_ms {
        checked_stored_timestamp(value, 8)?;
    }
    Ok(AutomationDefinition {
        id: fields.id,
        account_id: stored_account_id(row.get(9)?, 9)?,
        revision: fields.revision,
        paused: row.get(2)?,
        next_run_at_ms: fields.next_run_at_ms,
        draft: fields.draft,
        created_at_ms,
        updated_at_ms,
        deleted_at_ms,
    })
}

fn non_negative_u64(value: i64, column: usize) -> rusqlite::Result<u64> {
    u64::try_from(value).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            column,
            rusqlite::types::Type::Integer,
            Box::new(error),
        )
    })
}

fn read_run(
    connection: &Connection,
    account_id: &str,
    id: &RunId,
) -> Result<AutomationRun, StoreError> {
    connection
        .query_row(
            "SELECT id, automation_id, execution_intent_id, attempt, state, execution_phase,
                    scheduled_for_ms, lease_owner, lease_fence, lease_expires_at_ms,
                    thread_id, turn_id, error_code, created_at_ms, updated_at_ms,
                    completed_at_ms, definition_revision, execution_draft_json,
                    termination_intent, failure_json, account_id
             FROM automation_runs WHERE id = ?1 AND account_id = ?2 AND quarantined = 0",
            params![id.as_str(), account_id],
            run_from_row,
        )
        .optional()?
        .ok_or(StoreError::NotFound)
}

fn run_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AutomationRun> {
    let state: String = row.get(4)?;
    let state =
        RunState::parse(&state).ok_or_else(|| invalid_text(4, "invalid automation run state"))?;
    let phase: String = row.get(5)?;
    let execution_phase = ExecutionPhase::parse(&phase)
        .ok_or_else(|| invalid_text(5, "invalid automation execution phase"))?;
    let attempt_i64: i64 = row.get(3)?;
    let attempt = u32::try_from(attempt_i64)
        .ok()
        .filter(|attempt| *attempt > 0 || state == RunState::Queued)
        .ok_or_else(|| invalid_integer(3, "invalid automation attempt"))?;
    let lease_owner: Option<String> = row.get(7)?;
    if lease_owner
        .as_deref()
        .is_some_and(|value| !valid_lease_owner(value))
    {
        return Err(invalid_text(7, "invalid automation lease owner"));
    }
    let lease_fence: Option<String> = row.get(8)?;
    if lease_fence
        .as_deref()
        .is_some_and(|value| !valid_lease_fence(value))
    {
        return Err(invalid_text(8, "invalid automation lease fence"));
    }
    let thread_id: Option<String> = row.get(10)?;
    if thread_id
        .as_deref()
        .is_some_and(|value| !valid_native_id(value))
    {
        return Err(invalid_text(10, "invalid native thread id"));
    }
    let turn_id: Option<String> = row.get(11)?;
    if turn_id
        .as_deref()
        .is_some_and(|value| !valid_native_id(value))
    {
        return Err(invalid_text(11, "invalid native turn id"));
    }
    let error_code: Option<String> = row.get(12)?;
    if error_code
        .as_deref()
        .is_some_and(|value| !valid_error_code(value))
    {
        return Err(invalid_text(12, "invalid automation error code"));
    }
    let scheduled_for_ms = checked_stored_timestamp(row.get(6)?, 6)?;
    let lease_expires_at_ms: Option<i64> = row.get(9)?;
    if let Some(value) = lease_expires_at_ms {
        checked_stored_timestamp(value, 9)?;
    }
    let created_at_ms = checked_stored_timestamp(row.get(13)?, 13)?;
    let updated_at_ms = checked_stored_timestamp(row.get(14)?, 14)?;
    let completed_at_ms: Option<i64> = row.get(15)?;
    if let Some(value) = completed_at_ms {
        checked_stored_timestamp(value, 15)?;
    }
    let definition_revision = non_negative_u64(row.get(16)?, 16)?;
    if definition_revision == 0 {
        return Err(invalid_integer(16, "invalid execution definition revision"));
    }
    let execution_draft_json: String = row.get(17)?;
    let execution_draft = stored_draft(&execution_draft_json)?;
    let termination_intent = row
        .get::<_, Option<String>>(18)?
        .map(|value| parse_termination_intent(&value))
        .transpose()?;
    let failure = row
        .get::<_, Option<String>>(19)?
        .map(|value| stored_failure_snapshot(&value, 19))
        .transpose()?;
    if failure.as_ref().map(|value| value.code.as_str()) != error_code.as_deref() {
        return Err(invalid_text(
            19,
            "automation failure snapshot does not match error code",
        ));
    }
    validate_run_shape(
        state,
        execution_phase,
        &lease_owner,
        &lease_fence,
        lease_expires_at_ms,
        &thread_id,
        &turn_id,
    )?;
    Ok(AutomationRun {
        id: parse_run_id(row.get(0)?, 0)?,
        automation_id: parse_automation_id(row.get(1)?, 1)?,
        account_id: stored_account_id(row.get(20)?, 20)?,
        execution_intent_id: parse_execution_intent_id(row.get(2)?, 2)?,
        definition_revision,
        execution_draft,
        attempt,
        state,
        execution_phase,
        scheduled_for_ms,
        lease_owner,
        lease_fence,
        lease_expires_at_ms,
        thread_id,
        turn_id,
        error_code,
        failure,
        termination_intent,
        created_at_ms,
        updated_at_ms,
        completed_at_ms,
    })
}

fn stored_failure_snapshot(value: &str, column: usize) -> rusqlite::Result<StoredFailureSnapshot> {
    if value.len() > 512 {
        return Err(invalid_text(
            column,
            "automation failure snapshot is too large",
        ));
    }
    let snapshot: StoredFailureSnapshot = serde_json::from_str(value)
        .map_err(|_| invalid_text(column, "invalid automation failure snapshot"))?;
    if snapshot.version != 1
        || !valid_error_code(&snapshot.code)
        || checked_stored_failure_timestamp(snapshot.occurred_at_ms, column).is_err()
    {
        return Err(invalid_text(column, "invalid automation failure snapshot"));
    }
    Ok(snapshot)
}

fn invalid_text(column: usize, message: &'static str) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(column, rusqlite::types::Type::Text, message.into())
}

fn invalid_integer(column: usize, message: &'static str) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        column,
        rusqlite::types::Type::Integer,
        message.into(),
    )
}

fn parse_automation_id(value: String, column: usize) -> rusqlite::Result<AutomationId> {
    AutomationId::parse(value).map_err(|_| invalid_text(column, "invalid automation id"))
}

fn parse_run_id(value: String, column: usize) -> rusqlite::Result<RunId> {
    RunId::parse(value).map_err(|_| invalid_text(column, "invalid automation run id"))
}

fn parse_execution_intent_id(value: String, column: usize) -> rusqlite::Result<ExecutionIntentId> {
    ExecutionIntentId::parse(value).map_err(|_| invalid_text(column, "invalid execution intent id"))
}

fn stored_account_id(value: String, column: usize) -> rusqlite::Result<String> {
    if valid_account_id(&value) {
        Ok(value)
    } else {
        Err(invalid_text(column, "invalid product account id"))
    }
}

fn checked_stored_timestamp(value: i64, column: usize) -> rusqlite::Result<i64> {
    DateTime::from_timestamp_millis(value)
        .map(|_| value)
        .ok_or_else(|| invalid_integer(column, "invalid timestamp"))
}

fn checked_stored_failure_timestamp(value: i64, column: usize) -> rusqlite::Result<i64> {
    (0..=MAX_PUBLIC_TIMESTAMP_MS)
        .contains(&value)
        .then_some(value)
        .ok_or_else(|| invalid_integer(column, "invalid failure timestamp"))
}

fn validate_failure_timestamp(value: i64) -> Result<(), StoreError> {
    if (0..=MAX_PUBLIC_TIMESTAMP_MS).contains(&value) {
        Ok(())
    } else {
        Err(StoreError::InvalidTimestamp)
    }
}

#[allow(clippy::too_many_arguments)]
fn validate_run_shape(
    state: RunState,
    phase: ExecutionPhase,
    lease_owner: &Option<String>,
    lease_fence: &Option<String>,
    lease_expires_at_ms: Option<i64>,
    thread_id: &Option<String>,
    turn_id: &Option<String>,
) -> rusqlite::Result<()> {
    let leased = lease_owner.is_some() && lease_fence.is_some() && lease_expires_at_ms.is_some();
    let unleased = lease_owner.is_none() && lease_fence.is_none() && lease_expires_at_ms.is_none();
    let lease_shape_valid = match state {
        RunState::Claimed | RunState::Running => leased,
        RunState::Queued
        | RunState::ReconcileRequired
        | RunState::Completed
        | RunState::Failed
        | RunState::Interrupted
        | RunState::AttentionRequired => unleased,
    };
    let identity_shape_valid = match phase {
        ExecutionPhase::Ready | ExecutionPhase::ThreadStartRequested => {
            thread_id.is_none() && turn_id.is_none()
        }
        ExecutionPhase::ThreadCreated | ExecutionPhase::TurnStartRequested => {
            thread_id.is_some() && turn_id.is_none()
        }
        ExecutionPhase::Running => thread_id.is_some() && turn_id.is_some(),
    };
    let state_phase_valid = match state {
        RunState::Queued => phase == ExecutionPhase::Ready,
        RunState::Running => phase == ExecutionPhase::Running,
        RunState::ReconcileRequired => phase != ExecutionPhase::Ready,
        _ => true,
    };
    if lease_shape_valid && identity_shape_valid && state_phase_valid {
        Ok(())
    } else {
        Err(invalid_text(4, "invalid automation run shape"))
    }
}

fn json_sql_error(error: serde_json::Error) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
}

fn stored_draft(value: &str) -> rusqlite::Result<AutomationDraft> {
    let draft: AutomationDraft = serde_json::from_str(value).map_err(json_sql_error)?;
    draft
        .validate()
        .map(|validated| validated.into_draft())
        .map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                0,
                rusqlite::types::Type::Text,
                Box::new(error),
            )
        })
}

fn valid_lease_owner(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
}

fn valid_account_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_ACCOUNT_ID_BYTES
        && value.trim() == value
        && !value.chars().any(char::is_control)
}

fn validate_account_id(value: &str) -> Result<(), StoreError> {
    if valid_account_id(value) {
        Ok(())
    } else {
        Err(StoreError::InvalidAccount)
    }
}

fn validate_mutation_request_id(value: &str) -> Result<(), StoreError> {
    if !value.is_empty()
        && value.len() <= MAX_MUTATION_REQUEST_ID_BYTES
        && value.trim() == value
        && !value.chars().any(char::is_control)
    {
        Ok(())
    } else {
        Err(StoreError::InvalidMutation)
    }
}

fn valid_mutation_delivery_recovery_id(value: &str) -> bool {
    value.len() == "delivery_".len() + 32
        && value.starts_with("delivery_")
        && value["delivery_".len()..]
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn valid_definition_mutation_operation(value: &str) -> bool {
    matches!(value, "create" | "update" | "pause" | "resume" | "delete")
}

fn stored_origin_epoch(value: u64) -> Result<i64, StoreError> {
    i64::try_from(value).map_err(|_| StoreError::InvalidMutation)
}

fn valid_lease_fence(value: &str) -> bool {
    value.len() == "lease_".len() + 32
        && value.starts_with("lease_")
        && value["lease_".len()..]
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn valid_native_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | ':'))
}

fn valid_error_code(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_')
}

fn termination_intent_text(intent: RunTerminationIntent) -> &'static str {
    match intent {
        RunTerminationIntent::Timeout => "timeout",
        RunTerminationIntent::Cancel => "cancel",
        RunTerminationIntent::Attention => "attention",
    }
}

fn parse_termination_intent(value: &str) -> rusqlite::Result<RunTerminationIntent> {
    match value {
        "timeout" => Ok(RunTerminationIntent::Timeout),
        "cancel" => Ok(RunTerminationIntent::Cancel),
        "attention" => Ok(RunTerminationIntent::Attention),
        _ => Err(invalid_text(18, "invalid termination intent")),
    }
}

fn validate_guard(guard: &RunLeaseGuard) -> Result<(), StoreError> {
    if guard.attempt == 0
        || !valid_lease_owner(&guard.lease_owner)
        || !valid_lease_fence(&guard.lease_fence)
    {
        return Err(StoreError::InvalidMutation);
    }
    Ok(())
}

fn checked_lease_expiry(now_ms: i64, lease_ms: i64) -> Result<i64, StoreError> {
    timestamp(now_ms)?;
    if lease_ms <= 0 {
        return Err(StoreError::InvalidMutation);
    }
    let expires_at_ms = now_ms
        .checked_add(lease_ms)
        .ok_or(StoreError::InvalidTimestamp)?;
    timestamp(expires_at_ms)?;
    Ok(expires_at_ms)
}

fn require_guarded_change(changed: usize) -> Result<(), StoreError> {
    if changed == 1 {
        Ok(())
    } else {
        Err(StoreError::LeaseLost)
    }
}

#[derive(Debug, Error)]
pub enum StoreError {
    #[error("pre-migration backup failed")]
    Migration(#[from] migration_support::MigrationError),
    #[error("automation_not_found")]
    NotFound,
    #[error("automation_invalid_product_account")]
    InvalidAccount,
    #[error("automation_owner_conflict")]
    OwnerConflict,
    #[error("automation_revision_conflict")]
    RevisionConflict { current: u64 },
    #[error("automation_revision_exhausted")]
    RevisionExhausted,
    #[error("automation_mutation_receipt_missing")]
    MutationReceiptMissing,
    #[error("automation_mutation_receipt_conflict")]
    MutationReceiptConflict,
    #[error("automation_mutation_receipt_superseded")]
    MutationReceiptSuperseded {
        committed_revision: u64,
        current_revision: u64,
    },
    #[error("automation_mutation_delivery_pending")]
    MutationDeliveryPending,
    #[error("automation_invalid_state")]
    InvalidState,
    #[error("automation_invalid_mutation")]
    InvalidMutation,
    #[error("automation_cursor_invalid")]
    InvalidCursor,
    #[error("automation_lease_lost")]
    LeaseLost,
    #[error("automation_unsafe_error_code")]
    UnsafeErrorCode,
    #[error("automation_invalid_timestamp")]
    InvalidTimestamp,
    #[error("automation_schedule_has_no_future_occurrence")]
    NoFutureOccurrence,
    #[error("automation_schema_too_new")]
    SchemaTooNew(i64),
    #[error(transparent)]
    Validation(#[from] ValidationError),
    #[error("automation_store_unavailable")]
    Sqlite(#[from] rusqlite::Error),
    #[error("automation_store_corrupt")]
    Json(#[from] serde_json::Error),
}

#[cfg(test)]
mod failure_snapshot_bound_tests {
    use super::*;

    #[test]
    fn stored_failure_snapshot_uses_the_public_timestamp_bound() {
        assert!(checked_stored_failure_timestamp(MAX_PUBLIC_TIMESTAMP_MS, 0).is_ok());
        assert!(checked_stored_failure_timestamp(MAX_PUBLIC_TIMESTAMP_MS + 1, 0).is_err());
        let invalid = format!(
            r#"{{"version":1,"code":"failed","occurredAtMs":{}}}"#,
            MAX_PUBLIC_TIMESTAMP_MS + 1
        );
        assert!(stored_failure_snapshot(&invalid, 0).is_err());
    }
}

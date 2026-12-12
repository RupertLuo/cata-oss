use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use catalyst_codex_runtime_client::{
    MAX_USAGE_BATCH_BYTES, MAX_USAGE_EVENTS_PER_BATCH, UsageClientPlatform, UsageEvent,
    UsageSubmitResponse,
};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use thiserror::Error;

use crate::{ModelUsageEventDraft, UsageClientPlatform as DraftPlatform, generate_installation_id};

use super::codec::{
    batch_bytes, from_i64, platform_name, row_event, to_i64, to_i64_opt, uuid_like, validate_event,
};
use super::{policy, schema};

const LOCAL_EVENT_INVALID: &str = "event_invalid";
const LOCAL_EVENT_TOO_LARGE: &str = "event_too_large";
static OPEN_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct UsageOutboxLimits {
    pub max_queue_bytes: u64,
    pub retention_seconds: i64,
    pub max_dead_letters: u64,
}

impl Default for UsageOutboxLimits {
    fn default() -> Self {
        Self {
            max_queue_bytes: policy::DEFAULT_MAX_QUEUE_BYTES,
            retention_seconds: policy::DEFAULT_RETENTION_SECONDS,
            max_dead_letters: policy::DEFAULT_MAX_QUARANTINED_EVENTS,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EnqueueOutcome {
    Inserted,
    Duplicate,
    DeadLettered,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UsageBatch {
    pub events: Vec<UsageEvent>,
}

pub struct UsageOutbox {
    connection: Mutex<Connection>,
    path: PathBuf,
    installation_id: String,
    limits: UsageOutboxLimits,
    enabled: AtomicBool,
}

impl std::fmt::Debug for UsageOutbox {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("UsageOutbox")
            .field("installation_id", &self.installation_id)
            .field("limits", &self.limits)
            .finish_non_exhaustive()
    }
}

impl UsageOutbox {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, UsageOutboxError> {
        Self::open_with_limits(path, UsageOutboxLimits::default())
    }

    pub fn open_with_limits(
        path: impl AsRef<Path>,
        limits: UsageOutboxLimits,
    ) -> Result<Self, UsageOutboxError> {
        let _open = lock(&OPEN_LOCK);
        if limits.max_queue_bytes == 0
            || limits.retention_seconds <= 0
            || limits.max_dead_letters == 0
        {
            return Err(UsageOutboxError::InvalidData);
        }
        let path = path.as_ref().to_path_buf();
        recover_quarantined_path(&path)?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let data_root = path.parent().unwrap_or(&path);
        if path.exists() {
            // A valid future extension may fail this binary's integrity check; reject its marker first.
            if let Ok(version) = migration_support::envelope::read_schema_version_for_open(&path) {
                if version > schema::SCHEMA_VERSION {
                    return Err(UsageOutboxError::SchemaTooNew(version));
                }
            }
            if !matches!(
                migration_support::envelope::check_integrity(data_root, &path),
                migration_support::envelope::IntegrityCheckResult::Ok
            ) {
                return Err(migration_support::MigrationError::IntegrityCheckFailed.into());
            }
        }

        let mut connection = Connection::open(&path)?;
        connection.busy_timeout(std::time::Duration::from_secs(5))?;
        connection.pragma_update(None, "foreign_keys", "ON")?;
        if schema::needs_migration(&connection)?
            && migration_support::envelope::has_user_schema(&connection)?
        {
            migration_support::envelope::require_backup(data_root, &path)?;
        }
        // Schema, historical row backfill and persistent identity commit together.
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        schema::initialize(&transaction)?;
        let candidate = transaction
            .query_row(
                "SELECT value FROM usage_metadata WHERE key = 'installation_id'",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .map(Ok)
            .unwrap_or_else(generate_installation_id)?;
        transaction.execute(
            "INSERT OR IGNORE INTO usage_metadata(key, value) VALUES ('installation_id', ?1)",
            [&candidate],
        )?;
        let installation_id = transaction.query_row(
            "SELECT value FROM usage_metadata WHERE key = 'installation_id'",
            [],
            |row| row.get::<_, String>(0),
        )?;
        if !uuid_like(&installation_id) {
            return Err(UsageOutboxError::InvalidData);
        }
        transaction.commit()?;
        connection.pragma_update(None, "journal_mode", "WAL")?;
        migration_support::envelope::try_update_manifest(
            data_root,
            "model-usage",
            schema::SCHEMA_VERSION,
            migration_support::manifest::DatabaseState::Ready,
        );
        Ok(Self {
            connection: Mutex::new(connection),
            path,
            installation_id,
            limits,
            enabled: AtomicBool::new(true),
        })
    }

    pub fn installation_id(&self) -> &str {
        &self.installation_id
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::Acquire)
    }

    pub fn deactivate(&self) {
        self.enabled.store(false, Ordering::Release);
    }

    pub fn activate_session(&self, user_id: &str, device_id: &str) -> Result<(), UsageOutboxError> {
        if user_id.is_empty() || device_id.is_empty() {
            return Err(UsageOutboxError::InvalidData);
        }
        self.deactivate();
        let binding = policy::session_binding(&self.installation_id, user_id, device_id);
        let mut connection = lock(&self.connection);
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = transaction
            .query_row(
                "SELECT value FROM usage_metadata WHERE key = 'session_binding'",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        if current.as_deref() != Some(binding.as_str()) {
            transaction.execute(
                "INSERT OR REPLACE INTO usage_metadata(key, value)
                 VALUES ('session_binding', ?1)",
                [&binding],
            )?;
        }
        transaction.commit()?;
        clear_quarantine_marker(&self.path)?;
        self.enabled.store(true, Ordering::Release);
        Ok(())
    }

    pub fn disable_and_quarantine(&self) -> Result<(), UsageOutboxError> {
        self.deactivate();
        Self::mark_path_quarantined(&self.path)
    }

    pub fn mark_path_quarantined(path: impl AsRef<Path>) -> Result<(), UsageOutboxError> {
        let marker = quarantine_marker(path.as_ref());
        if let Some(parent) = marker.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(marker, b"discard")?;
        Ok(())
    }

    #[doc(hidden)]
    pub fn quarantine_marker_exists(path: impl AsRef<Path>) -> bool {
        quarantine_marker(path.as_ref()).is_file()
    }

    pub fn enqueue_draft(
        &self,
        draft: ModelUsageEventDraft,
        now: i64,
    ) -> Result<EnqueueOutcome, UsageOutboxError> {
        let event_id = draft.event_id.ok_or(UsageOutboxError::InvalidData)?;
        self.enqueue_event(
            UsageEvent {
                schema_version: 3,
                event_id,
                occurred_at: draft.occurred_at,
                installation_id: self.installation_id.clone(),
                client_platform: match draft.client_platform {
                    DraftPlatform::WindowsX64 => UsageClientPlatform::WindowsX64,
                    DraftPlatform::MacosArm64 => UsageClientPlatform::MacosArm64,
                },
                desktop_version: draft.desktop_version,
                provider_id: draft.provider_id,
                requested_model_id: draft.requested_model_id,
                effective_model_id: draft.effective_model_id,
                input_tokens: draft.input_tokens,
                cached_input_tokens: draft.cached_input_tokens,
                uncached_input_tokens: draft.uncached_input_tokens,
                output_tokens: draft.output_tokens,
                reasoning_output_tokens: draft.reasoning_output_tokens,
                call_count: Some(draft.shape.call_count),
                max_call_input_tokens: Some(draft.shape.max_call_input_tokens),
                max_active_context_tokens: Some(draft.shape.max_active_context_tokens),
                cache_reset_count: Some(draft.shape.cache_reset_count),
                max_call_gap_ms: Some(draft.shape.max_call_gap_ms),
                cache_detail_available: Some(draft.cache_detail_available),
                reasoning_detail_available: Some(draft.reasoning_detail_available),
            },
            now,
        )
    }

    pub fn enqueue_event(
        &self,
        mut event: UsageEvent,
        now: i64,
    ) -> Result<EnqueueOutcome, UsageOutboxError> {
        self.require_enabled()?;
        event.installation_id.clone_from(&self.installation_id);
        if !uuid_like(&event.event_id) {
            return Err(UsageOutboxError::InvalidData);
        }
        if batch_bytes(std::slice::from_ref(&event))? > MAX_USAGE_BATCH_BYTES {
            self.record_local_rejection(&event, LOCAL_EVENT_TOO_LARGE, now)?;
            return Ok(EnqueueOutcome::DeadLettered);
        }
        if validate_event(&event).is_err() {
            self.record_local_rejection(&event, LOCAL_EVENT_INVALID, now)?;
            return Ok(EnqueueOutcome::DeadLettered);
        }
        let payload_bytes = i64::try_from(serde_json::to_vec(&event)?.len())
            .map_err(|_| UsageOutboxError::InvalidData)?;
        let mut connection = lock(&self.connection);
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let binding = active_binding(&transaction)?;
        cleanup_transaction(&transaction, now, self.limits.retention_seconds)?;
        let inserted = transaction.execute(
            "INSERT OR IGNORE INTO usage_events(
                event_id, session_binding, schema_version, occurred_at, installation_id, client_platform,
                desktop_version, provider_id, requested_model_id, effective_model_id,
                input_tokens, cached_input_tokens, uncached_input_tokens, output_tokens,
                reasoning_output_tokens, call_count, max_call_input_tokens,
                max_active_context_tokens, cache_reset_count, max_call_gap_ms,
                cache_detail_available, reasoning_detail_available,
                created_at, payload_bytes
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15,
                       ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24)",
            params![
                event.event_id,
                binding,
                event.schema_version,
                event.occurred_at,
                event.installation_id,
                platform_name(event.client_platform),
                event.desktop_version,
                event.provider_id,
                event.requested_model_id,
                event.effective_model_id,
                to_i64(event.input_tokens)?,
                to_i64(event.cached_input_tokens)?,
                to_i64(event.uncached_input_tokens)?,
                to_i64(event.output_tokens)?,
                to_i64(event.reasoning_output_tokens)?,
                to_i64_opt(event.call_count)?,
                to_i64_opt(event.max_call_input_tokens)?,
                to_i64_opt(event.max_active_context_tokens)?,
                to_i64_opt(event.cache_reset_count)?,
                to_i64_opt(event.max_call_gap_ms)?,
                event.cache_detail_available.map(i64::from),
                event.reasoning_detail_available.map(i64::from),
                now,
                payload_bytes,
            ],
        )?;
        enforce_size_cap(&transaction, self.limits.max_queue_bytes)?;
        transaction.commit()?;
        Ok(if inserted == 1 {
            EnqueueOutcome::Inserted
        } else {
            EnqueueOutcome::Duplicate
        })
    }

    pub fn ready_batch(&self, now: i64) -> Result<Option<UsageBatch>, UsageOutboxError> {
        self.require_enabled()?;
        let mut connection = lock(&self.connection);
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let binding = active_binding(&transaction)?;
        let mut events = Vec::new();
        let mut oversized = Vec::new();
        {
            let mut statement = transaction.prepare(
                "SELECT event_id, schema_version, occurred_at, installation_id, client_platform,
                        desktop_version, provider_id, requested_model_id, effective_model_id,
                        input_tokens, cached_input_tokens, uncached_input_tokens, output_tokens,
                        reasoning_output_tokens, call_count, max_call_input_tokens,
                        max_active_context_tokens, cache_reset_count, max_call_gap_ms,
                        cache_detail_available, reasoning_detail_available
                 FROM usage_events WHERE session_binding = ?1 AND next_attempt_at <= ?2
                 ORDER BY created_at, event_id LIMIT ?3",
            )?;
            let rows = statement.query_map(
                params![binding, now, MAX_USAGE_EVENTS_PER_BATCH as i64],
                row_event,
            )?;
            for row in rows {
                let event = row?;
                if batch_bytes(std::slice::from_ref(&event))? > MAX_USAGE_BATCH_BYTES {
                    oversized.push(event.event_id);
                    continue;
                }
                let mut candidate = events.clone();
                candidate.push(event.clone());
                if batch_bytes(&candidate)? > MAX_USAGE_BATCH_BYTES {
                    break;
                }
                events.push(event);
            }
        }
        for event_id in oversized {
            quarantine_pending_event(
                &transaction,
                &event_id,
                &binding,
                LOCAL_EVENT_TOO_LARGE,
                now,
            )?;
            transaction.execute(
                "DELETE FROM usage_events WHERE event_id = ?1 AND session_binding = ?2",
                params![event_id, binding],
            )?;
        }
        enforce_dead_letter_cap(&transaction, self.limits.max_dead_letters)?;
        transaction.commit()?;
        if events.is_empty() {
            Ok(None)
        } else {
            Ok(Some(UsageBatch { events }))
        }
    }

    pub fn apply_response(
        &self,
        batch: &UsageBatch,
        response: &UsageSubmitResponse,
        now: i64,
    ) -> Result<(), UsageOutboxError> {
        self.require_enabled()?;
        let expected = batch
            .events
            .iter()
            .map(|event| event.event_id.as_str())
            .collect::<BTreeSet<_>>();
        let mut actual = BTreeSet::new();
        for event_id in response.accepted.iter().chain(&response.duplicate).chain(
            response
                .rejected
                .iter()
                .map(|rejection| &rejection.event_id),
        ) {
            if !actual.insert(event_id.as_str()) || !expected.contains(event_id.as_str()) {
                return Err(UsageOutboxError::InvalidData);
            }
        }
        if actual != expected {
            return Err(UsageOutboxError::InvalidData);
        }
        if response
            .rejected
            .iter()
            .any(|rejection| !policy::stable_rejection_code(&rejection.code))
        {
            return Err(UsageOutboxError::InvalidData);
        }
        let mut connection = lock(&self.connection);
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let binding = active_binding(&transaction)?;
        for event_id in response.accepted.iter().chain(&response.duplicate) {
            transaction.execute(
                "DELETE FROM usage_events WHERE event_id = ?1 AND session_binding = ?2",
                params![event_id, binding],
            )?;
        }
        for rejection in &response.rejected {
            quarantine_pending_event(
                &transaction,
                &rejection.event_id,
                &binding,
                &rejection.code,
                now,
            )?;
            transaction.execute(
                "DELETE FROM usage_events WHERE event_id = ?1 AND session_binding = ?2",
                params![rejection.event_id, binding],
            )?;
        }
        enforce_dead_letter_cap(&transaction, self.limits.max_dead_letters)?;
        transaction.commit()?;
        Ok(())
    }

    pub fn mark_retry(&self, batch: &UsageBatch, now: i64) -> Result<(), UsageOutboxError> {
        self.require_enabled()?;
        let mut connection = lock(&self.connection);
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let binding = active_binding(&transaction)?;
        for event in &batch.events {
            let attempts = transaction
                .query_row(
                    "SELECT attempt_count FROM usage_events
                     WHERE event_id = ?1 AND session_binding = ?2",
                    params![event.event_id, binding],
                    |row| row.get::<_, i64>(0),
                )
                .optional()?
                .unwrap_or(0)
                .saturating_add(1);
            let delay = policy::retry_delay(attempts);
            transaction.execute(
                "UPDATE usage_events SET attempt_count = ?2, next_attempt_at = ?3
                 WHERE event_id = ?1 AND session_binding = ?4",
                params![event.event_id, attempts, now.saturating_add(delay), binding],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn cleanup(&self, now: i64) -> Result<(), UsageOutboxError> {
        self.require_enabled()?;
        let mut connection = lock(&self.connection);
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        cleanup_transaction(&transaction, now, self.limits.retention_seconds)?;
        enforce_dead_letter_cap(&transaction, self.limits.max_dead_letters)?;
        transaction.commit()?;
        Ok(())
    }

    pub fn clear_session(&self) -> Result<(), UsageOutboxError> {
        self.deactivate();
        let mut connection = lock(&self.connection);
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute(
            "DELETE FROM usage_metadata WHERE key = 'session_binding'",
            [],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn pending_count(&self) -> Result<u64, UsageOutboxError> {
        let connection = lock(&self.connection);
        let binding = active_binding(&connection)?;
        let count = connection.query_row(
            "SELECT COUNT(*) FROM usage_events WHERE session_binding = ?1",
            [binding],
            |row| row.get::<_, i64>(0),
        )?;
        from_i64(count)
    }

    pub fn dead_letter_count(&self) -> Result<u64, UsageOutboxError> {
        scalar_count(&lock(&self.connection), "usage_quarantine")
    }

    pub fn contains(&self, event_id: &str) -> Result<bool, UsageOutboxError> {
        let connection = lock(&self.connection);
        let binding = active_binding(&connection)?;
        Ok(connection
            .query_row(
                "SELECT 1 FROM usage_events WHERE event_id = ?1 AND session_binding = ?2",
                params![event_id, binding],
                |_| Ok(()),
            )
            .optional()?
            .is_some())
    }

    pub fn journal_mode(&self) -> Result<String, UsageOutboxError> {
        Ok(lock(&self.connection).query_row("PRAGMA journal_mode", [], |row| row.get(0))?)
    }

    #[doc(hidden)]
    pub fn set_busy_timeout(&self, duration: std::time::Duration) -> Result<(), UsageOutboxError> {
        lock(&self.connection).busy_timeout(duration)?;
        Ok(())
    }

    pub fn dead_letter_contains(&self, event_id: &str) -> Result<bool, UsageOutboxError> {
        Ok(lock(&self.connection)
            .query_row(
                "SELECT 1 FROM usage_quarantine WHERE event_id = ?1",
                [event_id],
                |_| Ok(()),
            )
            .optional()?
            .is_some())
    }

    #[doc(hidden)]
    pub fn quarantined_event(
        &self,
        event_id: &str,
    ) -> Result<Option<UsageEvent>, UsageOutboxError> {
        let connection = lock(&self.connection);
        let mut statement = connection.prepare(
            "SELECT event_id, schema_version, occurred_at, installation_id, client_platform,
                    desktop_version, provider_id, requested_model_id, effective_model_id,
                    input_tokens, cached_input_tokens, uncached_input_tokens, output_tokens,
                    reasoning_output_tokens, call_count, max_call_input_tokens,
                    max_active_context_tokens, cache_reset_count, max_call_gap_ms,
                    cache_detail_available, reasoning_detail_available
             FROM usage_quarantine WHERE event_id = ?1",
        )?;
        Ok(statement.query_row([event_id], row_event).optional()?)
    }

    fn record_local_rejection(
        &self,
        event: &UsageEvent,
        code: &str,
        now: i64,
    ) -> Result<(), UsageOutboxError> {
        let mut connection = lock(&self.connection);
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let binding = active_binding(&transaction)?;
        cleanup_transaction(&transaction, now, self.limits.retention_seconds)?;
        insert_quarantined_event(&transaction, event, &binding, code, now)?;
        enforce_dead_letter_cap(&transaction, self.limits.max_dead_letters)?;
        transaction.commit()?;
        Ok(())
    }

    fn require_enabled(&self) -> Result<(), UsageOutboxError> {
        if self.is_enabled() {
            Ok(())
        } else {
            Err(UsageOutboxError::Disabled)
        }
    }
}

fn cleanup_transaction(
    transaction: &Transaction<'_>,
    now: i64,
    retention_seconds: i64,
) -> rusqlite::Result<()> {
    transaction.execute(
        "DELETE FROM usage_events WHERE created_at < ?1",
        [now.saturating_sub(retention_seconds)],
    )?;
    transaction.execute(
        "DELETE FROM usage_quarantine WHERE recorded_at < ?1",
        [now.saturating_sub(retention_seconds)],
    )?;
    Ok(())
}

fn insert_quarantined_event(
    transaction: &Transaction<'_>,
    event: &UsageEvent,
    binding: &str,
    code: &str,
    now: i64,
) -> Result<(), UsageOutboxError> {
    if !uuid_like(&event.event_id) || !policy::stable_rejection_code(code) {
        return Err(UsageOutboxError::InvalidData);
    }
    transaction.execute(
        "INSERT OR REPLACE INTO usage_quarantine(
            event_id, session_binding, schema_version, occurred_at, installation_id,
            client_platform, desktop_version, provider_id, requested_model_id,
            effective_model_id, input_tokens, cached_input_tokens, uncached_input_tokens,
            output_tokens, reasoning_output_tokens, call_count, max_call_input_tokens,
            max_active_context_tokens, cache_reset_count, max_call_gap_ms,
            cache_detail_available, reasoning_detail_available, code, recorded_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
                   ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24)",
        params![
            event.event_id,
            binding,
            event.schema_version,
            event.occurred_at,
            event.installation_id,
            platform_name(event.client_platform),
            event.desktop_version,
            event.provider_id,
            event.requested_model_id,
            event.effective_model_id,
            to_i64(event.input_tokens)?,
            to_i64(event.cached_input_tokens)?,
            to_i64(event.uncached_input_tokens)?,
            to_i64(event.output_tokens)?,
            to_i64(event.reasoning_output_tokens)?,
            to_i64_opt(event.call_count)?,
            to_i64_opt(event.max_call_input_tokens)?,
            to_i64_opt(event.max_active_context_tokens)?,
            to_i64_opt(event.cache_reset_count)?,
            to_i64_opt(event.max_call_gap_ms)?,
            event.cache_detail_available.map(i64::from),
            event.reasoning_detail_available.map(i64::from),
            code,
            now,
        ],
    )?;
    Ok(())
}

fn quarantine_pending_event(
    transaction: &Transaction<'_>,
    event_id: &str,
    binding: &str,
    code: &str,
    now: i64,
) -> Result<(), UsageOutboxError> {
    if !uuid_like(event_id) || !policy::stable_rejection_code(code) {
        return Err(UsageOutboxError::InvalidData);
    }
    let inserted = transaction.execute(
        "INSERT OR REPLACE INTO usage_quarantine(
            event_id, session_binding, schema_version, occurred_at, installation_id,
            client_platform, desktop_version, provider_id, requested_model_id,
            effective_model_id, input_tokens, cached_input_tokens, uncached_input_tokens,
            output_tokens, reasoning_output_tokens, call_count, max_call_input_tokens,
            max_active_context_tokens, cache_reset_count, max_call_gap_ms,
            cache_detail_available, reasoning_detail_available, code, recorded_at
         ) SELECT event_id, session_binding, schema_version, occurred_at, installation_id,
            client_platform, desktop_version, provider_id, requested_model_id,
            effective_model_id, input_tokens, cached_input_tokens, uncached_input_tokens,
            output_tokens, reasoning_output_tokens, call_count, max_call_input_tokens,
            max_active_context_tokens, cache_reset_count, max_call_gap_ms,
            cache_detail_available, reasoning_detail_available, ?3, ?4
           FROM usage_events WHERE event_id = ?1 AND session_binding = ?2",
        params![event_id, binding, code, now],
    )?;
    if inserted != 1 {
        return Err(UsageOutboxError::InvalidData);
    }
    Ok(())
}

fn enforce_dead_letter_cap(
    transaction: &Transaction<'_>,
    maximum: u64,
) -> Result<(), UsageOutboxError> {
    let count = scalar_count(transaction, "usage_quarantine")?;
    if count > maximum {
        transaction.execute(
            "DELETE FROM usage_quarantine WHERE event_id IN (
                SELECT event_id FROM usage_quarantine
                ORDER BY recorded_at, event_id LIMIT ?1
             )",
            [to_i64(count - maximum)?],
        )?;
    }
    Ok(())
}

fn enforce_size_cap(transaction: &Transaction<'_>, cap: u64) -> Result<(), UsageOutboxError> {
    let mut total = from_i64(transaction.query_row(
        "SELECT COALESCE(SUM(payload_bytes), 0) FROM usage_events",
        [],
        |row| row.get(0),
    )?)?;
    while total > cap {
        let oldest = transaction
            .query_row(
                "SELECT event_id, payload_bytes FROM usage_events
                 ORDER BY created_at, event_id LIMIT 1",
                [],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
            )
            .optional()?;
        let Some((event_id, bytes)) = oldest else {
            break;
        };
        transaction.execute("DELETE FROM usage_events WHERE event_id = ?1", [&event_id])?;
        tracing::warn!(
            code = "usage_capacity_eviction",
            "model usage event evicted"
        );
        total = total.saturating_sub(from_i64(bytes)?);
    }
    Ok(())
}

fn scalar_count(connection: &Connection, table: &str) -> Result<u64, UsageOutboxError> {
    let sql = match table {
        "usage_events" => "SELECT COUNT(*) FROM usage_events",
        "usage_quarantine" => "SELECT COUNT(*) FROM usage_quarantine",
        _ => return Err(UsageOutboxError::InvalidData),
    };
    from_i64(connection.query_row(sql, [], |row| row.get(0))?)
}

fn active_binding(connection: &Connection) -> Result<String, UsageOutboxError> {
    Ok(connection
        .query_row(
            "SELECT value FROM usage_metadata WHERE key = 'session_binding'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .unwrap_or_default())
}

fn quarantine_marker(path: &Path) -> PathBuf {
    let mut value = path.as_os_str().to_os_string();
    value.push(".quarantine");
    PathBuf::from(value)
}

fn clear_quarantine_marker(path: &Path) -> Result<(), UsageOutboxError> {
    match std::fs::remove_file(quarantine_marker(path)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn recover_quarantined_path(path: &Path) -> Result<(), UsageOutboxError> {
    let marker = quarantine_marker(path);
    if !marker.is_file() {
        return Ok(());
    }
    for target in [
        path.to_path_buf(),
        PathBuf::from(format!("{}-wal", path.display())),
        PathBuf::from(format!("{}-shm", path.display())),
    ] {
        match std::fs::remove_file(target) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    clear_quarantine_marker(path)
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

#[derive(Debug, Error)]
pub enum UsageOutboxError {
    #[error("usage outbox schema is newer than supported: {0}")]
    SchemaTooNew(i64),
    #[error("usage outbox migration failed")]
    Migration(#[from] migration_support::MigrationError),
    #[error("usage outbox filesystem failed")]
    Io(#[from] std::io::Error),
    #[error("usage outbox database failed")]
    Sqlite(#[from] rusqlite::Error),
    #[error("usage outbox serialization failed")]
    Json(#[from] serde_json::Error),
    #[error("usage outbox contains invalid data")]
    InvalidData,
    #[error("usage outbox random identity failed")]
    Random(#[from] getrandom::Error),
    #[error("usage outbox is disabled")]
    Disabled,
}

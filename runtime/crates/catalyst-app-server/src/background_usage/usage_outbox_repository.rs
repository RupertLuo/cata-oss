use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use catalyst_auth_protocol::{
    ClientPlatform, ModelUsageEvent, USAGE_SCHEMA_VERSION, UsageEventsBatchResponse,
};
use catalyst_runtime::model_tasks::background_usage::BackgroundUsageDraft;
use chrono::Utc;
use rusqlite::{Connection, OptionalExtension, params};

use super::BackgroundUsageError;

static OPEN_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug)]
pub(super) struct UsageOutboxRepository {
    connection: Mutex<Connection>,
    installation_id: String,
}

impl UsageOutboxRepository {
    pub(super) fn open(path: &Path) -> Result<Self, BackgroundUsageError> {
        let _open = lock(&OPEN_LOCK);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let connection = Connection::open(path)?;
        connection.busy_timeout(std::time::Duration::from_secs(5))?;
        connection.pragma_update(None, "journal_mode", "WAL")?;
        connection.execute_batch(
            "CREATE TABLE IF NOT EXISTS background_usage_metadata (
                key TEXT PRIMARY KEY NOT NULL,
                value TEXT NOT NULL
             ) STRICT;
             CREATE TABLE IF NOT EXISTS background_usage_events (
                event_id TEXT PRIMARY KEY NOT NULL,
                session_binding TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                attempt_count INTEGER NOT NULL DEFAULT 0,
                next_attempt_at INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL
             ) STRICT;
             CREATE INDEX IF NOT EXISTS background_usage_ready
                ON background_usage_events(session_binding, next_attempt_at, created_at);
             CREATE TABLE IF NOT EXISTS background_usage_quarantine (
                event_id TEXT PRIMARY KEY NOT NULL,
                session_binding TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                code TEXT NOT NULL,
                recorded_at INTEGER NOT NULL
             ) STRICT;",
        )?;
        let candidate = match connection
            .query_row(
                "SELECT value FROM background_usage_metadata WHERE key = 'installation_id'",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()?
        {
            Some(value) => value,
            None => generate_uuid()?,
        };
        connection.execute(
            "INSERT OR IGNORE INTO background_usage_metadata(key, value) VALUES ('installation_id', ?1)",
            [&candidate],
        )?;
        let installation_id = connection.query_row(
            "SELECT value FROM background_usage_metadata WHERE key = 'installation_id'",
            [],
            |row| row.get::<_, String>(0),
        )?;
        Ok(Self {
            connection: Mutex::new(connection),
            installation_id,
        })
    }

    pub(super) fn installation_id(&self) -> &str {
        &self.installation_id
    }

    pub(super) fn enqueue(
        &self,
        session_binding: &str,
        draft: BackgroundUsageDraft,
        now: i64,
    ) -> Result<String, BackgroundUsageError> {
        let event_id = generate_uuid()?;
        let input_tokens = draft.input_tokens;
        let cached_input_tokens = draft.cached_input_tokens.min(input_tokens);
        let event = ModelUsageEvent {
            schema_version: USAGE_SCHEMA_VERSION,
            event_id: event_id.clone(),
            occurred_at: Utc::now().to_rfc3339(),
            installation_id: self.installation_id.clone(),
            client_platform: client_platform(),
            desktop_version: env!("CARGO_PKG_VERSION").to_string(),
            provider_id: draft.provider_id,
            requested_model_id: draft.requested_model_id,
            effective_model_id: draft.effective_model_id,
            input_tokens,
            cached_input_tokens,
            uncached_input_tokens: input_tokens - cached_input_tokens,
            output_tokens: draft.output_tokens,
            reasoning_output_tokens: draft.reasoning_output_tokens.min(draft.output_tokens),
            call_count: Some(draft.call_count),
            max_call_input_tokens: Some(draft.max_call_input_tokens),
            max_active_context_tokens: Some(draft.max_active_context_tokens),
            cache_reset_count: Some(draft.cache_reset_count),
            max_call_gap_ms: Some(draft.max_call_gap_ms),
            cache_detail_available: Some(draft.cache_detail_available),
            reasoning_detail_available: Some(draft.reasoning_detail_available),
        };
        event
            .validate(Utc::now())
            .map_err(|_| BackgroundUsageError::InvalidData)?;
        let payload = serde_json::to_string(&event)?;
        lock(&self.connection).execute(
            "INSERT INTO background_usage_events(
                event_id, session_binding, payload_json, attempt_count, next_attempt_at, created_at
             ) VALUES (?1, ?2, ?3, 0, 0, ?4)",
            params![event_id, session_binding, payload, now],
        )?;
        Ok(event_id)
    }

    pub(super) fn ready(
        &self,
        session_binding: &str,
        now: i64,
    ) -> Result<Vec<ModelUsageEvent>, BackgroundUsageError> {
        let connection = lock(&self.connection);
        let mut statement = connection.prepare(
            "SELECT payload_json FROM background_usage_events
             WHERE session_binding = ?1 AND next_attempt_at <= ?2
             ORDER BY created_at, event_id LIMIT 100",
        )?;
        let payloads = statement
            .query_map(params![session_binding, now], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        payloads
            .into_iter()
            .map(|payload| serde_json::from_str(&payload).map_err(Into::into))
            .collect()
    }

    pub(super) fn apply(
        &self,
        session_binding: &str,
        response: &UsageEventsBatchResponse,
        now: i64,
    ) -> Result<(), BackgroundUsageError> {
        let mut connection = lock(&self.connection);
        let transaction = connection.transaction()?;
        for event_id in response.accepted.iter().chain(&response.duplicate) {
            transaction.execute(
                "DELETE FROM background_usage_events WHERE event_id = ?1 AND session_binding = ?2",
                params![event_id, session_binding],
            )?;
        }
        for rejection in &response.rejected {
            if !stable_code(&rejection.code) {
                return Err(BackgroundUsageError::InvalidData);
            }
            transaction.execute(
                "INSERT OR REPLACE INTO background_usage_quarantine(
                    event_id, session_binding, payload_json, code, recorded_at
                 ) SELECT event_id, session_binding, payload_json, ?3, ?4
                   FROM background_usage_events WHERE event_id = ?1 AND session_binding = ?2",
                params![rejection.event_id, session_binding, rejection.code, now],
            )?;
            transaction.execute(
                "DELETE FROM background_usage_events WHERE event_id = ?1 AND session_binding = ?2",
                params![rejection.event_id, session_binding],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub(super) fn retry(
        &self,
        session_binding: &str,
        events: &[ModelUsageEvent],
        now: i64,
    ) -> Result<(), BackgroundUsageError> {
        let mut connection = lock(&self.connection);
        let transaction = connection.transaction()?;
        for event in events {
            let attempts = transaction
                .query_row(
                    "SELECT attempt_count FROM background_usage_events
                     WHERE event_id = ?1 AND session_binding = ?2",
                    params![event.event_id, session_binding],
                    |row| row.get::<_, i64>(0),
                )
                .optional()?
                .unwrap_or(0)
                .saturating_add(1);
            let exponent = u32::try_from(attempts.saturating_sub(1).min(10)).unwrap_or(10);
            let delay = 5_i64
                .saturating_mul(2_i64.saturating_pow(exponent))
                .min(3600);
            transaction.execute(
                "UPDATE background_usage_events
                 SET attempt_count = ?2, next_attempt_at = ?3
                 WHERE event_id = ?1 AND session_binding = ?4",
                params![
                    event.event_id,
                    attempts,
                    now.saturating_add(delay),
                    session_binding
                ],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub(super) fn pending_event_ids(&self) -> Result<Vec<String>, BackgroundUsageError> {
        let connection = lock(&self.connection);
        let mut statement = connection.prepare(
            "SELECT event_id FROM background_usage_events ORDER BY created_at, event_id",
        )?;
        Ok(statement
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?)
    }
}

fn generate_uuid() -> Result<String, BackgroundUsageError> {
    let mut bytes = [0_u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| BackgroundUsageError::Random)?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15]
    ))
}

fn stable_code(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}

fn client_platform() -> ClientPlatform {
    #[cfg(target_os = "macos")]
    {
        ClientPlatform::MacosArm64
    }
    #[cfg(not(target_os = "macos"))]
    {
        ClientPlatform::WindowsX64
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

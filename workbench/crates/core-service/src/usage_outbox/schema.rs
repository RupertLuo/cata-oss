use std::collections::BTreeSet;

use rusqlite::{Connection, OptionalExtension};

use super::store::UsageOutboxError;

pub(super) const SCHEMA_VERSION: i64 = 1;

const DDL: &str = "CREATE TABLE IF NOT EXISTS usage_metadata (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
     ) STRICT;
     CREATE TABLE IF NOT EXISTS usage_events (
        event_id TEXT PRIMARY KEY NOT NULL,
        session_binding TEXT NOT NULL DEFAULT '',
        schema_version INTEGER NOT NULL,
        occurred_at TEXT NOT NULL,
        installation_id TEXT NOT NULL,
        client_platform TEXT NOT NULL,
        desktop_version TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        requested_model_id TEXT NOT NULL,
        effective_model_id TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        cached_input_tokens INTEGER NOT NULL,
        uncached_input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        reasoning_output_tokens INTEGER NOT NULL,
        call_count INTEGER,
        max_call_input_tokens INTEGER,
        max_active_context_tokens INTEGER,
        cache_reset_count INTEGER,
        max_call_gap_ms INTEGER,
        cache_detail_available INTEGER,
        reasoning_detail_available INTEGER,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        payload_bytes INTEGER NOT NULL
     ) STRICT;
     CREATE INDEX IF NOT EXISTS usage_events_ready
        ON usage_events(next_attempt_at, created_at, event_id);
     CREATE TABLE IF NOT EXISTS usage_dead_letters (
        event_id TEXT PRIMARY KEY NOT NULL,
        code TEXT NOT NULL,
        recorded_at INTEGER NOT NULL
     ) STRICT;
     CREATE TABLE IF NOT EXISTS usage_quarantine (
        event_id TEXT PRIMARY KEY NOT NULL,
        session_binding TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        occurred_at TEXT NOT NULL,
        installation_id TEXT NOT NULL,
        client_platform TEXT NOT NULL,
        desktop_version TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        requested_model_id TEXT NOT NULL,
        effective_model_id TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        cached_input_tokens INTEGER NOT NULL,
        uncached_input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        reasoning_output_tokens INTEGER NOT NULL,
        call_count INTEGER,
        max_call_input_tokens INTEGER,
        max_active_context_tokens INTEGER,
        cache_reset_count INTEGER,
        max_call_gap_ms INTEGER,
        cache_detail_available INTEGER,
        reasoning_detail_available INTEGER,
        code TEXT NOT NULL,
        recorded_at INTEGER NOT NULL
     ) STRICT;";

const USAGE_ACCURACY_COLUMNS: &[(&str, &str)] = &[
    ("session_binding", "TEXT NOT NULL DEFAULT ''"),
    ("call_count", "INTEGER"),
    ("max_call_input_tokens", "INTEGER"),
    ("max_active_context_tokens", "INTEGER"),
    ("cache_reset_count", "INTEGER"),
    ("max_call_gap_ms", "INTEGER"),
    ("cache_detail_available", "INTEGER"),
    ("reasoning_detail_available", "INTEGER"),
];

/// Includes historical additions made without increasing the SQLite version marker.
pub(super) fn needs_migration(connection: &Connection) -> Result<bool, UsageOutboxError> {
    let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version > SCHEMA_VERSION {
        return Err(UsageOutboxError::SchemaTooNew(version));
    }
    if version < SCHEMA_VERSION {
        return Ok(true);
    }
    for name in [
        "usage_metadata",
        "usage_events",
        "usage_dead_letters",
        "usage_quarantine",
        "usage_events_ready",
    ] {
        let present: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name = ?1)",
            [name],
            |row| row.get(0),
        )?;
        if !present {
            return Ok(true);
        }
    }
    let existing = accuracy_columns(connection)?;
    if USAGE_ACCURACY_COLUMNS
        .iter()
        .any(|(name, _)| !existing.contains(*name))
    {
        return Ok(true);
    }
    // Old pending rows can still need a binding backfill even when every column exists.
    connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM usage_events WHERE session_binding = '')
         AND EXISTS(SELECT 1 FROM usage_metadata WHERE key = 'session_binding')",
            [],
            |row| row.get(0),
        )
        .map_err(Into::into)
}

pub(super) fn initialize(connection: &Connection) -> Result<(), UsageOutboxError> {
    let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version > SCHEMA_VERSION {
        return Err(UsageOutboxError::SchemaTooNew(version));
    }
    connection.execute_batch(DDL)?;
    add_usage_accuracy_columns(connection)?;
    // Stamp user_version for databases that never had one.
    let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version == 0 {
        connection.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    }
    Ok(())
}

fn accuracy_columns(connection: &Connection) -> Result<BTreeSet<String>, UsageOutboxError> {
    Ok(connection
        .prepare("SELECT name FROM pragma_table_info('usage_events')")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<BTreeSet<String>>>()?)
}

/// Add nullable shape columns to outboxes created by older desktop versions.
fn add_usage_accuracy_columns(connection: &Connection) -> Result<(), UsageOutboxError> {
    let existing = accuracy_columns(connection)?;
    for (column, sql_type) in USAGE_ACCURACY_COLUMNS {
        if existing.contains(*column) {
            continue;
        }
        connection.execute(
            &format!("ALTER TABLE usage_events ADD COLUMN {column} {sql_type}"),
            [],
        )?;
    }
    if let Some(binding) = connection
        .query_row(
            "SELECT value FROM usage_metadata WHERE key = 'session_binding'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        connection.execute(
            "UPDATE usage_events SET session_binding = ?1 WHERE session_binding = ''",
            [binding],
        )?;
    }
    Ok(())
}

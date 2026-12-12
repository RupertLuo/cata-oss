CREATE TABLE migration_runs (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    state TEXT NOT NULL CHECK(state IN (
        'analyzing', 'importing', 'verifying', 'completed',
        'completed_with_skips', 'failed_recoverable', 'failed_terminal'
    )),
    source_root TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER,
    error_code TEXT,
    report_json TEXT
);

CREATE TABLE migration_items (
    import_key TEXT PRIMARY KEY,
    entity_kind TEXT NOT NULL,
    source_id TEXT NOT NULL,
    action TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('imported', 'skipped', 'fallback', 'error', 'failed')),
    reason_code TEXT,
    target_id TEXT,
    attempt_count INTEGER NOT NULL CHECK(attempt_count > 0),
    updated_at INTEGER NOT NULL
);

CREATE TABLE legacy_conversation_history (
    source_session_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    messages_json TEXT NOT NULL,
    source_project_id TEXT,
    source_task_id TEXT,
    source_thread_id TEXT,
    source_thread_path TEXT,
    native_thread_id TEXT,
    entry_point TEXT,
    quickstart_id TEXT,
    created_at INTEGER NOT NULL
);

CREATE TABLE migration_reminders (
    reminder_key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    source_session_id TEXT,
    payload_json TEXT NOT NULL,
    acknowledged_at INTEGER,
    created_at INTEGER NOT NULL
);

CREATE TABLE migration_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    imported_at INTEGER NOT NULL
);

INSERT INTO schema_migrations(version, applied_at) VALUES (10, unixepoch());

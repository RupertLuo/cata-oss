CREATE TABLE IF NOT EXISTS turn_context_runs (
    turn_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    manifest_digest TEXT NOT NULL,
    manifest_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS turn_context_runs_thread_idx
    ON turn_context_runs(thread_id, created_at);

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (2, unixepoch());

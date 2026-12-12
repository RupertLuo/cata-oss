CREATE TABLE IF NOT EXISTS quickstart_runs (
    client_request_id TEXT PRIMARY KEY,
    quickstart_id TEXT NOT NULL,
    config_version TEXT NOT NULL,
    definition_json TEXT NOT NULL,
    context_paths_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (6, unixepoch());

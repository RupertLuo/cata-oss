CREATE TABLE IF NOT EXISTS turn_preflight_runs (
    client_request_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    placement_revision INTEGER NOT NULL,
    context_manifest_digest TEXT NOT NULL,
    requested_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'accepted')),
    turn_id TEXT UNIQUE,
    accepted_at INTEGER,
    CHECK (
        (status = 'pending' AND turn_id IS NULL AND accepted_at IS NULL) OR
        (status = 'accepted' AND turn_id IS NOT NULL AND accepted_at IS NOT NULL)
    )
);

CREATE TABLE IF NOT EXISTS turn_preflight_run_aggregates (
    client_request_id TEXT NOT NULL REFERENCES turn_preflight_runs(client_request_id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    aggregate_id TEXT NOT NULL,
    aggregate_version TEXT NOT NULL,
    PRIMARY KEY (client_request_id, ordinal)
);

CREATE TABLE IF NOT EXISTS turn_preflight_run_atomics (
    client_request_id TEXT NOT NULL REFERENCES turn_preflight_runs(client_request_id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    skill_id TEXT NOT NULL,
    skill_version TEXT NOT NULL,
    ciphertext_sha256 TEXT NOT NULL,
    PRIMARY KEY (client_request_id, ordinal)
);

CREATE INDEX IF NOT EXISTS turn_preflight_runs_thread_idx
    ON turn_preflight_runs(thread_id, requested_at);

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (5, unixepoch());

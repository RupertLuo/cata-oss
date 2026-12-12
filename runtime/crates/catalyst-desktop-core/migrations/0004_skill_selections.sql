CREATE TABLE IF NOT EXISTS thread_skill_drafts (
    thread_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    aggregate_id TEXT NOT NULL,
    aggregate_version TEXT NOT NULL,
    PRIMARY KEY (thread_id, aggregate_id),
    UNIQUE (thread_id, ordinal)
);

CREATE TABLE IF NOT EXISTS thread_pinned_skills (
    thread_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    aggregate_id TEXT NOT NULL,
    aggregate_version TEXT NOT NULL,
    PRIMARY KEY (thread_id, aggregate_id),
    UNIQUE (thread_id, ordinal)
);

CREATE TABLE IF NOT EXISTS thread_quickstart_skills (
    thread_id TEXT PRIMARY KEY,
    skill_id TEXT NOT NULL,
    skill_version TEXT NOT NULL,
    ciphertext_sha256 TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS turn_skill_runs (
    turn_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    accepted_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS turn_skill_run_aggregates (
    turn_id TEXT NOT NULL REFERENCES turn_skill_runs(turn_id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    aggregate_id TEXT NOT NULL,
    aggregate_version TEXT NOT NULL,
    PRIMARY KEY (turn_id, ordinal)
);

CREATE TABLE IF NOT EXISTS turn_skill_run_atomics (
    turn_id TEXT NOT NULL REFERENCES turn_skill_runs(turn_id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    skill_id TEXT NOT NULL,
    skill_version TEXT NOT NULL,
    ciphertext_sha256 TEXT NOT NULL,
    PRIMARY KEY (turn_id, ordinal)
);

CREATE INDEX IF NOT EXISTS turn_skill_runs_thread_idx
    ON turn_skill_runs(thread_id, accepted_at);

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (4, unixepoch());

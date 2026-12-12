CREATE TABLE IF NOT EXISTS thread_plugin_grant_state (
    thread_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS thread_plugin_grants (
    thread_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    plugin_id TEXT NOT NULL,
    plugin_version TEXT NOT NULL,
    capability_root_id TEXT NOT NULL,
    member_id TEXT,
    PRIMARY KEY (thread_id, ordinal),
    UNIQUE (thread_id, plugin_id, plugin_version, capability_root_id, member_id),
    FOREIGN KEY (thread_id) REFERENCES thread_plugin_grant_state(thread_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS turn_plugin_grant_runs (
    turn_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    accepted_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS turn_plugin_grants (
    turn_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    plugin_id TEXT NOT NULL,
    plugin_version TEXT NOT NULL,
    capability_root_id TEXT NOT NULL,
    grant_scope TEXT NOT NULL CHECK (grant_scope IN ('turnOnly', 'threadDefault')),
    member_id TEXT,
    PRIMARY KEY (turn_id, ordinal),
    FOREIGN KEY (turn_id) REFERENCES turn_plugin_grant_runs(turn_id) ON DELETE CASCADE
);

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (17, unixepoch());

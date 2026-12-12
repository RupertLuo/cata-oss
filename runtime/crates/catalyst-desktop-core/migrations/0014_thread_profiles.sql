CREATE TABLE IF NOT EXISTS thread_profiles (
    thread_id TEXT PRIMARY KEY,
    profile_kind TEXT NOT NULL CHECK (profile_kind IN ('default', 'expert', 'expert-team')),
    profile_id TEXT,
    profile_version TEXT,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    updated_at INTEGER NOT NULL,
    CHECK (
        (profile_kind = 'default' AND profile_id IS NULL AND profile_version IS NULL) OR
        (profile_kind != 'default' AND profile_id IS NOT NULL AND profile_version IS NOT NULL)
    )
);

CREATE TABLE IF NOT EXISTS thread_profile_events (
    thread_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    from_kind TEXT NOT NULL CHECK (from_kind IN ('default', 'expert', 'expert-team')),
    from_id TEXT,
    from_version TEXT,
    to_kind TEXT NOT NULL CHECK (to_kind IN ('default', 'expert', 'expert-team')),
    to_id TEXT,
    to_version TEXT,
    effective_from_turn TEXT,
    changed_at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, revision)
);

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (14, unixepoch());

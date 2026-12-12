CREATE TABLE IF NOT EXISTS thread_explicit_skills (
    thread_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    skill_id TEXT NOT NULL,
    skill_version TEXT NOT NULL,
    ciphertext_sha256 TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('aggregate-migration', 'quickstart-migration', 'user')),
    PRIMARY KEY (thread_id, skill_id, skill_version, ciphertext_sha256),
    UNIQUE (thread_id, ordinal)
);

CREATE TABLE IF NOT EXISTS thread_explicit_skill_state (
    thread_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS aggregate_profile_migration_journal (
    thread_id TEXT PRIMARY KEY,
    outcome TEXT NOT NULL CHECK (outcome IN ('mapped-expert', 'default-explicit', 'draft-only', 'failed')),
    explicit_skill_count INTEGER NOT NULL CHECK (explicit_skill_count >= 0),
    discarded_draft_count INTEGER NOT NULL CHECK (discarded_draft_count >= 0),
    preserved_quickstart_count INTEGER NOT NULL CHECK (preserved_quickstart_count IN (0, 1)),
    migrated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (18, unixepoch());

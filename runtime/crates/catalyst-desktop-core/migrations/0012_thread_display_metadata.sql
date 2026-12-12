CREATE TABLE thread_display_metadata (
    thread_id TEXT PRIMARY KEY,
    pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
    updated_at INTEGER NOT NULL
);

INSERT INTO schema_migrations(version, applied_at) VALUES (12, unixepoch());

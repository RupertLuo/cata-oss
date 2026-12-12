CREATE TABLE desktop_update_journal (
    release_id TEXT PRIMARY KEY,
    version TEXT NOT NULL,
    phase TEXT NOT NULL CHECK(phase IN ('pending', 'committed', 'rolled_back')),
    database_backup_path TEXT NOT NULL,
    previous_installer_sha512 TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX desktop_update_single_pending
ON desktop_update_journal(phase)
WHERE phase = 'pending';

INSERT INTO schema_migrations(version, applied_at) VALUES (11, unixepoch());

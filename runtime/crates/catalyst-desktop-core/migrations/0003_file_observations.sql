CREATE TABLE IF NOT EXISTS project_file_observations (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    relative_directory TEXT NOT NULL,
    entries_json TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, relative_directory)
);

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (3, unixepoch());

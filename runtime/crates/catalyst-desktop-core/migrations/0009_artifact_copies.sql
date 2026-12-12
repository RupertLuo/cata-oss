CREATE TABLE artifact_copies (
    client_request_id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    relative_path TEXT NOT NULL,
    copied_at INTEGER NOT NULL
);

INSERT INTO schema_migrations(version, applied_at) VALUES (9, unixepoch());

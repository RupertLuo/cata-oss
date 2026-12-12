CREATE TABLE artifact_objects (
    digest TEXT PRIMARY KEY,
    size INTEGER NOT NULL CHECK(size >= 0),
    ref_count INTEGER NOT NULL CHECK(ref_count > 0)
);

CREATE TABLE artifacts (
    id TEXT PRIMARY KEY,
    client_request_id TEXT NOT NULL UNIQUE,
    digest TEXT NOT NULL REFERENCES artifact_objects(digest),
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    provenance_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE INDEX artifacts_created_at_idx ON artifacts(created_at DESC, id);
INSERT INTO schema_migrations(version, applied_at) VALUES (8, unixepoch());

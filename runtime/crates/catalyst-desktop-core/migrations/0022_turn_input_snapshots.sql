ALTER TABLE turn_preflight_runs
ADD COLUMN context_references_json TEXT NOT NULL DEFAULT '[]';

ALTER TABLE turn_preflight_runs
ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]';

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (22, unixepoch());

ALTER TABLE quickstart_runs ADD COLUMN thread_id TEXT;
ALTER TABLE quickstart_runs ADD COLUMN turn_id TEXT;
ALTER TABLE quickstart_runs ADD COLUMN title TEXT;
ALTER TABLE quickstart_runs ADD COLUMN status TEXT;
ALTER TABLE quickstart_runs ADD COLUMN updated_at INTEGER;

UPDATE quickstart_runs SET updated_at = created_at WHERE updated_at IS NULL;

CREATE INDEX IF NOT EXISTS quickstart_runs_updated_idx
ON quickstart_runs(updated_at DESC);

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (7, unixepoch());

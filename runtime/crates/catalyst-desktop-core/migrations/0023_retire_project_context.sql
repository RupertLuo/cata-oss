-- Retires the frozen project context feature. The desktop no longer has any way
-- to select workspace files, nothing reads these rows, and the turn pipeline no
-- longer freezes or injects them.
--
-- The retired columns on turn_preflight_runs and quickstart_runs are dropped by
-- the migration runner instead of this batch: SQLite has no DROP COLUMN IF
-- EXISTS, and this migration must stay re-runnable on databases that were
-- rebuilt from an older schema snapshot.
DROP TABLE IF EXISTS turn_context_runs;
DROP TABLE IF EXISTS context_revisions;
DROP TABLE IF EXISTS context_selections;

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (23, unixepoch());

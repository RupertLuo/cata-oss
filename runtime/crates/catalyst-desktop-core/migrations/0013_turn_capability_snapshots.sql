ALTER TABLE turn_preflight_runs ADD COLUMN request_digest TEXT NOT NULL DEFAULT '';
ALTER TABLE turn_preflight_runs ADD COLUMN active_profile_kind TEXT NOT NULL DEFAULT 'default'
    CHECK (active_profile_kind IN ('default', 'expert', 'expert-team'));
ALTER TABLE turn_preflight_runs ADD COLUMN active_profile_id TEXT;
ALTER TABLE turn_preflight_runs ADD COLUMN active_profile_version TEXT;
ALTER TABLE turn_preflight_runs ADD COLUMN policy_revision TEXT NOT NULL DEFAULT '';

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (13, unixepoch());

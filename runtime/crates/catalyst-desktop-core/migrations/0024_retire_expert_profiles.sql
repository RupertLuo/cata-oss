-- Retire Expert profiles. Every thread runs the default profile from now on, so
-- historical expert rows are folded down rather than deleted: a thread keeps its
-- identity and revision history, it just loses the profile that no longer exists.

UPDATE thread_profile_events
SET from_id = NULL,
    from_version = NULL
WHERE from_kind = 'expert';

UPDATE thread_profile_events
SET from_kind = 'default'
WHERE from_kind = 'expert';

UPDATE thread_profile_events
SET to_id = NULL,
    to_version = NULL
WHERE to_kind = 'expert';

UPDATE thread_profile_events
SET to_kind = 'default'
WHERE to_kind = 'expert';

UPDATE thread_profiles
SET profile_kind = 'default',
    profile_id = NULL,
    profile_version = NULL,
    revision = revision + 1,
    updated_at = unixepoch()
WHERE profile_kind = 'expert';

UPDATE turn_preflight_runs
SET active_profile_kind = 'default',
    active_profile_id = NULL,
    active_profile_version = NULL
WHERE active_profile_kind = 'expert';

UPDATE turn_presentations
SET profile_kind = 'default',
    profile_id = NULL,
    profile_version = NULL,
    profile_display_name = NULL
WHERE profile_kind = 'expert';

-- The legacy aggregate migration was retired with its catalogs; its journal has
-- no reader left.
DROP TABLE IF EXISTS aggregate_profile_migration_journal;

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (24, unixepoch());

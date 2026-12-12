CREATE TEMP TABLE retiring_expert_team_threads AS
SELECT thread_id, revision + 1 AS revision, unixepoch() AS changed_at
FROM thread_profiles
WHERE profile_kind = 'expert-team';

UPDATE thread_profile_events
SET from_id = NULL,
    from_version = NULL
WHERE from_kind = 'expert-team';

UPDATE thread_profile_events
SET from_kind = 'default'
WHERE from_kind = 'expert-team';

UPDATE thread_profile_events
SET to_id = NULL,
    to_version = NULL
WHERE to_kind = 'expert-team';

UPDATE thread_profile_events
SET to_kind = 'default'
WHERE to_kind = 'expert-team';

UPDATE thread_profiles
SET profile_kind = 'default',
    profile_id = NULL,
    profile_version = NULL,
    revision = (
        SELECT retiring.revision
        FROM retiring_expert_team_threads AS retiring
        WHERE retiring.thread_id = thread_profiles.thread_id
    ),
    updated_at = (
        SELECT retiring.changed_at
        FROM retiring_expert_team_threads AS retiring
        WHERE retiring.thread_id = thread_profiles.thread_id
    )
WHERE thread_id IN (SELECT thread_id FROM retiring_expert_team_threads);

INSERT INTO thread_profile_events (
    thread_id, revision, from_kind, from_id, from_version,
    to_kind, to_id, to_version, effective_from_turn, changed_at
)
SELECT
    thread_id, revision, 'default', NULL, NULL,
    'default', NULL, NULL, NULL, changed_at
FROM retiring_expert_team_threads;

CREATE TABLE turn_presentations (
    turn_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    profile_kind TEXT NOT NULL CHECK (profile_kind IN ('default', 'expert')),
    profile_id TEXT,
    profile_version TEXT,
    profile_display_name TEXT,
    accepted_at INTEGER NOT NULL,
    CHECK (
      (profile_kind = 'default' AND profile_id IS NULL AND profile_version IS NULL) OR
      (profile_kind = 'expert' AND profile_id IS NOT NULL AND profile_version IS NOT NULL)
    )
);

CREATE TABLE turn_presentation_skills (
    turn_id TEXT NOT NULL REFERENCES turn_presentations(turn_id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    skill_id TEXT NOT NULL,
    skill_version TEXT NOT NULL,
    skill_display_name TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('explicit', 'expertPreferred', 'quickstart', 'legacy')),
    PRIMARY KEY (turn_id, ordinal)
);

INSERT INTO turn_presentations (
    turn_id, thread_id, profile_kind, profile_id, profile_version,
    profile_display_name, accepted_at
)
SELECT
    skill_run.turn_id,
    skill_run.thread_id,
    CASE preflight.active_profile_kind
        WHEN 'expert' THEN 'expert'
        ELSE 'default'
    END,
    CASE preflight.active_profile_kind
        WHEN 'expert' THEN preflight.active_profile_id
        ELSE NULL
    END,
    CASE preflight.active_profile_kind
        WHEN 'expert' THEN preflight.active_profile_version
        ELSE NULL
    END,
    CASE preflight.active_profile_kind
        WHEN 'expert' THEN preflight.active_profile_id
        ELSE NULL
    END,
    skill_run.accepted_at
FROM turn_skill_runs AS skill_run
JOIN turn_preflight_runs AS preflight
    ON preflight.turn_id = skill_run.turn_id
WHERE preflight.status = 'accepted';

INSERT INTO turn_presentation_skills (
    turn_id, ordinal, skill_id, skill_version, skill_display_name, source
)
SELECT
    atomic.turn_id,
    atomic.ordinal,
    atomic.skill_id,
    atomic.skill_version,
    atomic.skill_id,
    'legacy'
FROM turn_skill_run_atomics AS atomic
JOIN turn_presentations AS presentation ON presentation.turn_id = atomic.turn_id;

DROP TABLE retiring_expert_team_threads;

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (19, unixepoch());

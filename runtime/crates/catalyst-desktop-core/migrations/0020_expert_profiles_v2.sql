CREATE TEMP TABLE migrating_expert_profiles_v2 AS
SELECT thread_id, profile_id, profile_version, revision, unixepoch() AS changed_at
FROM thread_profiles
WHERE profile_kind = 'expert'
  AND profile_version != '2.0.0'
  AND profile_id IN (
    'content-automation-specialist',
    'deal-execution-specialist',
    'delivery-quality-reviewer',
    'digital-product-specialist',
    'document-production-specialist',
    'due-diligence-specialist',
    'investment-decision-specialist',
    'portfolio-monitoring-specialist',
    'presentation-specialist',
    'research-analyst',
    'valuation-modeler'
  );

UPDATE thread_profiles
SET profile_version = '2.0.0',
    revision = revision + 1,
    updated_at = (
      SELECT changed_at
      FROM migrating_expert_profiles_v2 AS migrating
      WHERE migrating.thread_id = thread_profiles.thread_id
    )
WHERE thread_id IN (SELECT thread_id FROM migrating_expert_profiles_v2);

INSERT INTO thread_profile_events (
    thread_id, revision, from_kind, from_id, from_version,
    to_kind, to_id, to_version, effective_from_turn, changed_at
)
SELECT
    thread_id, revision + 1, 'expert', profile_id, profile_version,
    'expert', profile_id, '2.0.0', NULL, changed_at
FROM migrating_expert_profiles_v2;

CREATE TABLE turn_presentation_visible_skills (
    turn_id TEXT NOT NULL REFERENCES turn_presentations(turn_id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    skill_id TEXT NOT NULL,
    skill_version TEXT NOT NULL,
    skill_display_name TEXT NOT NULL,
    PRIMARY KEY (turn_id, ordinal),
    UNIQUE (turn_id, skill_id, skill_version)
);

DROP TABLE migrating_expert_profiles_v2;

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (20, unixepoch());

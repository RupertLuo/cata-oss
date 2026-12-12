use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;
use rusqlite::Connection;

const SCHEMA_18_MIGRATIONS: [&str; 18] = [
    include_str!("../migrations/0001_workspace.sql"),
    include_str!("../migrations/0002_turn_context_runs.sql"),
    include_str!("../migrations/0003_file_observations.sql"),
    include_str!("../migrations/0004_skill_selections.sql"),
    include_str!("../migrations/0005_turn_preflight_runs.sql"),
    include_str!("../migrations/0006_quickstart_runs.sql"),
    include_str!("../migrations/0007_quickstart_history.sql"),
    include_str!("../migrations/0008_artifacts.sql"),
    include_str!("../migrations/0009_artifact_copies.sql"),
    include_str!("../migrations/0010_import_journal.sql"),
    include_str!("../migrations/0011_desktop_update_journal.sql"),
    include_str!("../migrations/0012_thread_display_metadata.sql"),
    include_str!("../migrations/0013_turn_capability_snapshots.sql"),
    include_str!("../migrations/0014_thread_profiles.sql"),
    include_str!("../migrations/0015_expert_team_runs.sql"),
    include_str!("../migrations/0016_expert_team_orchestration.sql"),
    include_str!("../migrations/0017_plugin_grants.sql"),
    include_str!("../migrations/0018_aggregate_profile_migration.sql"),
];

#[derive(Debug, PartialEq, Eq)]
struct Presentation {
    profile_kind: String,
    profile_id: Option<String>,
    profile_version: Option<String>,
    profile_display_name: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
struct PresentationSkill {
    skill_id: String,
    skill_version: String,
    skill_display_name: String,
    source: String,
}

#[test]
fn schema_19_retires_legacy_expert_team_state_and_backfills_presentations() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite3");
    let connection = Connection::open(&path).unwrap();
    connection
        .pragma_update(None, "foreign_keys", true)
        .unwrap();
    for migration in SCHEMA_18_MIGRATIONS {
        connection.execute_batch(migration).unwrap();
    }
    connection
        .execute_batch(
            "INSERT INTO thread_profiles VALUES
                ('team-thread', 'expert-team', 'research-team', '1.0.0', 3, 300),
                ('expert-thread', 'expert', 'investment-analyst', '1.0.0', 2, 200);

             INSERT INTO thread_profile_events VALUES
                ('team-thread', 1, 'default', NULL, NULL,
                 'expert-team', 'research-team', '1.0.0', 'turn-1', 100),
                ('team-thread', 2, 'expert-team', 'research-team', '1.0.0',
                 'expert', 'investment-analyst', '1.0.0', 'turn-2', 200),
                ('team-thread', 3, 'expert', 'investment-analyst', '1.0.0',
                 'expert-team', 'research-team', '1.0.0', 'turn-3', 300),
                ('expert-thread', 1, 'default', NULL, NULL,
                 'expert', 'investment-analyst', '1.0.0', 'expert-turn-1', 100),
                ('expert-thread', 2, 'expert', 'investment-analyst', '1.0.0',
                 'expert', 'investment-analyst', '1.0.0', 'expert-turn-2', 200);

             INSERT INTO expert_team_runs (
                 id, team_id, team_version, parent_thread_id, parent_turn_id,
                 status, revision, created_at, updated_at
             ) VALUES (
                 'team-run-1', 'research-team', '1.0.0', 'team-thread', 'legacy-turn',
                 'completed', 1, 300, 400
             );

             INSERT INTO turn_preflight_runs (
                 client_request_id, thread_id, placement_revision, context_manifest_digest,
                 requested_at, status, turn_id, accepted_at, request_digest,
                 active_profile_kind, active_profile_id, active_profile_version, policy_revision
             ) VALUES (
                 'request-1', 'team-thread', 1, 'manifest', 350, 'accepted',
                 'legacy-turn', 400, 'request-digest', 'expert-team',
                 'research-team', '1.0.0', 'policy-1'
             );

             INSERT INTO turn_skill_runs VALUES ('legacy-turn', 'team-thread', 400);
             INSERT INTO turn_skill_run_atomics VALUES (
                 'legacy-turn', 0, 'deep-research', '2.1.0',
                 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
             );",
        )
        .unwrap();
    drop(connection);

    let database = WorkspaceDatabase::open(&path).unwrap();

    assert_eq!(database.schema_version().unwrap(), 24);
    assert_eq!(
        profile(&database, "team-thread"),
        ("default".into(), None, None, 4)
    );
    // Schema 24 retired Expert profiles too, so the surviving expert thread is
    // folded down to the default profile with its revision bumped once more.
    assert_eq!(
        profile(&database, "expert-thread"),
        ("default".into(), None, None, 3)
    );
    assert_eq!(
        count(
            &database,
            "SELECT COUNT(*) FROM thread_profile_events
             WHERE from_kind = 'expert-team' OR to_kind = 'expert-team'",
        ),
        0
    );
    assert_eq!(count(&database, "SELECT COUNT(*) FROM expert_team_runs"), 1);
    assert_eq!(
        presentation(&database, "legacy-turn").profile_kind,
        "default"
    );
    assert_eq!(
        presentation_skills(&database, "legacy-turn")[0].source,
        "legacy"
    );

    assert_eq!(
        database
            .connection()
            .query_row(
                "SELECT from_kind, from_id, from_version, to_kind, to_id, to_version
                 FROM thread_profile_events
                 WHERE thread_id = 'team-thread' AND revision = 4",
                [],
                |row| Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?
                )),
            )
            .unwrap(),
        ("default".into(), None, None, "default".into(), None, None)
    );
    assert_eq!(
        presentation(&database, "legacy-turn"),
        Presentation {
            profile_kind: "default".into(),
            profile_id: None,
            profile_version: None,
            profile_display_name: None,
        }
    );
    assert_eq!(
        presentation_skills(&database, "legacy-turn"),
        [PresentationSkill {
            skill_id: "deep-research".into(),
            skill_version: "2.1.0".into(),
            skill_display_name: "deep-research".into(),
            source: "legacy".into(),
        }]
    );
}

fn profile(
    database: &WorkspaceDatabase,
    thread_id: &str,
) -> (String, Option<String>, Option<String>, i64) {
    database
        .connection()
        .query_row(
            "SELECT profile_kind, profile_id, profile_version, revision
             FROM thread_profiles WHERE thread_id = ?1",
            [thread_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap()
}

fn count(database: &WorkspaceDatabase, sql: &str) -> i64 {
    database
        .connection()
        .query_row(sql, [], |row| row.get(0))
        .unwrap()
}

fn presentation(database: &WorkspaceDatabase, turn_id: &str) -> Presentation {
    database
        .connection()
        .query_row(
            "SELECT profile_kind, profile_id, profile_version, profile_display_name
             FROM turn_presentations WHERE turn_id = ?1",
            [turn_id],
            |row| {
                Ok(Presentation {
                    profile_kind: row.get(0)?,
                    profile_id: row.get(1)?,
                    profile_version: row.get(2)?,
                    profile_display_name: row.get(3)?,
                })
            },
        )
        .unwrap()
}

fn presentation_skills(database: &WorkspaceDatabase, turn_id: &str) -> Vec<PresentationSkill> {
    database
        .connection()
        .prepare(
            "SELECT skill_id, skill_version, skill_display_name, source
             FROM turn_presentation_skills WHERE turn_id = ?1 ORDER BY ordinal",
        )
        .unwrap()
        .query_map([turn_id], |row| {
            Ok(PresentationSkill {
                skill_id: row.get(0)?,
                skill_version: row.get(1)?,
                skill_display_name: row.get(2)?,
                source: row.get(3)?,
            })
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
}

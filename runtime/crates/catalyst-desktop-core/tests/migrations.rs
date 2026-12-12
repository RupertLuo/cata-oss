use catalyst_desktop_core::infrastructure::sqlite::{
    SUPPORTED_SCHEMA_VERSION, WorkspaceDatabase, WorkspaceDatabaseError, ensure_schema_supported,
};
use rusqlite::Connection;
use std::fs;

const INITIAL_MIGRATION: &str = include_str!("../migrations/0001_workspace.sql");
const TURN_CONTEXT_MIGRATION: &str = include_str!("../migrations/0002_turn_context_runs.sql");
const FILE_OBSERVATIONS_MIGRATION: &str = include_str!("../migrations/0003_file_observations.sql");
const SKILL_SELECTIONS_MIGRATION: &str = include_str!("../migrations/0004_skill_selections.sql");
const TURN_PREFLIGHT_MIGRATION: &str = include_str!("../migrations/0005_turn_preflight_runs.sql");
const QUICKSTART_RUN_MIGRATION: &str = include_str!("../migrations/0006_quickstart_runs.sql");

#[test]
fn initial_migration_creates_the_workspace_schema() {
    let connection = Connection::open_in_memory().expect("open database");
    connection
        .execute_batch(INITIAL_MIGRATION)
        .expect("apply initial migration");
    connection
        .execute_batch(TURN_CONTEXT_MIGRATION)
        .expect("apply turn context migration");
    connection
        .execute_batch(FILE_OBSERVATIONS_MIGRATION)
        .expect("apply file observations migration");
    connection
        .execute_batch(SKILL_SELECTIONS_MIGRATION)
        .expect("apply Skill selections migration");
    connection
        .execute_batch(TURN_PREFLIGHT_MIGRATION)
        .expect("apply Turn preflight migration");
    connection
        .execute_batch(QUICKSTART_RUN_MIGRATION)
        .expect("apply QuickStart run migration");

    let mut tables = connection
        .prepare(
            "SELECT name FROM sqlite_master \
             WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .expect("prepare table query");
    let names = tables
        .query_map([], |row| row.get::<_, String>(0))
        .expect("query tables")
        .collect::<Result<Vec<_>, _>>()
        .expect("read table names");

    assert_eq!(
        names,
        [
            "context_selections",
            "idempotency_keys",
            "project_file_observations",
            "projects",
            "quickstart_runs",
            "schema_migrations",
            "tasks",
            "thread_pinned_skills",
            "thread_placements",
            "thread_quickstart_skills",
            "thread_skill_drafts",
            "turn_context_runs",
            "turn_preflight_run_aggregates",
            "turn_preflight_run_atomics",
            "turn_preflight_runs",
            "turn_skill_run_aggregates",
            "turn_skill_run_atomics",
            "turn_skill_runs",
        ]
    );
}

#[test]
fn workspace_database_configures_every_connection_and_is_idempotent() {
    let directory = tempfile::tempdir().expect("create temp directory");
    let path = directory.path().join("workspace.sqlite3");

    {
        let database = WorkspaceDatabase::open(&path).expect("open workspace database");
        assert_eq!(database.pragma_i64("foreign_keys").unwrap(), 1);
        assert_eq!(database.pragma_string("journal_mode").unwrap(), "wal");
        assert_eq!(database.pragma_i64("busy_timeout").unwrap(), 5_000);
        assert_eq!(database.schema_version().unwrap(), SUPPORTED_SCHEMA_VERSION);
    }

    let reopened = WorkspaceDatabase::open(&path).expect("reopen migrated database");
    assert_eq!(reopened.schema_version().unwrap(), SUPPORTED_SCHEMA_VERSION);
    let release_journal_count: i64 = reopened
        .connection()
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'desktop_update_journal'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(release_journal_count, 1);
    let retired_context_tables: i64 = reopened
        .connection()
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'              AND name IN ('context_revisions', 'context_selections', 'turn_context_runs')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(retired_context_tables, 0);
}

#[test]
fn workspace_database_upgrades_version_one_without_losing_existing_projects() {
    let directory = tempfile::tempdir().expect("create temp directory");
    let path = directory.path().join("workspace.sqlite3");
    let connection = Connection::open(&path).expect("open version one database");
    connection
        .execute_batch(INITIAL_MIGRATION)
        .expect("apply version one schema");
    connection
        .execute(
            "INSERT INTO projects(id, display_name, root_path, created_at, updated_at) \
             VALUES ('project-1', 'Project', 'C:/project', 1, 1)",
            [],
        )
        .expect("insert existing project");
    drop(connection);

    let database = WorkspaceDatabase::open(&path).expect("upgrade workspace database");
    assert_eq!(database.schema_version().unwrap(), SUPPORTED_SCHEMA_VERSION);
    let project_count: i64 = database
        .connection()
        .query_row("SELECT COUNT(*) FROM projects", [], |row| row.get(0))
        .unwrap();
    let run_table_count: i64 = database
        .connection()
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'turn_context_runs'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(project_count, 1);
    assert_eq!(run_table_count, 0);
    let history_index_count: i64 = database
        .connection()
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'quickstart_runs_updated_idx'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(history_index_count, 1);
}

#[test]
fn workspace_database_rejects_a_newer_schema() {
    let directory = tempfile::tempdir().expect("create temp directory");
    let path = directory.path().join("workspace.sqlite3");
    let database = WorkspaceDatabase::open(&path).expect("create workspace database");
    database
        .connection()
        .execute_batch(
            "DELETE FROM schema_migrations; \
             INSERT INTO schema_migrations(version, applied_at) VALUES (99, unixepoch());",
        )
        .expect("mark future schema");
    drop(database);

    let error = WorkspaceDatabase::open(&path).expect_err("future schema must be rejected");
    assert!(matches!(
        error,
        WorkspaceDatabaseError::UnsupportedSchemaVersion {
            found: 99,
            supported: SUPPORTED_SCHEMA_VERSION,
        }
    ));
}

#[test]
fn older_binary_guard_rejects_a_newer_schema_before_any_mutation() {
    let directory = tempfile::tempdir().expect("create temp directory");
    let path = directory.path().join("workspace.sqlite3");
    let database = WorkspaceDatabase::open(&path).expect("create current schema database");
    let before: i64 = database
        .connection()
        .query_row("SELECT COUNT(*) FROM schema_migrations", [], |row| {
            row.get(0)
        })
        .unwrap();

    let error = ensure_schema_supported(
        database.schema_version().unwrap(),
        SUPPORTED_SCHEMA_VERSION - 1,
    )
    .unwrap_err();

    assert!(matches!(
        error,
        WorkspaceDatabaseError::UnsupportedSchemaVersion { found, supported }
            if found == SUPPORTED_SCHEMA_VERSION && supported == SUPPORTED_SCHEMA_VERSION - 1
    ));
    let after: i64 = database
        .connection()
        .query_row("SELECT COUNT(*) FROM schema_migrations", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(after, before);
}

#[test]
fn corrupt_database_is_preserved_with_a_diagnostic_copy() {
    let directory = tempfile::tempdir().expect("create temp directory");
    let path = directory.path().join("workspace.sqlite3");
    let corrupt_bytes = b"this is not a sqlite database";
    fs::write(&path, corrupt_bytes).expect("write corrupt database");

    let error = WorkspaceDatabase::open(&path).expect_err("corrupt database must fail");
    let WorkspaceDatabaseError::CorruptDatabase {
        diagnostic_path, ..
    } = error
    else {
        panic!("expected corrupt database error");
    };

    assert_eq!(fs::read(&path).unwrap(), corrupt_bytes);
    assert_eq!(fs::read(diagnostic_path).unwrap(), corrupt_bytes);
}

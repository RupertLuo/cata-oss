pub mod observation_repository;
pub mod placement_repository;
pub mod plugin_grant_repository;
pub mod project_repository;
pub mod quickstart_run_repository;
pub mod run_metadata_store;
pub mod thread_metadata_repository;
pub mod thread_skill_defaults_repository;
pub mod turn_input_repository;
pub mod turn_presentation_repository;
pub mod update_journal_repository;

use catalyst_migration::{
    Migration, MigrationError, Migrator, drop_column_if_present, table_exists,
};
use rusqlite::{Connection, ErrorCode};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;
use thiserror::Error;

/// The highest schema version this binary supports. Derived from the migration
/// list — kept as a public constant for backward-compatible test assertions.
pub const SUPPORTED_SCHEMA_VERSION: i64 = 24;

// All migrations, loaded at compile time.
const MIGRATIONS: &[Migration] = &[
    Migration::new(
        1,
        "workspace",
        include_str!("../../../migrations/0001_workspace.sql"),
    ),
    Migration::new(
        2,
        "turn_context_runs",
        include_str!("../../../migrations/0002_turn_context_runs.sql"),
    ),
    Migration::new(
        3,
        "file_observations",
        include_str!("../../../migrations/0003_file_observations.sql"),
    ),
    Migration::new(
        4,
        "skill_selections",
        include_str!("../../../migrations/0004_skill_selections.sql"),
    ),
    Migration::new(
        5,
        "turn_preflight_runs",
        include_str!("../../../migrations/0005_turn_preflight_runs.sql"),
    ),
    Migration::new(
        6,
        "quickstart_runs",
        include_str!("../../../migrations/0006_quickstart_runs.sql"),
    ),
    Migration::new(
        7,
        "quickstart_history",
        include_str!("../../../migrations/0007_quickstart_history.sql"),
    ),
    Migration::new(
        8,
        "artifacts",
        include_str!("../../../migrations/0008_artifacts.sql"),
    ),
    Migration::new(
        9,
        "artifact_copies",
        include_str!("../../../migrations/0009_artifact_copies.sql"),
    ),
    Migration::new(
        10,
        "import_journal",
        include_str!("../../../migrations/0010_import_journal.sql"),
    ),
    Migration::new(
        11,
        "desktop_update_journal",
        include_str!("../../../migrations/0011_desktop_update_journal.sql"),
    ),
    Migration::new(
        12,
        "thread_display_metadata",
        include_str!("../../../migrations/0012_thread_display_metadata.sql"),
    ),
    Migration::new(
        13,
        "turn_capability_snapshots",
        include_str!("../../../migrations/0013_turn_capability_snapshots.sql"),
    ),
    Migration::new(
        14,
        "thread_profiles",
        include_str!("../../../migrations/0014_thread_profiles.sql"),
    ),
    Migration::new(
        15,
        "expert_team_runs",
        include_str!("../../../migrations/0015_expert_team_runs.sql"),
    ),
    Migration::new(
        16,
        "expert_team_orchestration",
        include_str!("../../../migrations/0016_expert_team_orchestration.sql"),
    ),
    Migration::new(
        17,
        "plugin_grants",
        include_str!("../../../migrations/0017_plugin_grants.sql"),
    ),
    Migration::new(
        18,
        "aggregate_profile_migration",
        include_str!("../../../migrations/0018_aggregate_profile_migration.sql"),
    ),
    Migration::new(
        19,
        "retire_expert_teams",
        include_str!("../../../migrations/0019_retire_expert_teams_and_turn_presentations.sql"),
    ),
    Migration::new(
        20,
        "expert_profiles_v2",
        include_str!("../../../migrations/0020_expert_profiles_v2.sql"),
    ),
    Migration::new(
        21,
        "context_revisions",
        include_str!("../../../migrations/0021_context_revisions.sql"),
    ),
    Migration::new(
        22,
        "turn_input_snapshots",
        include_str!("../../../migrations/0022_turn_input_snapshots.sql"),
    ),
    Migration::new(
        23,
        "retire_project_context",
        include_str!("../../../migrations/0023_retire_project_context.sql"),
    ),
    Migration::new(
        24,
        "retire_expert_profiles",
        include_str!("../../../migrations/0024_retire_expert_profiles.sql"),
    ),
];

#[derive(Debug)]
pub struct WorkspaceDatabase {
    connection: Connection,
}

#[derive(Debug, Error)]
pub enum WorkspaceDatabaseError {
    #[error("workspace database schema {found} is newer than supported schema {supported}")]
    UnsupportedSchemaVersion { found: i64, supported: i64 },
    #[error("workspace database is corrupt; diagnostic copy saved at {diagnostic_path}")]
    CorruptDatabase {
        diagnostic_path: PathBuf,
        #[source]
        source: rusqlite::Error,
    },
    #[error("migration {version} ({name}) failed")]
    MigrationFailed {
        version: i64,
        name: &'static str,
        #[source]
        source: rusqlite::Error,
    },
    #[error("workspace database I/O failed")]
    Io(#[from] std::io::Error),
    #[error("workspace database operation failed")]
    Sqlite(#[from] rusqlite::Error),
}

impl From<MigrationError> for WorkspaceDatabaseError {
    fn from(error: MigrationError) -> Self {
        match error {
            MigrationError::UnsupportedSchemaVersion { found, supported } => {
                Self::UnsupportedSchemaVersion { found, supported }
            }
            MigrationError::MigrationFailed {
                version,
                name,
                source,
            } => Self::MigrationFailed {
                version,
                name,
                source,
            },
            MigrationError::Sqlite(source) => Self::Sqlite(source),
        }
    }
}

impl WorkspaceDatabase {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, WorkspaceDatabaseError> {
        let path = path.as_ref();
        let mut connection = Connection::open(path).map_err(|error| classify_error(path, error))?;

        let result = (|| {
            connection.pragma_update(None, "foreign_keys", true)?;
            connection.pragma_update(None, "journal_mode", "WAL")?;
            connection.busy_timeout(Duration::from_secs(5))?;
            migrate(&mut connection)?;
            Ok::<_, WorkspaceDatabaseError>(())
        })();
        if let Err(error) = result {
            return Err(match error {
                WorkspaceDatabaseError::Sqlite(source) => classify_error(path, source),
                other => other,
            });
        }

        Ok(Self { connection })
    }

    pub fn connection(&self) -> &Connection {
        &self.connection
    }

    pub fn pragma_i64(&self, name: &str) -> rusqlite::Result<i64> {
        self.connection
            .pragma_query_value(None, name, |row| row.get(0))
    }

    pub fn pragma_string(&self, name: &str) -> rusqlite::Result<String> {
        self.connection
            .pragma_query_value(None, name, |row| row.get(0))
    }

    pub fn schema_version(&self) -> rusqlite::Result<i64> {
        schema_version(&self.connection)
    }
}

fn migrate(connection: &mut Connection) -> Result<(), WorkspaceDatabaseError> {
    // Migration 23 requires a programmatic hook for DROP COLUMN IF EXISTS,
    // which SQLite cannot express in pure SQL.
    let migrator = Migrator::new(MIGRATIONS).with_hook(23, |transaction| {
        drop_column_if_present(
            transaction,
            "turn_preflight_runs",
            "context_manifest_digest",
        )?;
        drop_column_if_present(
            transaction,
            "turn_preflight_runs",
            "context_references_json",
        )?;
        drop_column_if_present(transaction, "quickstart_runs", "context_paths_json")?;
        Ok(())
    });

    let report = migrator.run(connection)?;

    if !report.drifted.is_empty() {
        tracing::warn!(
            count = report.drifted.len(),
            "workspace database: detected migration checksum drift"
        );
    }

    Ok(())
}

/// Fail if `found` > `supported`. Exposed for tests that exercise the guard
/// without opening a full database.
pub fn ensure_schema_supported(found: i64, supported: i64) -> Result<(), WorkspaceDatabaseError> {
    if found > supported {
        return Err(WorkspaceDatabaseError::UnsupportedSchemaVersion { found, supported });
    }
    Ok(())
}

fn schema_version(connection: &Connection) -> rusqlite::Result<i64> {
    // Delegates to the shared crate's table_exists check then queries MAX.
    let exists = table_exists(connection, "schema_migrations")?;
    if !exists {
        return Ok(0);
    }
    connection.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
        [],
        |row| row.get(0),
    )
}

fn classify_error(path: &Path, source: rusqlite::Error) -> WorkspaceDatabaseError {
    let is_corrupt = matches!(
        &source,
        rusqlite::Error::SqliteFailure(error, _)
            if matches!(error.code, ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase)
    );
    if !is_corrupt || !path.is_file() {
        return WorkspaceDatabaseError::Sqlite(source);
    }

    let diagnostic_path = diagnostic_path(path);
    if fs::copy(path, &diagnostic_path).is_err() {
        return WorkspaceDatabaseError::Sqlite(source);
    }
    WorkspaceDatabaseError::CorruptDatabase {
        diagnostic_path,
        source,
    }
}

fn diagnostic_path(path: &Path) -> PathBuf {
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("workspace.sqlite3");
    path.with_file_name(format!("{file_name}.corrupt-copy"))
}

pub mod artifact_copy_repository;

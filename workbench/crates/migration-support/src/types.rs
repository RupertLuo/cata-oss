use std::path::PathBuf;

use rusqlite::Connection;

/// Outcome of opening and (optionally) migrating a managed database.
#[derive(Debug, Clone)]
pub enum OpenOutcome {
    /// Database opened successfully, possibly after migration.
    Ready(MigrationOutcome),
    /// Database version is newer than current code but within the read-only window.
    ReadOnlyDegraded {
        current_version: i64,
        max_supported: i64,
    },
    /// Database was corrupted; original file backed up and a fresh database created.
    RebuiltFromCorruption { backup_path: PathBuf },
    /// Database cannot be used; the feature should be marked unavailable.
    Unavailable { reason: String },
}

/// Details of a successful open (possibly involving migration).
#[derive(Debug, Clone)]
pub struct MigrationOutcome {
    pub from_version: i64,
    pub to_version: i64,
    pub backup_path: Option<PathBuf>,
    pub quarantined_rows: u64,
    pub warnings: Vec<MigrationWarning>,
}

/// A non-fatal issue observed during migration.
#[derive(Debug, Clone)]
pub struct MigrationWarning {
    pub code: String,
    pub message: String,
}

/// A record of a row that was quarantined due to incompatible data.
#[derive(Debug, Clone)]
pub struct QuarantineRecord {
    pub table: String,
    pub row_id: i64,
    pub reason: String,
}

/// Errors specific to migration infrastructure (not domain logic).
#[derive(Debug, thiserror::Error)]
pub enum MigrationError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("backup failed: {0}")]
    BackupFailed(String),

    #[error("manifest error: {0}")]
    Manifest(String),

    #[error("integrity check failed")]
    IntegrityCheckFailed,
}

/// Trait that each domain store implements to declare its schema metadata.
///
/// The envelope infrastructure calls these associated constants and methods
/// to manage backups, version checks, and quarantine. The actual migration
/// SQL remains in each domain's existing `migrate()` function.
pub trait ManagedStore {
    /// Human-readable domain name (e.g. "automations", "meeting").
    const DOMAIN_NAME: &'static str;

    /// Current schema version this code supports.
    const CURRENT_VERSION: i64;

    /// Minimum version from which this code can open the database in read-only mode.
    /// Used for graceful degradation when the database is newer than the running code.
    const MIN_READ_ONLY_VERSION: i64;

    /// Execute domain-specific migration from `from_version` to `CURRENT_VERSION`.
    ///
    /// Called by the envelope after backup completes. The connection is already
    /// inside an IMMEDIATE transaction managed by the caller.
    fn migrate(conn: &Connection, from_version: i64) -> Result<(), MigrationError>;

    /// Optional: check for legacy rows that need quarantine after migration.
    /// Default implementation does nothing.
    fn quarantine_check(_conn: &Connection) -> Result<Vec<QuarantineRecord>, MigrationError> {
        Ok(vec![])
    }
}

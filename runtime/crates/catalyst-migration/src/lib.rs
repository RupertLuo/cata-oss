//! Shared SQLite migration framework for Catalyst crates.
//!
//! Provides:
//! - Per-migration transactions (each migration is atomic; a failure does not
//!   roll back previously successful migrations).
//! - Schema version tracking via `schema_migrations` table.
//! - Forward-only version guard (rejects databases newer than the binary).
//! - SHA-256 checksum drift detection (warns when an already-applied SQL source
//!   has been modified on disk).
//! - Structured tracing for every migration applied or skipped.
//!
//! # Usage
//!
//! ```ignore
//! use catalyst_migration::{Migration, Migrator};
//!
//! let migrations = &[
//!     Migration::new(1, "initial_schema", include_str!("../migrations/0001.sql")),
//!     Migration::new(2, "add_users",      include_str!("../migrations/0002.sql")),
//! ];
//!
//! let mut conn = rusqlite::Connection::open("my.db")?;
//! Migrator::new(migrations).run(&mut conn)?;
//! ```

use rusqlite::{Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::fmt;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/// A single migration: a version number, human-readable name, and SQL body.
#[derive(Clone)]
pub struct Migration {
    /// Monotonically increasing version (1-based). Must be unique within a
    /// migration set and provided in ascending order.
    pub version: i64,
    /// Short descriptive name for tracing/diagnostics (e.g. "initial_schema").
    pub name: &'static str,
    /// The SQL to execute. Typically loaded via `include_str!`.
    pub sql: &'static str,
}

impl Migration {
    pub const fn new(version: i64, name: &'static str, sql: &'static str) -> Self {
        Self { version, name, sql }
    }

    /// Compute the SHA-256 hex digest of the SQL source.
    pub fn sha256(&self) -> String {
        let mut hasher = Sha256::new();
        hasher.update(self.sql.as_bytes());
        hex_encode(hasher.finalize().as_slice())
    }
}

impl fmt::Debug for Migration {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Migration")
            .field("version", &self.version)
            .field("name", &self.name)
            .finish_non_exhaustive()
    }
}

/// The result of running migrations.
#[derive(Debug, Clone)]
pub struct MigrationReport {
    /// Version the database was at before we started.
    pub version_before: i64,
    /// Version the database is at after migrations completed.
    pub version_after: i64,
    /// Number of migrations actually applied this run.
    pub applied_count: usize,
    /// Checksums that drifted (already-applied migrations whose SQL has changed).
    pub drifted: Vec<DriftEntry>,
}

/// Records a single checksum drift between the stored and current SQL source.
#[derive(Debug, Clone)]
pub struct DriftEntry {
    pub version: i64,
    pub name: &'static str,
    pub stored_sha256: String,
    pub current_sha256: String,
}

/// Errors that can occur during migration.
#[derive(Debug)]
pub enum MigrationError {
    /// The database schema is newer than the set of migrations this binary
    /// knows about. Opening it would risk data corruption.
    UnsupportedSchemaVersion { found: i64, supported: i64 },
    /// A migration failed to apply. The database is left at the version of the
    /// last successfully applied migration (or unchanged if the first one
    /// failed).
    MigrationFailed {
        version: i64,
        name: &'static str,
        source: rusqlite::Error,
    },
    /// An infrastructure-level SQLite error (e.g. cannot open, cannot create
    /// the schema_migrations table).
    Sqlite(rusqlite::Error),
}

impl fmt::Display for MigrationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnsupportedSchemaVersion { found, supported } => {
                write!(
                    f,
                    "database schema version {found} is newer than supported version {supported}"
                )
            }
            Self::MigrationFailed {
                version,
                name,
                source,
            } => {
                write!(f, "migration {version} ({name}) failed: {source}")
            }
            Self::Sqlite(source) => write!(f, "migration infrastructure error: {source}"),
        }
    }
}

impl std::error::Error for MigrationError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::MigrationFailed { source, .. } | Self::Sqlite(source) => Some(source),
            Self::UnsupportedSchemaVersion { .. } => None,
        }
    }
}

impl From<rusqlite::Error> for MigrationError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sqlite(error)
    }
}

// ---------------------------------------------------------------------------
// Migrator
// ---------------------------------------------------------------------------

/// Executes a set of migrations against a SQLite connection.
///
/// Each migration is applied in its own transaction. If migration N fails,
/// migrations 1..N-1 remain committed and the database reports the version of
/// the last successful migration.
type MigrationHook<'a> =
    Box<dyn Fn(&rusqlite::Transaction<'_>) -> Result<(), rusqlite::Error> + 'a>;

pub struct Migrator<'a> {
    migrations: &'a [Migration],
    /// Optional per-migration hook executed inside the same transaction, after
    /// the SQL batch. Used by desktop-core for programmatic DDL that cannot be
    /// expressed in pure SQL (e.g. `DROP COLUMN IF EXISTS`).
    hooks: Vec<(i64, MigrationHook<'a>)>,
}

impl<'a> Migrator<'a> {
    pub fn new(migrations: &'a [Migration]) -> Self {
        Self {
            migrations,
            hooks: Vec::new(),
        }
    }

    /// Register a hook that runs inside the transaction of the given migration
    /// version, after the SQL batch has been executed.
    pub fn with_hook(
        mut self,
        version: i64,
        hook: impl Fn(&rusqlite::Transaction<'_>) -> Result<(), rusqlite::Error> + 'a,
    ) -> Self {
        self.hooks.push((version, Box::new(hook)));
        self
    }

    /// Run all pending migrations. Returns a report describing what happened.
    pub fn run(&self, connection: &mut Connection) -> Result<MigrationReport, MigrationError> {
        self.validate_migration_order();
        ensure_schema_migrations_table(connection)?;

        let current = schema_version(connection)?;
        let supported = self.supported_version();
        ensure_schema_supported(current, supported)?;

        if current == supported {
            let drifted = self.check_drift(connection)?;
            if !drifted.is_empty() {
                for entry in &drifted {
                    tracing::warn!(
                        version = entry.version,
                        name = entry.name,
                        "migration checksum drift detected (stored != current source)"
                    );
                }
            }
            return Ok(MigrationReport {
                version_before: current,
                version_after: current,
                applied_count: 0,
                drifted,
            });
        }

        tracing::info!(
            from_version = current,
            to_version = supported,
            "applying database migrations"
        );

        let mut applied_count = 0usize;
        for migration in self.migrations {
            if migration.version <= current {
                continue;
            }

            let transaction = connection.transaction()?;
            if let Err(source) = transaction.execute_batch(migration.sql) {
                // Transaction is automatically rolled back on drop.
                tracing::error!(
                    version = migration.version,
                    name = migration.name,
                    %source,
                    "migration failed — database left at last successful version"
                );
                return Err(MigrationError::MigrationFailed {
                    version: migration.version,
                    name: migration.name,
                    source,
                });
            }

            // Run any programmatic hook for this version.
            for (hook_version, hook_fn) in &self.hooks {
                if *hook_version == migration.version
                    && let Err(source) = hook_fn(&transaction)
                {
                    tracing::error!(
                        version = migration.version,
                        name = migration.name,
                        %source,
                        "migration hook failed"
                    );
                    return Err(MigrationError::MigrationFailed {
                        version: migration.version,
                        name: migration.name,
                        source,
                    });
                }
            }

            // Record the checksum alongside the version. OR REPLACE is
            // intentional: some legacy SQL files do their own bare INSERT into
            // schema_migrations (without OR IGNORE), so we absorb the existing
            // row and add the sha256 value.
            let sha = migration.sha256();
            transaction.execute(
                "INSERT OR REPLACE INTO schema_migrations(version, applied_at, sha256) \
                 VALUES (?1, unixepoch(), ?2)",
                rusqlite::params![migration.version, sha],
            )?;

            transaction.commit()?;
            applied_count += 1;

            tracing::info!(
                version = migration.version,
                name = migration.name,
                "migration applied"
            );
        }

        let drifted = self.check_drift(connection)?;
        if !drifted.is_empty() {
            for entry in &drifted {
                tracing::warn!(
                    version = entry.version,
                    name = entry.name,
                    "migration checksum drift detected (stored != current source)"
                );
            }
        }

        Ok(MigrationReport {
            version_before: current,
            version_after: self.supported_version(),
            applied_count,
            drifted,
        })
    }

    /// The maximum version this migrator supports.
    pub fn supported_version(&self) -> i64 {
        self.migrations.last().map(|m| m.version).unwrap_or(0)
    }

    // -- internal ------------------------------------------------------------

    /// Panics if migrations are not in strictly ascending version order.
    /// This is a compile-time programming error, not a runtime condition.
    fn validate_migration_order(&self) {
        for window in self.migrations.windows(2) {
            assert!(
                window[1].version > window[0].version,
                "migrations must be in strictly ascending version order: {} follows {}",
                window[1].version,
                window[0].version
            );
        }
    }

    fn check_drift(&self, connection: &Connection) -> Result<Vec<DriftEntry>, MigrationError> {
        let mut stmt = connection
            .prepare("SELECT version, sha256 FROM schema_migrations WHERE sha256 IS NOT NULL")?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;

        let mut drifted = Vec::new();
        for (version, stored_sha) in rows {
            if let Some(migration) = self.migrations.iter().find(|m| m.version == version) {
                let current_sha = migration.sha256();
                if stored_sha != current_sha {
                    drifted.push(DriftEntry {
                        version,
                        name: migration.name,
                        stored_sha256: stored_sha,
                        current_sha256: current_sha,
                    });
                }
            }
        }
        Ok(drifted)
    }
}

// ---------------------------------------------------------------------------
// SelfManagedMigrator — for SQL files that contain their own BEGIN/COMMIT
// ---------------------------------------------------------------------------

/// A migration whose SQL manages its own transaction (`BEGIN`/`COMMIT`) and
/// writes its own version record into a TEXT-keyed `schema_migrations` table.
///
/// Used by auth-server where each SQL file contains `BEGIN IMMEDIATE; ... COMMIT;`
/// and inserts a text version key like `'0001_authorization'`.
#[derive(Clone)]
pub struct SelfManagedMigration {
    /// Numeric ordering (for sequencing and reporting only).
    pub version: i64,
    /// The text key that this migration inserts into `schema_migrations.version`.
    /// Used to determine if the migration was already applied.
    pub version_key: &'static str,
    /// Short name for tracing.
    pub name: &'static str,
    /// The SQL to execute (including its own BEGIN/COMMIT).
    pub sql: &'static str,
}

impl SelfManagedMigration {
    pub const fn new(
        version: i64,
        version_key: &'static str,
        name: &'static str,
        sql: &'static str,
    ) -> Self {
        Self {
            version,
            version_key,
            name,
            sql,
        }
    }

    /// Compute the SHA-256 hex digest of the SQL source.
    pub fn sha256(&self) -> String {
        let mut hasher = Sha256::new();
        hasher.update(self.sql.as_bytes());
        hex_encode(hasher.finalize().as_slice())
    }
}

/// Migrator for SQL files that manage their own transactions.
///
/// Unlike [`Migrator`], this does NOT wrap migrations in external transactions.
/// It checks a TEXT-keyed `schema_migrations` table to skip already-applied
/// migrations, and maintains checksums in a separate `migration_checksums` table.
pub struct SelfManagedMigrator<'a> {
    migrations: &'a [SelfManagedMigration],
}

impl<'a> SelfManagedMigrator<'a> {
    pub fn new(migrations: &'a [SelfManagedMigration]) -> Self {
        Self { migrations }
    }

    /// Run all pending migrations. Returns a report.
    pub fn run(&self, connection: &Connection) -> Result<MigrationReport, MigrationError> {
        self.validate_migration_order();
        self.ensure_checksums_table(connection)?;

        let applied_keys = self.read_applied_keys(connection)?;
        let total = self.migrations.len();
        let already_applied = self
            .migrations
            .iter()
            .filter(|m| applied_keys.contains(&m.version_key))
            .count();

        // version_before = the numeric version of the last already-applied
        // migration (or 0 if none applied). This is consistent with `Migrator`
        // where version_before = MAX(version) in schema_migrations.
        let version_before = self
            .migrations
            .iter()
            .rfind(|m| applied_keys.contains(&m.version_key))
            .map(|m| m.version)
            .unwrap_or(0);
        let supported = self.migrations.last().map(|m| m.version).unwrap_or(0);

        if already_applied == total {
            let drifted = self.check_drift(connection)?;
            if !drifted.is_empty() {
                for entry in &drifted {
                    tracing::warn!(
                        version = entry.version,
                        name = entry.name,
                        "migration checksum drift detected"
                    );
                }
            }
            return Ok(MigrationReport {
                version_before: supported,
                version_after: supported,
                applied_count: 0,
                drifted,
            });
        }

        tracing::info!(
            pending = total - already_applied,
            "applying self-managed database migrations"
        );

        let mut applied_count = 0usize;
        for migration in self.migrations {
            if applied_keys.contains(&migration.version_key) {
                continue;
            }

            if let Err(source) = connection.execute_batch(migration.sql) {
                tracing::error!(
                    version = migration.version,
                    name = migration.name,
                    %source,
                    "self-managed migration failed"
                );
                return Err(MigrationError::MigrationFailed {
                    version: migration.version,
                    name: migration.name,
                    source,
                });
            }

            // Record checksum. Note: if this INSERT fails (e.g. disk full),
            // the migration itself is already committed (SQL manages its own
            // transaction). The migration won't be re-applied on next run
            // (schema_migrations already has the key), but drift detection for
            // this version will be permanently blind. This is acceptable since
            // drift detection is advisory.
            let sha = migration.sha256();
            connection.execute(
                "INSERT OR REPLACE INTO migration_checksums(version_key, version_num, sha256) \
                 VALUES (?1, ?2, ?3)",
                rusqlite::params![migration.version_key, migration.version, sha],
            )?;

            applied_count += 1;
            tracing::info!(
                version = migration.version,
                name = migration.name,
                "migration applied"
            );
        }

        let drifted = self.check_drift(connection)?;
        if !drifted.is_empty() {
            for entry in &drifted {
                tracing::warn!(
                    version = entry.version,
                    name = entry.name,
                    "migration checksum drift detected"
                );
            }
        }

        Ok(MigrationReport {
            version_before,
            version_after: supported,
            applied_count,
            drifted,
        })
    }

    /// Panics if migrations are not in strictly ascending version order.
    fn validate_migration_order(&self) {
        for window in self.migrations.windows(2) {
            assert!(
                window[1].version > window[0].version,
                "migrations must be in strictly ascending version order: {} follows {}",
                window[1].version,
                window[0].version
            );
        }
    }

    fn ensure_checksums_table(&self, connection: &Connection) -> Result<(), MigrationError> {
        connection.execute_batch(
            "CREATE TABLE IF NOT EXISTS migration_checksums (\
                 version_key TEXT PRIMARY KEY,\
                 version_num INTEGER NOT NULL,\
                 sha256      TEXT NOT NULL\
             );",
        )?;
        Ok(())
    }

    fn read_applied_keys(
        &self,
        connection: &Connection,
    ) -> Result<Vec<&'static str>, MigrationError> {
        // Check which version_keys already exist in the TEXT-based schema_migrations.
        let has_table =
            table_exists(connection, "schema_migrations").map_err(MigrationError::Sqlite)?;
        if !has_table {
            return Ok(Vec::new());
        }

        let mut stmt = connection
            .prepare("SELECT version FROM schema_migrations")
            .map_err(MigrationError::Sqlite)?;
        let existing: Vec<String> = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(MigrationError::Sqlite)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(MigrationError::Sqlite)?;

        let applied: Vec<&'static str> = self
            .migrations
            .iter()
            .filter(|m| existing.iter().any(|e| e == m.version_key))
            .map(|m| m.version_key)
            .collect();
        Ok(applied)
    }

    fn check_drift(&self, connection: &Connection) -> Result<Vec<DriftEntry>, MigrationError> {
        let has_table =
            table_exists(connection, "migration_checksums").map_err(MigrationError::Sqlite)?;
        if !has_table {
            return Ok(Vec::new());
        }

        let mut stmt = connection.prepare("SELECT version_key, sha256 FROM migration_checksums")?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;

        let mut drifted = Vec::new();
        for (key, stored_sha) in rows {
            if let Some(migration) = self.migrations.iter().find(|m| m.version_key == key) {
                let current_sha = migration.sha256();
                if stored_sha != current_sha {
                    drifted.push(DriftEntry {
                        version: migration.version,
                        name: migration.name,
                        stored_sha256: stored_sha,
                        current_sha256: current_sha,
                    });
                }
            }
        }
        Ok(drifted)
    }
}

// ---------------------------------------------------------------------------
// Free functions (public utilities)
// ---------------------------------------------------------------------------

/// Read the current schema version from `schema_migrations`.
/// Returns 0 if the table does not exist or is empty.
pub fn schema_version(connection: &Connection) -> Result<i64, MigrationError> {
    let has_table =
        table_exists(connection, "schema_migrations").map_err(MigrationError::Sqlite)?;
    if !has_table {
        return Ok(0);
    }
    let version: i64 = connection
        .query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )
        .map_err(MigrationError::Sqlite)?;
    Ok(version)
}

/// Fail if `found` > `supported`.
pub fn ensure_schema_supported(found: i64, supported: i64) -> Result<(), MigrationError> {
    if found > supported {
        return Err(MigrationError::UnsupportedSchemaVersion { found, supported });
    }
    Ok(())
}

/// Check whether a table exists in the database.
pub fn table_exists(connection: &Connection, name: &str) -> Result<bool, rusqlite::Error> {
    connection
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
            [name],
            |_| Ok(true),
        )
        .optional()
        .map(|value| value.unwrap_or(false))
}

/// Drop a column only if it is present. SQLite lacks `DROP COLUMN IF EXISTS`,
/// so this inspects `PRAGMA table_info` first.
///
/// # Safety note
/// `table` and `column` are interpolated into SQL. Only pass compile-time
/// identifiers — never user-controlled input.
pub fn drop_column_if_present(
    transaction: &rusqlite::Transaction<'_>,
    table: &str,
    column: &str,
) -> Result<(), rusqlite::Error> {
    debug_assert!(
        is_valid_identifier(table) && is_valid_identifier(column),
        "drop_column_if_present: table/column must be valid SQL identifiers, got {table}.{column}"
    );
    let present = transaction
        .prepare(&format!("PRAGMA table_info({table})"))?
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?
        .iter()
        .any(|name| name == column);
    if present {
        transaction.execute_batch(&format!("ALTER TABLE {table} DROP COLUMN {column};"))?;
    }
    Ok(())
}

fn is_valid_identifier(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/// Ensure the `schema_migrations` table exists with the checksum column.
fn ensure_schema_migrations_table(connection: &Connection) -> Result<(), MigrationError> {
    connection.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (\
             version    INTEGER PRIMARY KEY,\
             applied_at INTEGER NOT NULL,\
             sha256     TEXT\
         );",
    )?;
    // Add sha256 column if missing (upgrading from older schema_migrations).
    let has_sha256 = connection
        .prepare("PRAGMA table_info(schema_migrations)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?
        .iter()
        .any(|col| col == "sha256");
    if !has_sha256 {
        connection.execute_batch("ALTER TABLE schema_migrations ADD COLUMN sha256 TEXT;")?;
    }
    Ok(())
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn test_migrations() -> Vec<Migration> {
        vec![
            Migration::new(
                1,
                "create_users",
                "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);\
                 INSERT INTO schema_migrations(version, applied_at) VALUES (1, unixepoch());",
            ),
            Migration::new(
                2,
                "create_posts",
                "CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER, title TEXT);\
                 INSERT INTO schema_migrations(version, applied_at) VALUES (2, unixepoch());",
            ),
            Migration::new(
                3,
                "add_email",
                "ALTER TABLE users ADD COLUMN email TEXT;\
                 INSERT INTO schema_migrations(version, applied_at) VALUES (3, unixepoch());",
            ),
        ]
    }

    #[test]
    fn fresh_database_applies_all_migrations() {
        let mut conn = Connection::open_in_memory().unwrap();
        let migrations = test_migrations();
        let report = Migrator::new(&migrations).run(&mut conn).unwrap();

        assert_eq!(report.version_before, 0);
        assert_eq!(report.version_after, 3);
        assert_eq!(report.applied_count, 3);
        assert!(report.drifted.is_empty());
    }

    #[test]
    fn already_migrated_database_is_no_op() {
        let mut conn = Connection::open_in_memory().unwrap();
        let migrations = test_migrations();
        Migrator::new(&migrations).run(&mut conn).unwrap();

        let report = Migrator::new(&migrations).run(&mut conn).unwrap();
        assert_eq!(report.version_before, 3);
        assert_eq!(report.version_after, 3);
        assert_eq!(report.applied_count, 0);
    }

    #[test]
    fn partial_upgrade_applies_only_new_migrations() {
        let mut conn = Connection::open_in_memory().unwrap();
        let first_two = &test_migrations()[..2];
        Migrator::new(first_two).run(&mut conn).unwrap();

        let all = test_migrations();
        let report = Migrator::new(&all).run(&mut conn).unwrap();
        assert_eq!(report.version_before, 2);
        assert_eq!(report.version_after, 3);
        assert_eq!(report.applied_count, 1);
    }

    #[test]
    fn rejects_newer_schema_version() {
        let mut conn = Connection::open_in_memory().unwrap();
        let migrations = test_migrations();
        Migrator::new(&migrations).run(&mut conn).unwrap();

        // Simulate a database that has been migrated by a newer binary.
        conn.execute(
            "INSERT OR REPLACE INTO schema_migrations(version, applied_at) VALUES (99, unixepoch())",
            [],
        )
        .unwrap();

        let result = Migrator::new(&migrations).run(&mut conn);
        assert!(matches!(
            result,
            Err(MigrationError::UnsupportedSchemaVersion {
                found: 99,
                supported: 3
            })
        ));
    }

    #[test]
    fn failed_migration_leaves_database_at_last_good_version() {
        let migrations = vec![
            Migration::new(
                1,
                "create_items",
                "CREATE TABLE items (id INTEGER PRIMARY KEY);\
                 INSERT INTO schema_migrations(version, applied_at) VALUES (1, unixepoch());",
            ),
            Migration::new(
                2,
                "bad_migration",
                // This will fail: table does not exist.
                "ALTER TABLE nonexistent_table ADD COLUMN x TEXT;",
            ),
            Migration::new(
                3,
                "create_orders",
                "CREATE TABLE orders (id INTEGER PRIMARY KEY);\
                 INSERT INTO schema_migrations(version, applied_at) VALUES (3, unixepoch());",
            ),
        ];

        let mut conn = Connection::open_in_memory().unwrap();
        let result = Migrator::new(&migrations).run(&mut conn);

        assert!(matches!(
            result,
            Err(MigrationError::MigrationFailed { version: 2, .. })
        ));

        // Database should be at version 1 — migration 1 committed, 2 rolled back.
        let version = schema_version(&conn).unwrap();
        assert_eq!(version, 1);

        // Table from migration 1 exists.
        assert!(table_exists(&conn, "items").unwrap());
        // Table from migration 3 was never reached.
        assert!(!table_exists(&conn, "orders").unwrap());
    }

    #[test]
    fn checksum_drift_is_detected() {
        let original = vec![Migration::new(
            1,
            "create_things",
            "CREATE TABLE things (id INTEGER PRIMARY KEY);\
             INSERT INTO schema_migrations(version, applied_at) VALUES (1, unixepoch());",
        )];

        let mut conn = Connection::open_in_memory().unwrap();
        Migrator::new(&original).run(&mut conn).unwrap();

        // Simulate that the SQL source was modified after being applied.
        let tampered = vec![Migration::new(
            1,
            "create_things",
            "CREATE TABLE things (id INTEGER PRIMARY KEY, extra TEXT);\
             INSERT INTO schema_migrations(version, applied_at) VALUES (1, unixepoch());",
        )];

        let report = Migrator::new(&tampered).run(&mut conn).unwrap();
        assert_eq!(report.drifted.len(), 1);
        assert_eq!(report.drifted[0].version, 1);
    }

    #[test]
    fn hook_runs_inside_migration_transaction() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let hook_ran = AtomicBool::new(false);
        let migrations = vec![Migration::new(
            1,
            "base",
            "CREATE TABLE base (id INTEGER PRIMARY KEY);\
             INSERT INTO schema_migrations(version, applied_at) VALUES (1, unixepoch());",
        )];

        let mut conn = Connection::open_in_memory().unwrap();
        let report = Migrator::new(&migrations)
            .with_hook(1, |tx| {
                // Verify we can see the table created by the SQL batch.
                tx.execute("INSERT INTO base(id) VALUES (42)", [])?;
                hook_ran.store(true, Ordering::Relaxed);
                Ok(())
            })
            .run(&mut conn)
            .unwrap();

        assert!(hook_ran.load(Ordering::Relaxed));
        assert_eq!(report.applied_count, 1);

        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM base", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn hook_failure_rolls_back_migration() {
        let migrations = vec![
            Migration::new(
                1,
                "first",
                "CREATE TABLE first_table (id INTEGER PRIMARY KEY);\
                 INSERT INTO schema_migrations(version, applied_at) VALUES (1, unixepoch());",
            ),
            Migration::new(
                2,
                "second",
                "CREATE TABLE second_table (id INTEGER PRIMARY KEY);\
                 INSERT INTO schema_migrations(version, applied_at) VALUES (2, unixepoch());",
            ),
        ];

        let mut conn = Connection::open_in_memory().unwrap();
        let result = Migrator::new(&migrations)
            .with_hook(2, |_tx| {
                Err(rusqlite::Error::SqliteFailure(
                    rusqlite::ffi::Error::new(1),
                    Some("hook forced failure".to_string()),
                ))
            })
            .run(&mut conn);

        assert!(matches!(
            result,
            Err(MigrationError::MigrationFailed { version: 2, .. })
        ));

        // Version stays at 1.
        assert_eq!(schema_version(&conn).unwrap(), 1);
        assert!(table_exists(&conn, "first_table").unwrap());
        // second_table was in the rolled-back transaction.
        assert!(!table_exists(&conn, "second_table").unwrap());
    }

    #[test]
    fn schema_migrations_table_gets_sha256_column_on_upgrade() {
        let mut conn = Connection::open_in_memory().unwrap();
        // Simulate old-style schema_migrations without sha256 column.
        conn.execute_batch(
            "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);\
             INSERT INTO schema_migrations(version, applied_at) VALUES (1, 0);",
        )
        .unwrap();

        let migrations = vec![
            Migration::new(
                1,
                "already_done",
                "CREATE TABLE IF NOT EXISTS dummy (id INTEGER PRIMARY KEY);",
            ),
            Migration::new(
                2,
                "new_one",
                "CREATE TABLE new_table (id INTEGER PRIMARY KEY);\
                 INSERT INTO schema_migrations(version, applied_at) VALUES (2, unixepoch());",
            ),
        ];

        let report = Migrator::new(&migrations).run(&mut conn).unwrap();
        assert_eq!(report.applied_count, 1); // only migration 2
        assert_eq!(report.version_after, 2);

        // sha256 column should now exist.
        let has_sha256 = conn
            .prepare("PRAGMA table_info(schema_migrations)")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .iter()
            .any(|col| col == "sha256");
        assert!(has_sha256);
    }

    // -----------------------------------------------------------------------
    // SelfManagedMigrator tests
    // -----------------------------------------------------------------------

    fn self_managed_migrations() -> Vec<SelfManagedMigration> {
        vec![
            SelfManagedMigration::new(
                1,
                "0001_init",
                "init",
                "BEGIN IMMEDIATE;\
                 CREATE TABLE IF NOT EXISTS schema_migrations(version TEXT PRIMARY KEY, applied_at TEXT NOT NULL);\
                 CREATE TABLE items(id INTEGER PRIMARY KEY);\
                 INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES('0001_init', '2026-01-01');\
                 COMMIT;",
            ),
            SelfManagedMigration::new(
                2,
                "0002_users",
                "users",
                "BEGIN IMMEDIATE;\
                 CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT);\
                 INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES('0002_users', '2026-01-02');\
                 COMMIT;",
            ),
        ]
    }

    #[test]
    fn self_managed_fresh_database_applies_all() {
        let conn = Connection::open_in_memory().unwrap();
        let migrations = self_managed_migrations();
        let report = SelfManagedMigrator::new(&migrations).run(&conn).unwrap();

        assert_eq!(report.applied_count, 2);
        assert!(table_exists(&conn, "items").unwrap());
        assert!(table_exists(&conn, "users").unwrap());
    }

    #[test]
    fn self_managed_skips_already_applied() {
        let conn = Connection::open_in_memory().unwrap();
        let migrations = self_managed_migrations();
        SelfManagedMigrator::new(&migrations).run(&conn).unwrap();

        // Second run should skip everything.
        let report = SelfManagedMigrator::new(&migrations).run(&conn).unwrap();
        assert_eq!(report.applied_count, 0);
    }

    #[test]
    fn self_managed_partial_apply() {
        let conn = Connection::open_in_memory().unwrap();
        let first = &self_managed_migrations()[..1];
        SelfManagedMigrator::new(first).run(&conn).unwrap();

        // Now run full set — only second should apply.
        let all = self_managed_migrations();
        let report = SelfManagedMigrator::new(&all).run(&conn).unwrap();
        assert_eq!(report.applied_count, 1);
        assert!(table_exists(&conn, "users").unwrap());
    }

    #[test]
    fn self_managed_failed_migration_stops_execution() {
        let migrations = vec![
            SelfManagedMigration::new(
                1,
                "0001_ok",
                "ok",
                "BEGIN IMMEDIATE;\
                 CREATE TABLE IF NOT EXISTS schema_migrations(version TEXT PRIMARY KEY, applied_at TEXT NOT NULL);\
                 CREATE TABLE ok_table(id INTEGER PRIMARY KEY);\
                 INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES('0001_ok', '2026-01-01');\
                 COMMIT;",
            ),
            SelfManagedMigration::new(
                2,
                "0002_bad",
                "bad",
                "BEGIN IMMEDIATE;\
                 ALTER TABLE nonexistent ADD COLUMN x TEXT;\
                 COMMIT;",
            ),
            SelfManagedMigration::new(
                3,
                "0003_never",
                "never",
                "BEGIN IMMEDIATE;\
                 CREATE TABLE never_table(id INTEGER PRIMARY KEY);\
                 INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES('0003_never', '2026-01-03');\
                 COMMIT;",
            ),
        ];

        let conn = Connection::open_in_memory().unwrap();
        let result = SelfManagedMigrator::new(&migrations).run(&conn);

        assert!(matches!(
            result,
            Err(MigrationError::MigrationFailed { version: 2, .. })
        ));
        // First migration committed (self-managed), third never reached.
        assert!(table_exists(&conn, "ok_table").unwrap());
        assert!(!table_exists(&conn, "never_table").unwrap());
    }
}

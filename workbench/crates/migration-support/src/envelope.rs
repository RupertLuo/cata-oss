//! Envelope helpers for wrapping existing migration logic.
//!
//! Migration backups are mandatory; diagnostic manifest updates remain advisory.

use std::path::{Path, PathBuf};

use rusqlite::Connection;

use crate::MigrationError;
use crate::backup;
use crate::manifest::{self, DatabaseState};

/// Create a verified backup before any migration transaction or schema mutation.
/// Failure must block migration and must never be treated as database corruption.
pub fn require_backup(data_root: &Path, db_path: &Path) -> Result<PathBuf, MigrationError> {
    backup::backup_before_migrate(data_root, db_path).map_err(|error| {
        tracing::warn!(db = %db_path.display(), error = %error, "pre-migration backup failed; migration blocked");
        error
    })
}

/// Version zero can contain a legacy customer schema; only an empty schema is fresh.
pub fn has_user_schema(connection: &Connection) -> Result<bool, rusqlite::Error> {
    connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%')",
        [],
        |row| row.get(0),
    )
}

/// Read the format marker without asking SQLite to interpret the complete schema.
/// Callers reject readable future versions before integrity checking: an unsupported extension
/// can make a valid future schema fail that check. The owning migration still rechecks its version.
pub fn read_schema_version(db_path: &Path) -> Result<i64, rusqlite::Error> {
    let connection =
        Connection::open_with_flags(db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    connection.pragma_query_value(None, "user_version", |row| row.get(0))
}

/// Writable store openers permit SQLite's native rollback of an interrupted transaction before
/// classifying the recovered version. Diagnostic/read-only callers use `read_schema_version`.
/// This never creates a database or rebuilds a domain, and retries only READONLY_ROLLBACK once.
pub fn read_schema_version_for_open(db_path: &Path) -> Result<i64, rusqlite::Error> {
    match read_schema_version(db_path) {
        Err(rusqlite::Error::SqliteFailure(error, _))
            if error.extended_code == rusqlite::ffi::SQLITE_READONLY_ROLLBACK =>
        {
            let connection =
                Connection::open_with_flags(db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;
            connection.pragma_query_value(None, "user_version", |row| row.get(0))
        }
        result => result,
    }
}

/// Result of checking the database version against the code's expectations.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VersionCompatibility {
    /// Version matches or is older — normal open (possibly with migration).
    Current,
    /// Version has explicitly verified read-only support.
    ReadOnlyDegraded,
    /// Version is too new — cannot open at all.
    TooNew,
}

/// Read-only compatibility must be proven for each explicitly listed future schema.
/// An empty list rejects every future version; numeric proximity is not evidence.
pub fn check_version_compatibility(
    current_version: i64,
    db_version: i64,
    supported_read_only_versions: &[i64],
) -> VersionCompatibility {
    if db_version <= current_version {
        VersionCompatibility::Current
    } else if supported_read_only_versions.contains(&db_version) {
        VersionCompatibility::ReadOnlyDegraded
    } else {
        VersionCompatibility::TooNew
    }
}

/// Result of an integrity check before opening a database.
#[derive(Debug)]
pub enum IntegrityCheckResult {
    /// Database passes integrity check — proceed normally.
    Ok,
    /// Database is corrupted. The caller decides whether to fail, degrade, or request recovery.
    Corrupted,
    /// Database file cannot be opened at all (missing, locked, permissions).
    Unopenable,
}

/// Run `PRAGMA integrity_check(1)` on the database at `db_path`.
///
/// This check never mutates the database. If it fails, the owning module decides whether to expose
/// user-confirmed recovery or use the explicitly named legacy rebuild wrapper below.
///
/// This should be called **before** any migration logic.
pub fn check_integrity(_data_root: &Path, db_path: &Path) -> IntegrityCheckResult {
    // Try to open the database.
    let conn =
        match Connection::open_with_flags(db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY) {
            Ok(c) => c,
            Err(e) => {
                tracing::warn!(
                    db = %db_path.display(),
                    error = %e,
                    "cannot open database for integrity check"
                );
                return IntegrityCheckResult::Unopenable;
            }
        };

    // Run integrity check (limit to 1 error for speed).
    let result: Result<String, _> =
        conn.query_row("PRAGMA integrity_check(1)", [], |row| row.get(0));

    match result {
        Ok(ref s) if s == "ok" => IntegrityCheckResult::Ok,
        Ok(detail) => {
            tracing::warn!(
                db = %db_path.display(),
                detail = %detail,
                "integrity check failed"
            );
            drop(conn);
            IntegrityCheckResult::Corrupted
        }
        Err(e) => {
            tracing::warn!(
                db = %db_path.display(),
                error = %e,
                "integrity check query failed"
            );
            drop(conn);
            IntegrityCheckResult::Corrupted
        }
    }
}

/// Preserve the previous auto-rebuild behavior for stores that do not yet have a host-owned
/// recovery flow. New module integrations must use [`check_integrity`] and fail without mutation.
pub fn check_integrity_with_legacy_rebuild(
    data_root: &Path,
    db_path: &Path,
) -> IntegrityCheckResult {
    let result = check_integrity(data_root, db_path);
    if !matches!(result, IntegrityCheckResult::Ok) {
        let _ = try_backup_corrupt_file(data_root, db_path);
    }
    result
}

/// Back up a corrupt/damaged file by moving (renaming) it into the backups directory.
/// Returns the destination path on success.
fn try_backup_corrupt_file(data_root: &Path, db_path: &Path) -> Option<PathBuf> {
    let timestamp = chrono::Utc::now().format("%Y-%m-%dT%H_%M_%SZ").to_string();
    let backup_dir = backup::backups_root(data_root).join(format!("corrupted-{timestamp}"));
    if std::fs::create_dir_all(&backup_dir).is_err() {
        return None;
    }
    let file_name = db_path.file_name()?;
    let dest = backup_dir.join(file_name);
    // Try rename first (atomic, same filesystem).
    if std::fs::rename(db_path, &dest).is_ok() {
        // Also move WAL/SHM siblings if they exist.
        let wal = db_path.with_extension("sqlite3-wal");
        let shm = db_path.with_extension("sqlite3-shm");
        if wal.exists() {
            let _ = std::fs::rename(&wal, backup_dir.join(wal.file_name().unwrap()));
        }
        if shm.exists() {
            let _ = std::fs::rename(&shm, backup_dir.join(shm.file_name().unwrap()));
        }
        tracing::info!(
            src = %db_path.display(),
            dest = %dest.display(),
            "corrupt database file backed up"
        );
        return Some(dest);
    }
    // Rename failed (cross-device?) — try copy + remove.
    if std::fs::copy(db_path, &dest).is_ok() {
        let _ = std::fs::remove_file(db_path);
        return Some(dest);
    }
    None
}

/// Update the schema manifest after successful migration/open.
///
/// On failure, logs a warning—manifest is advisory, not critical.
pub fn try_update_manifest(
    data_root: &Path,
    domain_name: &str,
    version: i64,
    state: DatabaseState,
) {
    let result = (|| -> Result<(), MigrationError> {
        manifest::update_manifest(data_root, env!("CARGO_PKG_VERSION"), |manifest| {
            let preserved_rebuild_reason = if state == DatabaseState::Ready {
                manifest
                    .databases
                    .get(domain_name)
                    .filter(|entry| entry.status == DatabaseState::Rebuilt)
                    .and_then(|entry| entry.reason.clone())
            } else {
                None
            };
            manifest.set_database(
                domain_name,
                version,
                if preserved_rebuild_reason.is_some() {
                    DatabaseState::Rebuilt
                } else {
                    state
                },
                preserved_rebuild_reason,
            );
        })?;
        backup::cleanup_old_backups(data_root)?;
        Ok(())
    })();
    if let Err(e) = result {
        tracing::warn!(
            domain = domain_name,
            error = %e,
            "manifest update failed"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::SchemaManifest;
    use tempfile::TempDir;

    fn create_valid_db(path: &Path) {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "CREATE TABLE t (id INTEGER PRIMARY KEY);
             PRAGMA user_version = 1;",
        )
        .unwrap();
    }

    fn create_corrupt_db(path: &Path) {
        // Write garbage that SQLite will try to open but fail integrity check.
        std::fs::write(path, b"SQLite format 3\x00garbage_that_corrupts_the_header_and_pages_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx").unwrap();
    }

    #[test]
    fn future_schema_requires_an_explicit_read_only_contract() {
        assert_eq!(
            check_version_compatibility(4, 3, &[]),
            VersionCompatibility::Current
        );
        assert_eq!(
            check_version_compatibility(4, 4, &[]),
            VersionCompatibility::Current
        );
        assert_eq!(
            check_version_compatibility(4, 5, &[]),
            VersionCompatibility::TooNew
        );
        assert_eq!(
            check_version_compatibility(4, 5, &[6]),
            VersionCompatibility::TooNew
        );
        assert_eq!(
            check_version_compatibility(4, 6, &[6]),
            VersionCompatibility::ReadOnlyDegraded
        );
    }

    #[test]
    fn required_backup_failure_preserves_source_schema_and_rows() {
        let tmp = TempDir::new().unwrap();
        let db = tmp.path().join("source.sqlite3");
        create_valid_db(&db);
        let source = Connection::open(&db).unwrap();
        source.execute("INSERT INTO t VALUES (7)", []).unwrap();
        std::fs::write(backup::backups_root(tmp.path()), b"blocked directory").unwrap();

        assert!(require_backup(tmp.path(), &db).is_err());
        assert_eq!(
            source
                .query_row("SELECT id FROM t", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            7
        );
        assert_eq!(
            source
                .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert!(db.exists());
    }

    #[test]
    fn zero_version_customer_schema_is_not_fresh() {
        let connection = Connection::open_in_memory().unwrap();
        assert!(!has_user_schema(&connection).unwrap());
        connection
            .execute_batch("CREATE TABLE customer_data(value TEXT)")
            .unwrap();
        assert!(has_user_schema(&connection).unwrap());
        assert_eq!(
            connection
                .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn integrity_check_passes_for_valid_db() {
        let tmp = TempDir::new().unwrap();
        let db = tmp.path().join("good.sqlite3");
        create_valid_db(&db);
        let result = check_integrity(tmp.path(), &db);
        assert!(matches!(result, IntegrityCheckResult::Ok));
    }

    #[test]
    fn ready_update_preserves_recorded_quarantine_location() {
        let tmp = TempDir::new().unwrap();
        let reason = "original data preserved at /tmp/quarantine";
        let mut manifest = SchemaManifest::new("0.1.0");
        manifest.set_database(
            "automations",
            0,
            DatabaseState::Rebuilt,
            Some(reason.to_owned()),
        );
        crate::manifest::write_manifest(tmp.path(), &manifest).unwrap();

        try_update_manifest(tmp.path(), "automations", 9, DatabaseState::Ready);

        let updated = crate::manifest::read_manifest(tmp.path()).unwrap().unwrap();
        let entry = &updated.databases["automations"];
        assert_eq!(entry.version, 9);
        assert_eq!(entry.status, DatabaseState::Rebuilt);
        assert_eq!(entry.reason.as_deref(), Some(reason));
    }

    #[test]
    fn integrity_check_detects_corruption() {
        let tmp = TempDir::new().unwrap();
        let db = tmp.path().join("bad.sqlite3");
        create_corrupt_db(&db);
        let result = check_integrity(tmp.path(), &db);
        // Should be Corrupted or Unopenable (depends on how SQLite handles it).
        assert!(!matches!(result, IntegrityCheckResult::Ok));
        assert!(
            db.exists(),
            "an integrity check must not move customer data"
        );
    }

    #[test]
    fn integrity_check_handles_missing_file() {
        let tmp = TempDir::new().unwrap();
        let db = tmp.path().join("nonexistent.sqlite3");
        let result = check_integrity(tmp.path(), &db);
        // Missing file → Unopenable (SQLite will create it on open with READ_ONLY flag → error).
        assert!(matches!(result, IntegrityCheckResult::Unopenable));
    }

    #[test]
    fn explicitly_named_legacy_rebuild_moves_corrupt_data() {
        let tmp = TempDir::new().unwrap();
        let db = tmp.path().join("bad.sqlite3");
        create_corrupt_db(&db);

        let result = check_integrity_with_legacy_rebuild(tmp.path(), &db);

        assert!(!matches!(result, IntegrityCheckResult::Ok));
        assert!(!db.exists());
    }

    /// Independently qualifies native hot-journal recovery. Unlike the RSS commit barrier, this
    /// child has no competing reader: its small cache spills uncommitted database pages to disk.
    #[test]
    fn writable_open_recovers_hot_journal_after_readonly_rollback_error() {
        const CHILD_ROOT: &str = "CATALYST_HOT_JOURNAL_CHILD_ROOT";
        const CASE: &str =
            "envelope::tests::writable_open_recovers_hot_journal_after_readonly_rollback_error";
        if let Some(root) = std::env::var_os(CHILD_ROOT) {
            let root = PathBuf::from(root);
            let connection = Connection::open(root.join("history.sqlite3")).unwrap();
            connection
                .execute_batch(
                    "PRAGMA cache_size=5; PRAGMA cache_spill=ON;
                 BEGIN IMMEDIATE; PRAGMA user_version=8;
                 UPDATE customer_history SET owner='uncommitted',content=randomblob(4096);",
                )
                .unwrap();
            // The transaction deliberately remains open. This signal follows the real writes,
            // and the parent separately requires the native journal's durable magic header.
            std::fs::write(root.join("writes-finished"), b"uncommitted").unwrap();
            loop {
                std::thread::park();
            }
        }

        struct ChildGuard(std::process::Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        let root = TempDir::new().unwrap();
        let database = root.path().join("history.sqlite3");
        let connection = Connection::open(&database).unwrap();
        connection
            .execute_batch(
                "PRAGMA journal_mode=DELETE; PRAGMA user_version=7;
             CREATE TABLE customer_history(id INTEGER PRIMARY KEY, owner TEXT, content BLOB);
             WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<256)
             INSERT INTO customer_history SELECT n,'original',zeroblob(4096) FROM ids;",
            )
            .unwrap();
        drop(connection);

        let mut child = ChildGuard(
            std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", CASE, "--nocapture"])
                .env(CHILD_ROOT, root.path())
                .stdout(std::process::Stdio::null())
                .spawn()
                .unwrap(),
        );
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let journal = root.path().join("history.sqlite3-journal");
        loop {
            assert!(
                child.0.try_wait().unwrap().is_none(),
                "hot-journal child exited before interruption"
            );
            if root.path().join("writes-finished").is_file() {
                let bytes = std::fs::read(&journal).unwrap();
                assert!(bytes.len() > 512);
                assert!(
                    bytes.starts_with(&[0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]),
                    "cache spill must have synced a real rollback journal"
                );
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "hot-journal child did not finish its writes"
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        child.0.kill().unwrap();
        assert!(!child.0.wait().unwrap().success());

        // No writable connection touches the source between the kill and this production helper.
        let error = read_schema_version(&database).unwrap_err();
        assert!(matches!(error, rusqlite::Error::SqliteFailure(error, _)
            if error.extended_code == rusqlite::ffi::SQLITE_READONLY_ROLLBACK));
        assert_eq!(read_schema_version_for_open(&database).unwrap(), 7);
        assert_eq!(read_schema_version_for_open(&database).unwrap(), 7);
        let recovered =
            Connection::open_with_flags(&database, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                .unwrap();
        assert_eq!(recovered.query_row(
            "SELECT count(*) FROM customer_history WHERE owner='original' AND content=zeroblob(4096)",
            [], |row| row.get::<_, i64>(0)).unwrap(), 256);
        assert_eq!(
            recovered
                .query_row("SELECT count(*) FROM customer_history", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            256
        );
        assert_eq!(
            recovered
                .query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
        assert!(!journal.exists());
        assert!(!root.path().join(".schema-backups").exists());
    }
}

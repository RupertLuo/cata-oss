//! Pre-migration backup using the SQLite Online Backup API.
//!
//! Backups are stored under `<data_root>/.schema-backups/<timestamp>/`.
//! Each upgrade event creates a new timestamped directory.
//! Old backup sets are rotated, keeping only the most recent 3.

use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use rusqlite::Connection;

use crate::MigrationError;

/// Directory name for backup storage, relative to the data root.
const BACKUPS_DIR: &str = ".schema-backups";

/// Maximum number of backup sets (timestamped directories) to retain.
const MAX_BACKUP_SETS: usize = 3;

/// Create a backup of the database file at `db_path` into the backup directory
/// under `data_root`.
///
/// Returns the path to the backup file on success.
///
/// Uses the SQLite backup API to ensure a consistent snapshot even if the
/// database is being written to concurrently (WAL mode).
pub fn backup_before_migrate(data_root: &Path, db_path: &Path) -> Result<PathBuf, MigrationError> {
    // Microsecond resolution (matching the quarantine path in `escape.rs`) so an interrupted
    // migration that resumes within the same wall-clock second still reserves a fresh backup
    // destination instead of colliding with the prior attempt's snapshot.
    let timestamp = Utc::now().format("%Y-%m-%dT%H_%M_%S_%6fZ").to_string();
    backup_before_migrate_at(data_root, db_path, &timestamp)
}

fn backup_before_migrate_at(
    data_root: &Path,
    db_path: &Path,
    timestamp: &str,
) -> Result<PathBuf, MigrationError> {
    let backup_set_dir = data_root.join(BACKUPS_DIR).join(timestamp);
    fs::create_dir_all(&backup_set_dir)?;

    let file_name = db_path
        .file_name()
        .ok_or_else(|| MigrationError::BackupFailed("db_path has no filename".into()))?;
    let backup_path = backup_set_dir.join(file_name);

    // Open source database in read-only mode for backup.
    let src = Connection::open_with_flags(db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    // Reserve the destination atomically: same-second retries must never overwrite a snapshot.
    let destination = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&backup_path)
        .map_err(|error| {
            MigrationError::BackupFailed(format!("cannot reserve backup destination: {error}"))
        })?;
    drop(destination);

    let result = (|| -> Result<(), MigrationError> {
        let mut dst = Connection::open(&backup_path)?;
        let backup = rusqlite::backup::Backup::new(&src, &mut dst)?;
        // Copy all pages in one step (no progress callback needed for typical DB sizes).
        backup.run_to_completion(256, std::time::Duration::from_millis(50), None)?;
        drop(backup);
        drop(dst);

        // Verify backup integrity with a quick check.
        let verify_conn =
            Connection::open_with_flags(&backup_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let integrity: String =
            verify_conn.query_row("PRAGMA integrity_check(1)", [], |row| row.get(0))?;
        if integrity != "ok" {
            return Err(MigrationError::BackupFailed(format!(
                "backup integrity check failed: {integrity}"
            )));
        }
        Ok(())
    })();
    if let Err(error) = result {
        // Only this call's newly reserved file is eligible for failure cleanup.
        let _ = fs::remove_file(&backup_path);
        return Err(error);
    }

    tracing::info!(
        domain = %file_name.to_string_lossy(),
        backup = %backup_path.display(),
        "pre-migration backup created"
    );

    Ok(backup_path)
}

/// Remove old backup sets, keeping only the most recent `MAX_BACKUP_SETS`.
///
/// Backup sets are timestamped directories sorted lexicographically (which
/// equals chronological order for the ISO 8601 format used).
pub fn cleanup_old_backups(data_root: &Path) -> Result<(), MigrationError> {
    cleanup_old_backups_with_limit(data_root, MAX_BACKUP_SETS)
}

/// Internal implementation allowing configurable limit for testing.
pub(crate) fn cleanup_old_backups_with_limit(
    data_root: &Path,
    max_sets: usize,
) -> Result<(), MigrationError> {
    let backups_dir = data_root.join(BACKUPS_DIR);
    if !backups_dir.exists() {
        return Ok(());
    }

    let mut dirs: Vec<PathBuf> = Vec::new();
    for entry in fs::read_dir(&backups_dir)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            dirs.push(entry.path());
        }
    }

    // Sort lexicographically (ISO timestamps sort chronologically).
    dirs.sort();

    // Remove oldest sets beyond the limit.
    if dirs.len() > max_sets {
        let to_remove = dirs.len() - max_sets;
        for dir in &dirs[..to_remove] {
            tracing::info!(path = %dir.display(), "removing old backup set");
            fs::remove_dir_all(dir)?;
        }
    }

    Ok(())
}

/// Return the path to the backups root directory.
pub fn backups_root(data_root: &Path) -> PathBuf {
    data_root.join(BACKUPS_DIR)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    /// Helper: create a simple test database with a table and some data.
    fn create_test_db(path: &Path) {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            CREATE TABLE test_data (id INTEGER PRIMARY KEY, value TEXT);
            INSERT INTO test_data (value) VALUES ('hello');
            INSERT INTO test_data (value) VALUES ('world');
            PRAGMA user_version = 3;
            ",
        )
        .unwrap();
    }

    #[test]
    fn backup_creates_valid_copy() {
        let tmp = TempDir::new().unwrap();
        let data_root = tmp.path();
        let db_path = data_root.join("test-v1.sqlite3");
        create_test_db(&db_path);

        let backup_path = backup_before_migrate(data_root, &db_path).unwrap();

        assert!(backup_path.exists());
        assert!(backup_path.to_string_lossy().contains(".schema-backups"));

        // Verify backup content matches.
        let conn = Connection::open(&backup_path).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, 3);

        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM test_data", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 2);
    }

    #[test]
    fn backup_fails_for_nonexistent_db() {
        let tmp = TempDir::new().unwrap();
        let db_path = tmp.path().join("nonexistent.sqlite3");
        let result = backup_before_migrate(tmp.path(), &db_path);
        assert!(result.is_err());
    }

    #[test]
    fn backup_rejects_existing_snapshot_without_overwrite() {
        let tmp = TempDir::new().unwrap();
        let db_path = tmp.path().join("test-v1.sqlite3");
        create_test_db(&db_path);
        let source = Connection::open(&db_path).unwrap();
        source
            .execute("UPDATE test_data SET value = 'A' WHERE id = 1", [])
            .unwrap();
        let timestamp = "2026-09-09T12_00_00Z";
        let backup_path = backup_before_migrate_at(tmp.path(), &db_path, timestamp).unwrap();
        let original_snapshot = fs::read(&backup_path).unwrap();

        source
            .execute("UPDATE test_data SET value = 'B' WHERE id = 1", [])
            .unwrap();
        let result = backup_before_migrate_at(tmp.path(), &db_path, timestamp);
        assert!(
            matches!(result, Err(MigrationError::BackupFailed(_))),
            "a same-second retry must preserve the existing snapshot: {result:?}"
        );

        assert_eq!(fs::read(&backup_path).unwrap(), original_snapshot);
        let backup =
            Connection::open_with_flags(&backup_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                .unwrap();
        for (connection, expected) in [(&backup, "A"), (&source, "B")] {
            let value: String = connection
                .query_row("SELECT value FROM test_data WHERE id = 1", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(value, expected);
        }
    }

    #[test]
    fn cleanup_keeps_most_recent_sets() {
        let tmp = TempDir::new().unwrap();
        let data_root = tmp.path();
        let backups = data_root.join(BACKUPS_DIR);

        // Create 5 fake backup sets.
        for i in 1..=5 {
            let dir = backups.join(format!("2026-08-{i:02}T12_00_00Z"));
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("test.sqlite3"), b"fake").unwrap();
        }

        // Keep only 3.
        cleanup_old_backups_with_limit(data_root, 3).unwrap();

        let remaining: Vec<_> = fs::read_dir(&backups)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            .collect();

        assert_eq!(remaining.len(), 3);

        // The oldest two (01, 02) should be gone.
        assert!(!backups.join("2026-08-01T12_00_00Z").exists());
        assert!(!backups.join("2026-08-02T12_00_00Z").exists());
        // The newest three (03, 04, 05) should remain.
        assert!(backups.join("2026-08-03T12_00_00Z").exists());
        assert!(backups.join("2026-08-04T12_00_00Z").exists());
        assert!(backups.join("2026-08-05T12_00_00Z").exists());
    }

    #[test]
    fn cleanup_no_op_when_below_limit() {
        let tmp = TempDir::new().unwrap();
        let data_root = tmp.path();
        let backups = data_root.join(BACKUPS_DIR);

        // Create only 2 sets.
        for i in 1..=2 {
            let dir = backups.join(format!("2026-08-{i:02}T12_00_00Z"));
            fs::create_dir_all(&dir).unwrap();
        }

        cleanup_old_backups_with_limit(data_root, 3).unwrap();

        let remaining: Vec<_> = fs::read_dir(&backups)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            .collect();
        assert_eq!(remaining.len(), 2);
    }

    #[test]
    fn cleanup_handles_missing_dir() {
        let tmp = TempDir::new().unwrap();
        // No .schema-backups dir exists — should not error.
        let result = cleanup_old_backups_with_limit(tmp.path(), 3);
        assert!(result.is_ok());
    }
}

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rusqlite::{
    Connection, OptionalExtension, Transaction, TransactionBehavior, params, types::Type,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::{BrokerReport, BrokerReportDownload, BrokerReportPage, BrokerReportPageSource};

const DATABASE_NAME: &str = "broker-reports.sqlite3";
const SCHEMA_VERSION: i64 = 2;
const MAX_PAGE_SIZE: usize = 200;

#[cfg(test)]
const SCHEMA_V1: &str = r#"
CREATE TABLE reports (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL CHECK (trim(title) <> ''),
  report_date TEXT,
  institution TEXT,
  author TEXT,
  report_type TEXT,
  ts_code TEXT,
  security_name TEXT,
  industry_name TEXT,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  content_version TEXT NOT NULL CHECK (trim(content_version) <> ''),
  read_at_ms INTEGER CHECK (read_at_ms IS NULL OR read_at_ms > 0),
  last_read_at_ms INTEGER CHECK (last_read_at_ms IS NULL OR last_read_at_ms > 0),
  downloaded_content_version TEXT,
  downloaded_at_ms INTEGER,
  downloaded_size_bytes INTEGER,
  downloaded_sha256 TEXT,
  CHECK (
    (downloaded_content_version IS NULL AND downloaded_at_ms IS NULL
      AND downloaded_size_bytes IS NULL AND downloaded_sha256 IS NULL)
    OR
    (downloaded_content_version IS NOT NULL
      AND downloaded_at_ms IS NOT NULL AND downloaded_at_ms > 0
      AND downloaded_size_bytes IS NOT NULL AND downloaded_size_bytes > 0
      AND downloaded_sha256 IS NOT NULL AND length(downloaded_sha256) = 64)
  ),
  CHECK ((read_at_ms IS NULL) = (last_read_at_ms IS NULL))
);
CREATE INDEX reports_recently_read
  ON reports(last_read_at_ms DESC, id DESC) WHERE last_read_at_ms IS NOT NULL;
CREATE TABLE sync_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  change_cursor TEXT,
  last_synced_at_ms INTEGER
);
INSERT INTO sync_state VALUES (1, NULL, NULL);
PRAGMA user_version = 1;
"#;

const SCHEMA_V2: &str = r#"
CREATE TABLE reports (
  row_id INTEGER PRIMARY KEY,
  account_id TEXT CHECK (
    account_id IS NULL OR (length(account_id) BETWEEN 1 AND 512 AND instr(account_id, char(0)) = 0)
  ),
  id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (trim(title) <> ''),
  report_date TEXT,
  institution TEXT,
  author TEXT,
  report_type TEXT,
  ts_code TEXT,
  security_name TEXT,
  industry_name TEXT,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  content_version TEXT NOT NULL CHECK (trim(content_version) <> ''),
  read_at_ms INTEGER CHECK (read_at_ms IS NULL OR read_at_ms > 0),
  last_read_at_ms INTEGER CHECK (last_read_at_ms IS NULL OR last_read_at_ms > 0),
  downloaded_content_version TEXT,
  downloaded_at_ms INTEGER,
  downloaded_size_bytes INTEGER,
  downloaded_sha256 TEXT,
  CHECK (
    (downloaded_content_version IS NULL AND downloaded_at_ms IS NULL
      AND downloaded_size_bytes IS NULL AND downloaded_sha256 IS NULL)
    OR
    (downloaded_content_version IS NOT NULL
      AND downloaded_at_ms IS NOT NULL AND downloaded_at_ms > 0
      AND downloaded_size_bytes IS NOT NULL AND downloaded_size_bytes > 0
      AND downloaded_sha256 IS NOT NULL AND length(downloaded_sha256) = 64)
  ),
  CHECK ((read_at_ms IS NULL) = (last_read_at_ms IS NULL))
);
CREATE UNIQUE INDEX reports_owner_identity
  ON reports(coalesce(account_id, ''), id);
CREATE INDEX reports_recently_read
  ON reports(account_id, last_read_at_ms DESC, id DESC) WHERE last_read_at_ms IS NOT NULL;
CREATE TABLE sync_state (
  row_id INTEGER PRIMARY KEY,
  account_id TEXT UNIQUE CHECK (
    account_id IS NULL OR (length(account_id) BETWEEN 1 AND 512 AND instr(account_id, char(0)) = 0)
  ),
  change_cursor TEXT,
  last_synced_at_ms INTEGER
);
PRAGMA user_version = 2;
"#;

const MIGRATE_V1_TO_V2: &str = r#"
BEGIN IMMEDIATE;
ALTER TABLE reports RENAME TO reports_v1;
ALTER TABLE sync_state RENAME TO sync_state_v1;
DROP INDEX reports_recently_read;
CREATE TABLE reports (
  row_id INTEGER PRIMARY KEY,
  account_id TEXT CHECK (
    account_id IS NULL OR (length(account_id) BETWEEN 1 AND 512 AND instr(account_id, char(0)) = 0)
  ),
  id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (trim(title) <> ''),
  report_date TEXT,
  institution TEXT,
  author TEXT,
  report_type TEXT,
  ts_code TEXT,
  security_name TEXT,
  industry_name TEXT,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  content_version TEXT NOT NULL CHECK (trim(content_version) <> ''),
  read_at_ms INTEGER CHECK (read_at_ms IS NULL OR read_at_ms > 0),
  last_read_at_ms INTEGER CHECK (last_read_at_ms IS NULL OR last_read_at_ms > 0),
  downloaded_content_version TEXT,
  downloaded_at_ms INTEGER,
  downloaded_size_bytes INTEGER,
  downloaded_sha256 TEXT,
  CHECK (
    (downloaded_content_version IS NULL AND downloaded_at_ms IS NULL
      AND downloaded_size_bytes IS NULL AND downloaded_sha256 IS NULL)
    OR
    (downloaded_content_version IS NOT NULL
      AND downloaded_at_ms IS NOT NULL AND downloaded_at_ms > 0
      AND downloaded_size_bytes IS NOT NULL AND downloaded_size_bytes > 0
      AND downloaded_sha256 IS NOT NULL AND length(downloaded_sha256) = 64)
  ),
  CHECK ((read_at_ms IS NULL) = (last_read_at_ms IS NULL))
);
INSERT INTO reports (
  account_id, id, title, report_date, institution, author, report_type, ts_code,
  security_name, industry_name, size_bytes, content_version, read_at_ms, last_read_at_ms,
  downloaded_content_version, downloaded_at_ms, downloaded_size_bytes, downloaded_sha256
)
SELECT NULL, id, title, report_date, institution, author, report_type, ts_code,
  security_name, industry_name, size_bytes, content_version, read_at_ms, last_read_at_ms,
  downloaded_content_version, downloaded_at_ms, downloaded_size_bytes, downloaded_sha256
FROM reports_v1;
CREATE UNIQUE INDEX reports_owner_identity
  ON reports(coalesce(account_id, ''), id);
CREATE INDEX reports_recently_read
  ON reports(account_id, last_read_at_ms DESC, id DESC) WHERE last_read_at_ms IS NOT NULL;
CREATE TABLE sync_state (
  row_id INTEGER PRIMARY KEY,
  account_id TEXT UNIQUE CHECK (
    account_id IS NULL OR (length(account_id) BETWEEN 1 AND 512 AND instr(account_id, char(0)) = 0)
  ),
  change_cursor TEXT,
  last_synced_at_ms INTEGER
);
INSERT INTO sync_state(account_id, change_cursor, last_synced_at_ms)
SELECT NULL, change_cursor, last_synced_at_ms FROM sync_state_v1 WHERE singleton = 1;
DROP TABLE reports_v1;
DROP TABLE sync_state_v1;
PRAGMA user_version = 2;
COMMIT;
"#;

#[derive(Debug)]
pub(crate) struct BrokerReportStore {
    connection: Mutex<Connection>,
    pub(crate) root: PathBuf,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct DownloadRecord {
    pub(crate) content_version: String,
    pub(crate) downloaded_at_ms: i64,
    pub(crate) size_bytes: u64,
    pub(crate) sha256: String,
}

impl BrokerReportStore {
    pub(crate) fn open(root: impl AsRef<Path>) -> Result<Self, StoreError> {
        let root = root.as_ref().to_path_buf();
        std::fs::create_dir_all(&root)?;
        let database_path = root.join(DATABASE_NAME);
        if !database_path.exists() {
            remove_legacy_storage(&root)?;
        }
        std::fs::create_dir_all(root.join("downloads"))?;
        std::fs::create_dir_all(root.join("staging"))?;

        // The WAL and shared-memory sibling paths can cross MAX_PATH even when the database path
        // itself does not. Canonicalization supplies the verbatim Windows path prefix.
        #[cfg(windows)]
        let root = std::fs::canonicalize(&root)?;
        let database_path = root.join(DATABASE_NAME);

        // Detection preserves source data; recovery requires explicit host confirmation.
        if database_path.exists() {
            // Unknown extensions in a future schema are incompatibility, not corruption.
            if let Ok(version) =
                migration_support::envelope::read_schema_version_for_open(&database_path)
            {
                if version > SCHEMA_VERSION {
                    return Err(StoreError::SchemaTooNew(version));
                }
            }
            if !matches!(
                migration_support::envelope::check_integrity(&root, &database_path),
                migration_support::envelope::IntegrityCheckResult::Ok
            ) {
                return Err(migration_support::MigrationError::IntegrityCheckFailed.into());
            }
        }

        let connection = Connection::open(&database_path)?;
        connection.busy_timeout(Duration::from_secs(5))?;
        connection.pragma_update(None, "foreign_keys", "ON")?;
        let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if migration_support::envelope::check_version_compatibility(SCHEMA_VERSION, version, &[])
            == migration_support::envelope::VersionCompatibility::TooNew
        {
            return Err(StoreError::SchemaTooNew(version));
        }
        // A verified backup is required before changing an existing schema.
        if version < SCHEMA_VERSION
            && (version > 0 || migration_support::envelope::has_user_schema(&connection)?)
        {
            migration_support::envelope::require_backup(&root, &database_path)?;
        }

        if version == 1 && !has_last_read_time(&connection)? {
            drop(connection);
            remove_pre_release_storage(&root)?;
            return Self::open(&root);
        }

        if version == 0 {
            connection.execute_batch(SCHEMA_V2)?;
        } else if version == 1 {
            connection.execute_batch(MIGRATE_V1_TO_V2)?;
        }

        let _ = connection.pragma_update(None, "journal_mode", "WAL");

        // Post-migration manifest update (advisory).
        migration_support::envelope::try_update_manifest(
            &root,
            "broker-reports",
            SCHEMA_VERSION,
            migration_support::manifest::DatabaseState::Ready,
        );

        Ok(Self {
            connection: Mutex::new(connection),
            root,
        })
    }

    #[cfg(test)]
    pub(crate) fn database_path(&self) -> PathBuf {
        self.root.join(DATABASE_NAME)
    }

    pub(crate) fn history(
        &self,
        account_id: &str,
        before: Option<&str>,
        limit: usize,
    ) -> Result<BrokerReportPage, StoreError> {
        validate_account_id(account_id)?;
        validate_limit(limit)?;
        let cursor = before.map(LocalCursor::decode).transpose()?;
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT id, title, report_date, institution, author, report_type, ts_code,
                    security_name, industry_name, size_bytes, content_version, read_at_ms,
                    last_read_at_ms,
                    downloaded_content_version, downloaded_at_ms, downloaded_size_bytes,
                    downloaded_sha256
             FROM reports
             WHERE account_id = ?1 AND (
               ?2 IS NULL
                OR (
                  ?3 = 1 AND (
                    report_date IS NULL
                    OR report_date < ?2
                    OR (report_date = ?2 AND id < ?4)
                  )
                )
                OR (?3 = 0 AND report_date IS NULL AND id < ?4)
             )
             ORDER BY report_date IS NOT NULL DESC, report_date DESC, id DESC
             LIMIT ?5",
        )?;
        let cursor_date = cursor
            .as_ref()
            .and_then(|value| value.report_date.as_deref());
        let cursor_id = cursor.as_ref().map(|value| value.id.as_str());
        let mut data = statement
            .query_map(
                params![
                    account_id,
                    cursor_date,
                    i64::from(cursor_date.is_some()),
                    cursor_id,
                    i64::try_from(limit + 1).expect("page size is bounded"),
                ],
                map_report,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        let has_more = data.len() > limit;
        data.truncate(limit);
        let next_cursor = if has_more {
            data.last()
                .map(LocalCursor::from_report)
                .map(|cursor| cursor.encode())
                .transpose()?
        } else {
            None
        };
        Ok(BrokerReportPage {
            data,
            next_cursor,
            source: BrokerReportPageSource::LocalHistory,
        })
    }

    pub(crate) fn recent_page(
        &self,
        account_id: &str,
        before: Option<&str>,
        limit: usize,
    ) -> Result<BrokerReportPage, StoreError> {
        validate_account_id(account_id)?;
        validate_limit(limit)?;
        let cursor = before.map(RecentCursor::decode).transpose()?;
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT id, title, report_date, institution, author, report_type, ts_code,
                    security_name, industry_name, size_bytes, content_version, read_at_ms,
                    last_read_at_ms,
                    downloaded_content_version, downloaded_at_ms, downloaded_size_bytes,
                    downloaded_sha256
             FROM reports
             WHERE account_id = ?1
               AND last_read_at_ms IS NOT NULL
               AND (
                 ?2 IS NULL
                 OR last_read_at_ms < ?2
                 OR (last_read_at_ms = ?2 AND id < ?3)
               )
             ORDER BY last_read_at_ms DESC, id DESC
             LIMIT ?4",
        )?;
        let cursor_time = cursor.as_ref().map(|value| value.last_read_at_ms);
        let cursor_id = cursor.as_ref().map(|value| value.id.as_str());
        let mut data = statement
            .query_map(
                params![
                    account_id,
                    cursor_time,
                    cursor_id,
                    i64::try_from(limit + 1).expect("page size is bounded"),
                ],
                map_report,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        let has_more = data.len() > limit;
        data.truncate(limit);
        let next_cursor = if has_more {
            data.last()
                .map(RecentCursor::from_report)
                .transpose()?
                .map(|cursor| cursor.encode())
                .transpose()?
        } else {
            None
        };
        Ok(BrokerReportPage {
            data,
            next_cursor,
            source: BrokerReportPageSource::LocalHistory,
        })
    }

    pub(crate) fn local_search(
        &self,
        account_id: &str,
        query: &str,
        limit: usize,
    ) -> Result<Vec<BrokerReport>, StoreError> {
        validate_account_id(account_id)?;
        validate_limit(limit)?;
        let query = query.trim();
        if query.is_empty() {
            return Ok(Vec::new());
        }
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT id, title, report_date, institution, author, report_type, ts_code,
                    security_name, industry_name, size_bytes, content_version, read_at_ms,
                    last_read_at_ms,
                    downloaded_content_version, downloaded_at_ms, downloaded_size_bytes,
                    downloaded_sha256
             FROM reports
             WHERE account_id = ?1 AND instr(lower(
                     title || ' ' || coalesce(institution, '') || ' '
                     || coalesce(author, '') || ' ' || coalesce(report_type, '') || ' '
                     || coalesce(ts_code, '') || ' ' || coalesce(security_name, '') || ' '
                     || coalesce(industry_name, '')
                   ), lower(?2)) > 0
             ORDER BY report_date IS NOT NULL DESC, report_date DESC, id DESC
             LIMIT ?3",
        )?;
        statement
            .query_map(
                params![
                    account_id,
                    query,
                    i64::try_from(limit).expect("page size is bounded")
                ],
                map_report,
            )?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)
    }

    pub(crate) fn report(
        &self,
        account_id: &str,
        id: &str,
    ) -> Result<Option<BrokerReport>, StoreError> {
        validate_account_id(account_id)?;
        self.connection()?
            .query_row(
                "SELECT id, title, report_date, institution, author, report_type, ts_code,
                        security_name, industry_name, size_bytes, content_version, read_at_ms,
                        last_read_at_ms,
                        downloaded_content_version, downloaded_at_ms, downloaded_size_bytes,
                        downloaded_sha256
                 FROM reports WHERE account_id = ?1 AND id = ?2",
                params![account_id, id],
                map_report,
            )
            .optional()
            .map_err(StoreError::from)
    }

    pub(crate) fn upsert_visible_page(
        &self,
        account_id: &str,
        reports: &[BrokerReport],
    ) -> Result<(), StoreError> {
        validate_account_id(account_id)?;
        let reports = normalize_reports(reports)?;
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for report in &reports {
            upsert_metadata(&transaction, account_id, report)?;
        }
        transaction.commit().map_err(StoreError::from)
    }

    pub(crate) fn apply_changes_and_cursor(
        &self,
        account_id: &str,
        reports: &[BrokerReport],
        cursor: &str,
        synced_at_ms: i64,
    ) -> Result<usize, StoreError> {
        validate_account_id(account_id)?;
        validate_sync(cursor, synced_at_ms)?;
        let reports = normalize_reports(reports)?;
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut changed = 0;
        for report in &reports {
            changed += update_existing_metadata(&transaction, account_id, report)?;
        }
        update_sync_state(&transaction, account_id, cursor, synced_at_ms)?;
        transaction.commit()?;
        Ok(changed)
    }

    pub(crate) fn replace_baseline(
        &self,
        account_id: &str,
        visible: &[BrokerReport],
        cursor: &str,
        synced_at_ms: i64,
    ) -> Result<(), StoreError> {
        validate_account_id(account_id)?;
        validate_sync(cursor, synced_at_ms)?;
        let visible = normalize_reports(visible)?;
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for report in &visible {
            upsert_metadata(&transaction, account_id, report)?;
        }
        update_sync_state(&transaction, account_id, cursor, synced_at_ms)?;
        transaction.commit().map_err(StoreError::from)
    }

    pub(crate) fn mark_read(
        &self,
        account_id: &str,
        id: &str,
        read_at_ms: i64,
    ) -> Result<(i64, i64), StoreError> {
        validate_account_id(account_id)?;
        if read_at_ms <= 0 {
            return Err(StoreError::InvalidReadTime);
        }
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = transaction.execute(
            "UPDATE reports
             SET read_at_ms = coalesce(read_at_ms, ?3),
                 last_read_at_ms = ?3
             WHERE account_id = ?1 AND id = ?2",
            params![account_id, id, read_at_ms],
        )?;
        if changed == 0 {
            return Err(StoreError::ReportNotFound);
        }
        let stored = transaction.query_row(
            "SELECT read_at_ms, last_read_at_ms FROM reports WHERE account_id = ?1 AND id = ?2",
            params![account_id, id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        transaction.commit()?;
        Ok(stored)
    }

    pub(crate) fn download_record(
        &self,
        account_id: &str,
        id: &str,
    ) -> Result<Option<DownloadRecord>, StoreError> {
        validate_account_id(account_id)?;
        self.connection()?
            .query_row(
                "SELECT downloaded_content_version, downloaded_at_ms,
                        downloaded_size_bytes, downloaded_sha256
                 FROM reports
                 WHERE account_id = ?1 AND id = ?2 AND downloaded_content_version IS NOT NULL",
                params![account_id, id],
                |row| {
                    Ok(DownloadRecord {
                        content_version: row.get(0)?,
                        downloaded_at_ms: row.get(1)?,
                        size_bytes: sqlite_u64(row.get(2)?, 2)?,
                        sha256: row.get(3)?,
                    })
                },
            )
            .optional()
            .map_err(StoreError::from)
    }

    pub(crate) fn record_download(
        &self,
        account_id: &str,
        id: &str,
        content_version: &str,
        downloaded_at_ms: i64,
        size_bytes: u64,
        sha256: &str,
    ) -> Result<(), StoreError> {
        validate_account_id(account_id)?;
        if downloaded_at_ms <= 0
            || size_bytes == 0
            || i64::try_from(size_bytes).is_err()
            || !is_sha256(sha256)
        {
            return Err(StoreError::InvalidDownload);
        }
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = transaction.execute(
            "UPDATE reports SET
               downloaded_content_version = ?3,
               downloaded_at_ms = ?4,
               downloaded_size_bytes = ?5,
               downloaded_sha256 = lower(?6)
             WHERE account_id = ?1 AND id = ?2 AND content_version = ?3",
            params![
                account_id,
                id,
                content_version,
                downloaded_at_ms,
                i64::try_from(size_bytes).expect("validated download size"),
                sha256,
            ],
        )?;
        if changed == 0 {
            return Err(StoreError::ContentVersionChanged);
        }
        transaction.commit().map_err(StoreError::from)
    }

    pub(crate) fn clear_download(
        &self,
        account_id: &str,
        id: &str,
        content_version: &str,
        sha256: &str,
    ) -> Result<bool, StoreError> {
        validate_account_id(account_id)?;
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = transaction.execute(
            "UPDATE reports SET
               downloaded_content_version = NULL,
               downloaded_at_ms = NULL,
               downloaded_size_bytes = NULL,
               downloaded_sha256 = NULL
             WHERE account_id = ?1 AND id = ?2
               AND downloaded_content_version = ?3
               AND downloaded_sha256 = ?4",
            params![account_id, id, content_version, sha256],
        )?;
        transaction.commit()?;
        Ok(changed > 0)
    }

    pub(crate) fn change_cursor(&self, account_id: &str) -> Result<Option<String>, StoreError> {
        validate_account_id(account_id)?;
        self.connection()?
            .query_row(
                "SELECT change_cursor FROM sync_state WHERE account_id = ?1",
                [account_id],
                |row| row.get(0),
            )
            .optional()
            .map(Option::flatten)
            .map_err(StoreError::from)
    }

    /// Claims only the schema-1 rows that have no owner. The caller must establish that this
    /// account is the verified legacy owner before invoking this one-way migration.
    pub(crate) fn claim_legacy_data(&self, account_id: &str) -> Result<usize, StoreError> {
        validate_account_id(account_id)?;
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        // An upgraded install can hold the same report twice: once unowned, from before the
        // account scope existed, and once under the signed-in account that re-synced it.
        // `reports_owner_identity` is UNIQUE over (coalesce(account_id,''), id), so the two
        // coexist only while one side is unowned — rewriting it collides and aborts the whole
        // claim, leaving the repository unusable on every launch instead of once.
        //
        // The account's own rows are the live ones, so a legacy duplicate is redundant and is
        // dropped rather than allowed to fail the claim.
        let claimed = transaction.execute(
            "UPDATE OR IGNORE reports SET account_id = ?1 WHERE account_id IS NULL",
            [account_id],
        )?;
        transaction.execute("DELETE FROM reports WHERE account_id IS NULL", [])?;
        // sync_state.account_id is UNIQUE and NULLs do not participate, so an unowned cursor
        // survives alongside the account's. The account's cursor is the newer one; the legacy
        // row is discarded so a stale cursor can never replace it.
        transaction.execute(
            "UPDATE OR IGNORE sync_state SET account_id = ?1 WHERE account_id IS NULL",
            [account_id],
        )?;
        transaction.execute("DELETE FROM sync_state WHERE account_id IS NULL", [])?;
        transaction.commit()?;
        Ok(claimed)
    }

    fn connection(&self) -> Result<MutexGuard<'_, Connection>, StoreError> {
        self.connection.lock().map_err(|_| StoreError::LockPoisoned)
    }

    #[cfg(test)]
    fn table_names(&self) -> Result<Vec<String>, StoreError> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT name FROM sqlite_master
             WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
             ORDER BY name",
        )?;
        statement
            .query_map([], |row| row.get(0))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)
    }
}

fn has_last_read_time(connection: &Connection) -> Result<bool, StoreError> {
    let mut statement = connection.prepare("PRAGMA table_info(reports)")?;
    let columns = statement.query_map([], |row| row.get::<_, String>(1))?;
    for column in columns {
        if column? == "last_read_at_ms" {
            return Ok(true);
        }
    }
    Ok(false)
}

fn remove_pre_release_storage(root: &Path) -> Result<(), StoreError> {
    for name in [
        DATABASE_NAME,
        "broker-reports.sqlite3-shm",
        "broker-reports.sqlite3-wal",
    ] {
        let path = root.join(name);
        if path.exists() {
            std::fs::remove_file(path)?;
        }
    }
    remove_legacy_storage(root)?;
    let session_cache = root.join("session-cache");
    if session_cache.exists() {
        std::fs::remove_dir_all(session_cache)?;
    }
    Ok(())
}

fn remove_legacy_storage(root: &Path) -> Result<(), StoreError> {
    for name in [
        "history.sqlite3",
        "history.sqlite3-shm",
        "history.sqlite3-wal",
    ] {
        let path = root.join(name);
        if path.exists() {
            std::fs::remove_file(path)?;
        }
    }
    // Downloaded PDFs are durable customer data. A missing or pre-schema database is not proof
    // that those bytes are unowned, so only disposable staging is reset here.
    let staging = root.join("staging");
    if staging.exists() {
        std::fs::remove_dir_all(staging)?;
    }
    Ok(())
}

fn validate_limit(limit: usize) -> Result<(), StoreError> {
    if !(1..=MAX_PAGE_SIZE).contains(&limit) {
        return Err(StoreError::InvalidLimit);
    }
    Ok(())
}

fn validate_account_id(account_id: &str) -> Result<(), StoreError> {
    if account_id.is_empty() || account_id.len() > 512 || account_id.contains('\0') {
        return Err(StoreError::InvalidAccountId);
    }
    Ok(())
}

fn validate_sync(cursor: &str, synced_at_ms: i64) -> Result<(), StoreError> {
    if cursor.is_empty() {
        return Err(StoreError::InvalidChangeCursor);
    }
    if synced_at_ms <= 0 {
        return Err(StoreError::InvalidSyncTime);
    }
    Ok(())
}

fn normalize_reports(reports: &[BrokerReport]) -> Result<Vec<BrokerReport>, StoreError> {
    reports.iter().map(normalize_report).collect()
}

fn normalize_report(report: &BrokerReport) -> Result<BrokerReport, StoreError> {
    let mut report = report.clone();
    report.id = report.id.trim().to_owned();
    report.title = report.title.trim().to_owned();
    report.content_version = report.content_version.trim().to_owned();
    if report.id.is_empty() {
        return Err(StoreError::InvalidReport("id"));
    }
    if report.title.is_empty() {
        return Err(StoreError::InvalidReport("title"));
    }
    if report.size_bytes == 0 || i64::try_from(report.size_bytes).is_err() {
        return Err(StoreError::InvalidReport("size_bytes"));
    }
    if report.content_version.is_empty() {
        return Err(StoreError::InvalidReport("content_version"));
    }
    if report.read_at_ms.is_some_and(|value| value <= 0) {
        return Err(StoreError::InvalidReport("read_at_ms"));
    }
    if report.last_read_at_ms.is_some_and(|value| value <= 0) {
        return Err(StoreError::InvalidReport("last_read_at_ms"));
    }
    if report.read_at_ms.is_none() != report.last_read_at_ms.is_none() {
        return Err(StoreError::InvalidReport("read_times"));
    }
    report.report_date = normalize_optional(report.report_date);
    report.institution = normalize_optional(report.institution);
    report.author = normalize_optional(report.author);
    report.report_type = normalize_optional(report.report_type);
    report.ts_code = normalize_optional(report.ts_code);
    report.security_name = normalize_optional(report.security_name);
    report.industry_name = normalize_optional(report.industry_name);
    Ok(report)
}

fn normalize_optional(value: Option<String>) -> Option<String> {
    let value = value?.trim().to_owned();
    if value.is_empty()
        || value.eq_ignore_ascii_case("unknown")
        || value.eq_ignore_ascii_case("not-applicable")
    {
        None
    } else {
        Some(value)
    }
}

fn upsert_metadata(
    transaction: &Transaction<'_>,
    account_id: &str,
    report: &BrokerReport,
) -> Result<(), StoreError> {
    let size_bytes = i64::try_from(report.size_bytes).expect("normalized report size fits SQLite");
    transaction.execute(
        "INSERT INTO reports (
           account_id, id, title, report_date, institution, author, report_type, ts_code,
           security_name, industry_name, size_bytes, content_version, read_at_ms,
           last_read_at_ms
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
         ON CONFLICT DO UPDATE SET
           title = excluded.title,
           report_date = excluded.report_date,
           institution = excluded.institution,
           author = excluded.author,
           report_type = excluded.report_type,
           ts_code = excluded.ts_code,
           security_name = excluded.security_name,
           industry_name = excluded.industry_name,
           size_bytes = excluded.size_bytes,
           content_version = excluded.content_version",
        params![
            account_id,
            &report.id,
            &report.title,
            report.report_date.as_deref(),
            report.institution.as_deref(),
            report.author.as_deref(),
            report.report_type.as_deref(),
            report.ts_code.as_deref(),
            report.security_name.as_deref(),
            report.industry_name.as_deref(),
            size_bytes,
            &report.content_version,
            report.read_at_ms,
            report.last_read_at_ms,
        ],
    )?;
    Ok(())
}

fn update_existing_metadata(
    transaction: &Transaction<'_>,
    account_id: &str,
    report: &BrokerReport,
) -> Result<usize, StoreError> {
    let size_bytes = i64::try_from(report.size_bytes).expect("normalized report size fits SQLite");
    transaction
        .execute(
            "UPDATE reports SET
               title = ?3,
               report_date = ?4,
               institution = ?5,
               author = ?6,
               report_type = ?7,
               ts_code = ?8,
               security_name = ?9,
               industry_name = ?10,
               size_bytes = ?11,
               content_version = ?12
             WHERE account_id = ?1 AND id = ?2",
            params![
                account_id,
                &report.id,
                &report.title,
                report.report_date.as_deref(),
                report.institution.as_deref(),
                report.author.as_deref(),
                report.report_type.as_deref(),
                report.ts_code.as_deref(),
                report.security_name.as_deref(),
                report.industry_name.as_deref(),
                size_bytes,
                &report.content_version,
            ],
        )
        .map_err(StoreError::from)
}

fn update_sync_state(
    transaction: &Transaction<'_>,
    account_id: &str,
    cursor: &str,
    synced_at_ms: i64,
) -> Result<(), StoreError> {
    transaction.execute(
        "INSERT INTO sync_state(account_id, change_cursor, last_synced_at_ms)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(account_id) DO UPDATE SET
           change_cursor = excluded.change_cursor,
           last_synced_at_ms = excluded.last_synced_at_ms",
        params![account_id, cursor, synced_at_ms],
    )?;
    Ok(())
}

fn map_report(row: &rusqlite::Row<'_>) -> rusqlite::Result<BrokerReport> {
    let content_version = row.get::<_, String>(10)?;
    let downloaded_content_version = row.get::<_, Option<String>>(13)?;
    let downloaded_at_ms = row.get::<_, Option<i64>>(14)?;
    let downloaded_size_bytes = row.get::<_, Option<i64>>(15)?;
    let downloaded_sha256 = row.get::<_, Option<String>>(16)?;
    let download = match (
        downloaded_content_version,
        downloaded_at_ms,
        downloaded_size_bytes,
        downloaded_sha256,
    ) {
        (Some(downloaded_version), Some(downloaded_at_ms), Some(size_bytes), Some(_)) => {
            let size_bytes = sqlite_u64(size_bytes, 15)?;
            if downloaded_version == content_version {
                BrokerReportDownload::Current {
                    downloaded_at_ms,
                    size_bytes,
                }
            } else {
                BrokerReportDownload::Outdated {
                    content_version: downloaded_version,
                    downloaded_at_ms,
                    size_bytes,
                }
            }
        }
        (None, None, None, None) => BrokerReportDownload::NotDownloaded,
        _ => {
            return Err(rusqlite::Error::InvalidQuery);
        }
    };
    Ok(BrokerReport {
        id: row.get(0)?,
        title: row.get(1)?,
        report_date: row.get(2)?,
        institution: row.get(3)?,
        author: row.get(4)?,
        report_type: row.get(5)?,
        ts_code: row.get(6)?,
        security_name: row.get(7)?,
        industry_name: row.get(8)?,
        size_bytes: sqlite_u64(row.get(9)?, 9)?,
        content_version,
        read_at_ms: row.get(11)?,
        last_read_at_ms: row.get(12)?,
        download,
    })
}

fn sqlite_u64(value: i64, column: usize) -> rusqlite::Result<u64> {
    u64::try_from(value).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(column, Type::Integer, Box::new(error))
    })
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[derive(Debug, Deserialize, Serialize)]
struct LocalCursor {
    report_date: Option<String>,
    id: String,
}

impl LocalCursor {
    fn from_report(report: &BrokerReport) -> Self {
        Self {
            report_date: report.report_date.clone(),
            id: report.id.clone(),
        }
    }

    fn encode(&self) -> Result<String, StoreError> {
        let encoded = serde_json::to_vec(self).map_err(StoreError::CursorJson)?;
        Ok(URL_SAFE_NO_PAD.encode(encoded))
    }

    fn decode(value: &str) -> Result<Self, StoreError> {
        let decoded = URL_SAFE_NO_PAD
            .decode(value)
            .map_err(|_| StoreError::InvalidCursor)?;
        serde_json::from_slice(&decoded).map_err(|_| StoreError::InvalidCursor)
    }
}

#[derive(Debug, Deserialize, Serialize)]
struct RecentCursor {
    last_read_at_ms: i64,
    id: String,
}

impl RecentCursor {
    fn from_report(report: &BrokerReport) -> Result<Self, StoreError> {
        let last_read_at_ms = report.last_read_at_ms.ok_or(StoreError::InvalidCursor)?;
        Ok(Self {
            last_read_at_ms,
            id: report.id.clone(),
        })
    }

    fn encode(&self) -> Result<String, StoreError> {
        let encoded = serde_json::to_vec(self).map_err(StoreError::CursorJson)?;
        Ok(URL_SAFE_NO_PAD.encode(encoded))
    }

    fn decode(value: &str) -> Result<Self, StoreError> {
        let decoded = URL_SAFE_NO_PAD
            .decode(value)
            .map_err(|_| StoreError::InvalidCursor)?;
        let cursor: Self =
            serde_json::from_slice(&decoded).map_err(|_| StoreError::InvalidCursor)?;
        if cursor.last_read_at_ms <= 0 || cursor.id.is_empty() {
            return Err(StoreError::InvalidCursor);
        }
        Ok(cursor)
    }
}

#[derive(Debug, Error)]
pub(crate) enum StoreError {
    #[error("pre-migration backup failed")]
    Migration(#[from] migration_support::MigrationError),
    #[error("broker_reports_store_sqlite")]
    Sqlite(#[from] rusqlite::Error),
    #[error("broker_reports_store_io")]
    Io(#[from] std::io::Error),
    #[error("broker_reports_store_schema_too_new")]
    SchemaTooNew(i64),
    #[error("broker_reports_store_lock_poisoned")]
    LockPoisoned,
    #[error("broker_reports_account_id_invalid")]
    InvalidAccountId,
    #[error("broker_reports_cursor_invalid")]
    InvalidCursor,
    #[error("broker_reports_cursor_invalid")]
    CursorJson(serde_json::Error),
    #[error("broker_reports_report_invalid:{0}")]
    InvalidReport(&'static str),
    #[error("broker_reports_history_limit_invalid")]
    InvalidLimit,
    #[error("broker_reports_read_time_invalid")]
    InvalidReadTime,
    #[error("broker_reports_change_cursor_invalid")]
    InvalidChangeCursor,
    #[error("broker_reports_sync_time_invalid")]
    InvalidSyncTime,
    #[error("broker_reports_report_not_found")]
    ReportNotFound,
    #[error("broker_reports_download_invalid")]
    InvalidDownload,
    #[error("broker_reports_content_version_changed")]
    ContentVersionChanged,
}

#[cfg(test)]
mod tests {
    use super::*;

    const ACCOUNT: &str = "account-a";
    const ID_A: &str = "rh_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const ID_B: &str = "rh_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const ID_C: &str = "rh_cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
    const VERSION_A: &str = "cv_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const VERSION_B: &str = "cv_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    #[test]
    fn creates_only_the_target_tables_and_database() {
        let root = tempfile::tempdir().unwrap();
        let store = BrokerReportStore::open(root.path()).unwrap();

        assert_eq!(store.table_names().unwrap(), vec!["reports", "sync_state"]);
        assert!(store.database_path().ends_with("broker-reports.sqlite3"));
    }

    #[cfg(windows)]
    #[test]
    fn opens_database_when_its_wal_path_exceeds_max_path() {
        let directory = tempfile::tempdir().unwrap();
        let nested_length = 259 - directory.path().as_os_str().len() - DATABASE_NAME.len() - 2;
        let root = directory.path().join("d".repeat(nested_length));
        assert_eq!(root.join(DATABASE_NAME).as_os_str().len(), 259);

        let store = BrokerReportStore::open(&root).unwrap();

        assert_eq!(store.table_names().unwrap(), vec!["reports", "sync_state"]);
    }

    #[test]
    fn rejects_half_populated_download_state() {
        let root = tempfile::tempdir().unwrap();
        let store = BrokerReportStore::open(root.path()).unwrap();
        store.upsert_visible_page(ACCOUNT, &[report(ID_A)]).unwrap();
        let connection = Connection::open(store.database_path()).unwrap();

        let result = connection.execute(
            "UPDATE reports SET downloaded_content_version = ?2 WHERE id = ?1",
            params![ID_A, VERSION_A],
        );

        assert!(result.is_err());
    }

    #[test]
    fn first_read_is_stable_and_last_read_moves_forward() {
        let root = tempfile::tempdir().unwrap();
        let store = BrokerReportStore::open(root.path()).unwrap();
        store.upsert_visible_page(ACCOUNT, &[report(ID_A)]).unwrap();

        assert_eq!(
            store.report(ACCOUNT, ID_A).unwrap().unwrap().read_at_ms,
            None
        );
        assert_eq!(store.mark_read(ACCOUNT, ID_A, 100).unwrap(), (100, 100));
        assert_eq!(store.mark_read(ACCOUNT, ID_A, 200).unwrap(), (100, 200));
        let stored = store.report(ACCOUNT, ID_A).unwrap().unwrap();
        assert_eq!(stored.read_at_ms, Some(100));
        assert_eq!(stored.last_read_at_ms, Some(200));
    }

    #[test]
    fn recent_pages_use_last_read_time_and_id_as_a_stable_cursor() {
        let root = tempfile::tempdir().unwrap();
        let store = BrokerReportStore::open(root.path()).unwrap();
        store
            .upsert_visible_page(ACCOUNT, &[report(ID_A), report(ID_B), report(ID_C)])
            .unwrap();
        store.mark_read(ACCOUNT, ID_A, 100).unwrap();
        store.mark_read(ACCOUNT, ID_B, 300).unwrap();
        store.mark_read(ACCOUNT, ID_C, 200).unwrap();

        let first = store.recent_page(ACCOUNT, None, 2).unwrap();
        assert_eq!(
            first
                .data
                .iter()
                .map(|report| report.id.as_str())
                .collect::<Vec<_>>(),
            [ID_B, ID_C]
        );
        let second = store
            .recent_page(ACCOUNT, first.next_cursor.as_deref(), 2)
            .unwrap();
        assert_eq!(
            second
                .data
                .iter()
                .map(|report| report.id.as_str())
                .collect::<Vec<_>>(),
            [ID_A]
        );
        assert!(second.next_cursor.is_none());
    }

    #[test]
    fn metadata_upsert_preserves_read_and_download_state() {
        let root = tempfile::tempdir().unwrap();
        let store = BrokerReportStore::open(root.path()).unwrap();
        store.upsert_visible_page(ACCOUNT, &[report(ID_A)]).unwrap();
        store.mark_read(ACCOUNT, ID_A, 100).unwrap();
        let connection = Connection::open(store.database_path()).unwrap();
        connection
            .execute(
                "UPDATE reports SET
                   downloaded_content_version = ?2,
                   downloaded_at_ms = 150,
                   downloaded_size_bytes = 100,
                   downloaded_sha256 = ?3
                 WHERE id = ?1",
                params![ID_A, VERSION_A, "a".repeat(64)],
            )
            .unwrap();
        drop(connection);
        let mut changed = report(ID_A);
        changed.title = "更新标题".to_owned();
        changed.content_version = VERSION_B.to_owned();

        store.upsert_visible_page(ACCOUNT, &[changed]).unwrap();

        let stored = store.report(ACCOUNT, ID_A).unwrap().unwrap();
        assert_eq!(stored.title, "更新标题");
        assert_eq!(stored.read_at_ms, Some(100));
        assert_eq!(
            stored.download,
            BrokerReportDownload::Outdated {
                content_version: VERSION_A.to_owned(),
                downloaded_at_ms: 150,
                size_bytes: 100,
            }
        );
    }

    #[test]
    fn changes_update_only_existing_reports_and_commit_the_cursor() {
        let root = tempfile::tempdir().unwrap();
        let store = BrokerReportStore::open(root.path()).unwrap();
        store.upsert_visible_page(ACCOUNT, &[report(ID_A)]).unwrap();
        let mut existing = report(ID_A);
        existing.title = "已更新".to_owned();

        let changed = store
            .apply_changes_and_cursor(ACCOUNT, &[existing, report(ID_B)], "cursor-1", 100)
            .unwrap();

        assert_eq!(changed, 1);
        assert_eq!(
            store.report(ACCOUNT, ID_A).unwrap().unwrap().title,
            "已更新"
        );
        assert!(store.report(ACCOUNT, ID_B).unwrap().is_none());
        assert_eq!(
            store.change_cursor(ACCOUNT).unwrap().as_deref(),
            Some("cursor-1")
        );
    }

    #[test]
    fn baseline_upserts_visible_reports_and_cursor_together() {
        let root = tempfile::tempdir().unwrap();
        let store = BrokerReportStore::open(root.path()).unwrap();

        store
            .replace_baseline(ACCOUNT, &[report(ID_A), report(ID_B)], "baseline-1", 100)
            .unwrap();

        assert!(store.report(ACCOUNT, ID_A).unwrap().is_some());
        assert!(store.report(ACCOUNT, ID_B).unwrap().is_some());
        assert_eq!(
            store.change_cursor(ACCOUNT).unwrap().as_deref(),
            Some("baseline-1")
        );
    }

    #[test]
    fn report_updates_and_cursor_roll_back_together() {
        let root = tempfile::tempdir().unwrap();
        let store = BrokerReportStore::open(root.path()).unwrap();
        store.upsert_visible_page(ACCOUNT, &[report(ID_A)]).unwrap();
        let connection = Connection::open(store.database_path()).unwrap();
        connection
            .execute_batch(
                "CREATE TRIGGER fail_sync
                 BEFORE INSERT ON sync_state
                 BEGIN
                   SELECT RAISE(ABORT, 'forced sync failure');
                 END;",
            )
            .unwrap();
        drop(connection);
        let mut changed = report(ID_A);
        changed.title = "不能提交".to_owned();

        assert!(
            store
                .apply_changes_and_cursor(ACCOUNT, &[changed], "cursor-1", 100)
                .is_err()
        );
        assert_eq!(
            store.report(ACCOUNT, ID_A).unwrap().unwrap().title,
            "示例研报"
        );
        assert_eq!(store.change_cursor(ACCOUNT).unwrap(), None);
    }

    #[test]
    fn normalizes_empty_and_sentinel_metadata_to_null() {
        let root = tempfile::tempdir().unwrap();
        let store = BrokerReportStore::open(root.path()).unwrap();
        let mut value = report(ID_A);
        value.author = Some(" unknown ".to_owned());
        value.institution = Some(" ".to_owned());
        value.report_type = Some("not-applicable".to_owned());

        store.upsert_visible_page(ACCOUNT, &[value]).unwrap();

        let stored = store.report(ACCOUNT, ID_A).unwrap().unwrap();
        assert_eq!(stored.author, None);
        assert_eq!(stored.institution, None);
        assert_eq!(stored.report_type, None);
    }

    #[test]
    fn history_paginates_stably_and_local_search_uses_cached_rows() {
        let root = tempfile::tempdir().unwrap();
        let store = BrokerReportStore::open(root.path()).unwrap();
        let mut first = report(ID_A);
        first.report_date = Some("20260725".to_owned());
        first.security_name = Some("芯片公司".to_owned());
        let mut second = report(ID_B);
        second.report_date = Some("20260724".to_owned());
        let mut third = report(ID_C);
        third.report_date = None;
        store
            .upsert_visible_page(ACCOUNT, &[first, second, third])
            .unwrap();

        let page_one = store.history(ACCOUNT, None, 2).unwrap();
        let page_two = store
            .history(ACCOUNT, page_one.next_cursor.as_deref(), 2)
            .unwrap();

        assert_eq!(
            page_one
                .data
                .iter()
                .map(|report| report.id.as_str())
                .collect::<Vec<_>>(),
            [ID_A, ID_B]
        );
        assert_eq!(
            page_two
                .data
                .iter()
                .map(|report| report.id.as_str())
                .collect::<Vec<_>>(),
            [ID_C]
        );
        assert_eq!(page_one.source, BrokerReportPageSource::LocalHistory);
        assert_eq!(store.local_search(ACCOUNT, "芯片", 10).unwrap()[0].id, ID_A);
    }

    #[test]
    fn first_new_database_removes_obsolete_state_but_preserves_downloaded_pdfs() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("history.sqlite3"), b"legacy").unwrap();
        std::fs::create_dir(root.path().join("downloads")).unwrap();
        std::fs::write(root.path().join("downloads/legacy.pdf"), b"legacy").unwrap();
        std::fs::create_dir(root.path().join("staging")).unwrap();
        std::fs::write(root.path().join("staging/legacy.tmp"), b"legacy").unwrap();

        let store = BrokerReportStore::open(root.path()).unwrap();

        assert!(!root.path().join("history.sqlite3").exists());
        assert!(store.database_path().exists());
        assert!(root.path().join("downloads/legacy.pdf").exists());
        assert!(
            std::fs::read_dir(root.path().join("staging"))
                .unwrap()
                .next()
                .is_none()
        );
    }

    /// An upgraded install can hold the same report both unowned and under the signed-in
    /// account, because `reports_owner_identity` treats a NULL owner as its own namespace.
    /// The claim must drop the redundant legacy row rather than collide on it: a failed claim
    /// leaves the repository unusable on every launch, not just once.
    #[test]
    fn claiming_legacy_rows_drops_duplicates_the_account_already_owns() {
        let root = tempfile::tempdir().unwrap();
        let store = BrokerReportStore::open(root.path()).unwrap();
        store
            .replace_baseline(ACCOUNT, &[report(ID_A)], "account-cursor", 20)
            .unwrap();

        {
            let connection = store.connection().unwrap();
            // Same report id, no owner: exactly what a pre-scope database leaves behind.
            connection
                .execute(
                    "INSERT INTO reports(account_id, id, title, size_bytes, content_version)
                     VALUES (NULL, ?1, '旧标题', 1, ?2)",
                    params![ID_A, VERSION_A],
                )
                .unwrap();
            connection
                .execute(
                    "INSERT INTO sync_state(account_id, change_cursor, last_synced_at_ms)
                     VALUES (NULL, 'legacy-cursor', 10)",
                    [],
                )
                .unwrap();
        }

        assert_eq!(store.claim_legacy_data(ACCOUNT).unwrap(), 0);

        // The account keeps its own row and cursor; nothing unowned survives.
        let claimed = store.report(ACCOUNT, ID_A).unwrap().unwrap();
        assert_eq!(claimed.title, "示例研报");
        assert_eq!(
            store.change_cursor(ACCOUNT).unwrap().as_deref(),
            Some("account-cursor")
        );
        let connection = store.connection().unwrap();
        let unowned: i64 = connection
            .query_row(
                "SELECT count(*) FROM reports WHERE account_id IS NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(unowned, 0);
        let cursors: i64 = connection
            .query_row("SELECT count(*) FROM sync_state", [], |row| row.get(0))
            .unwrap();
        assert_eq!(cursors, 1);
    }

    #[test]
    fn schema_one_rows_stay_unowned_until_the_verified_owner_claims_them() {
        let root = tempfile::tempdir().unwrap();
        let database_path = root.path().join(DATABASE_NAME);
        let connection = Connection::open(&database_path).unwrap();
        connection.execute_batch(SCHEMA_V1).unwrap();
        let legacy = report(ID_A);
        connection
            .execute(
                "INSERT INTO reports (
                   id, title, report_date, institution, author, report_type, ts_code,
                   security_name, industry_name, size_bytes, content_version
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    legacy.id,
                    legacy.title,
                    legacy.report_date,
                    legacy.institution,
                    legacy.author,
                    legacy.report_type,
                    legacy.ts_code,
                    legacy.security_name,
                    legacy.industry_name,
                    legacy.size_bytes as i64,
                    legacy.content_version,
                ],
            )
            .unwrap();
        connection
            .execute(
                "UPDATE sync_state SET change_cursor = 'legacy-cursor', last_synced_at_ms = 10",
                [],
            )
            .unwrap();
        drop(connection);

        let store = BrokerReportStore::open(root.path()).unwrap();
        assert!(
            store
                .history("account-a", None, 10)
                .unwrap()
                .data
                .is_empty()
        );
        assert!(
            store
                .history("account-b", None, 10)
                .unwrap()
                .data
                .is_empty()
        );

        store
            .replace_baseline("account-b", &[report(ID_B)], "b-cursor", 20)
            .unwrap();
        assert_eq!(store.claim_legacy_data("account-a").unwrap(), 1);

        assert_eq!(
            store.history("account-a", None, 10).unwrap().data[0].id,
            ID_A
        );
        assert_eq!(
            store.history("account-b", None, 10).unwrap().data[0].id,
            ID_B
        );
        assert_eq!(
            store.change_cursor("account-a").unwrap().as_deref(),
            Some("legacy-cursor")
        );
        assert_eq!(
            store.change_cursor("account-b").unwrap().as_deref(),
            Some("b-cursor")
        );
        assert_eq!(store.claim_legacy_data("account-b").unwrap(), 0);
    }

    #[test]
    fn report_visibility_read_markers_and_download_receipts_are_account_private() {
        let root = tempfile::tempdir().unwrap();
        let store = BrokerReportStore::open(root.path()).unwrap();
        store
            .upsert_visible_page("account-a", &[report(ID_A)])
            .unwrap();

        assert!(store.report("account-b", ID_A).unwrap().is_none());
        assert!(matches!(
            store.mark_read("account-b", ID_A, 100),
            Err(StoreError::ReportNotFound)
        ));

        store
            .upsert_visible_page("account-b", &[report(ID_A)])
            .unwrap();
        store.mark_read("account-a", ID_A, 100).unwrap();
        store
            .record_download("account-a", ID_A, VERSION_A, 200, 100, &"a".repeat(64))
            .unwrap();

        assert_eq!(
            store.report("account-a", ID_A).unwrap().unwrap().read_at_ms,
            Some(100)
        );
        assert_eq!(
            store.report("account-b", ID_A).unwrap().unwrap().read_at_ms,
            None
        );
        assert!(store.download_record("account-a", ID_A).unwrap().is_some());
        assert!(store.download_record("account-b", ID_A).unwrap().is_none());

        store.mark_read("account-b", ID_A, 300).unwrap();
        assert_eq!(
            store
                .report("account-a", ID_A)
                .unwrap()
                .unwrap()
                .last_read_at_ms,
            Some(100)
        );
        assert_eq!(
            store
                .report("account-b", ID_A)
                .unwrap()
                .unwrap()
                .last_read_at_ms,
            Some(300)
        );
    }

    #[test]
    fn schema_too_new_fails_closed_without_replacing_the_database_or_wal() {
        let root = tempfile::tempdir().unwrap();
        let database_path = root.path().join(DATABASE_NAME);
        let connection = Connection::open(&database_path).unwrap();
        connection
            .pragma_update(None, "journal_mode", "WAL")
            .unwrap();
        connection
            // Even the next schema requires an explicit compatibility contract.
            .execute_batch("CREATE TABLE future_data(value TEXT); PRAGMA user_version = 3;")
            .unwrap();
        connection
            .execute("INSERT INTO future_data VALUES ('preserve-me')", [])
            .unwrap();
        let wal_path = root.path().join("broker-reports.sqlite3-wal");
        assert!(wal_path.exists());

        assert!(matches!(
            BrokerReportStore::open(root.path()),
            Err(StoreError::SchemaTooNew(3))
        ));
        assert!(database_path.exists());
        assert!(wal_path.exists());
        let value: String = connection
            .query_row("SELECT value FROM future_data", [], |row| row.get(0))
            .unwrap();
        assert_eq!(value, "preserve-me");
    }

    fn report(id: &str) -> BrokerReport {
        BrokerReport {
            id: id.to_owned(),
            title: "示例研报".to_owned(),
            report_date: Some("20260725".to_owned()),
            institution: Some("示例券商".to_owned()),
            author: Some("分析师".to_owned()),
            report_type: Some("行业".to_owned()),
            ts_code: Some("000001.SZ".to_owned()),
            security_name: Some("示例公司".to_owned()),
            industry_name: Some("科技".to_owned()),
            size_bytes: 100,
            content_version: VERSION_A.to_owned(),
            read_at_ms: None,
            last_read_at_ms: None,
            download: BrokerReportDownload::NotDownloaded,
        }
    }
}

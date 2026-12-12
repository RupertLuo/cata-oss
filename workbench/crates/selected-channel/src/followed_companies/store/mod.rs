use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, TransactionBehavior, params};
use sha2::{Digest, Sha256};
use thiserror::Error;

use super::model::{ConfirmedCompany, FollowedCompany};
use crate::MAX_PUBLIC_TIMESTAMP_MS;

mod lifecycle;
mod queries;
mod schema;
mod staging;

const DATABASE_FILE: &str = "followed-companies-v1.sqlite3";
const SCHEMA_VERSION: i64 = 2;

#[derive(Debug)]
pub struct FollowedCompaniesStore {
    pub(super) connection: Connection,
    database_path: PathBuf,
}

impl FollowedCompaniesStore {
    pub fn open(root: &Path) -> Result<Self, FollowedCompaniesError> {
        std::fs::create_dir_all(root)?;
        // SQLite creates the -wal/-shm siblings through raw Win32 paths, which
        // fail beyond MAX_PATH under deep development data roots; canonicalize
        // yields the verbatim (\\?\) form on Windows, which lifts that cap.
        #[cfg(windows)]
        let root = &std::fs::canonicalize(root)?;
        let database_path = root.join(DATABASE_FILE);

        // Detection preserves source data; recovery requires explicit host confirmation.
        if database_path.exists() {
            // Unknown extensions in a future schema are incompatibility, not corruption.
            if let Ok(version) =
                migration_support::envelope::read_schema_version_for_open(&database_path)
            {
                if version > SCHEMA_VERSION {
                    return Err(FollowedCompaniesError::SchemaTooNew(version));
                }
            }
            if !matches!(
                migration_support::envelope::check_integrity(root, &database_path),
                migration_support::envelope::IntegrityCheckResult::Ok
            ) {
                return Err(migration_support::MigrationError::IntegrityCheckFailed.into());
            }
        }

        let connection = Connection::open(&database_path)?;
        connection.busy_timeout(std::time::Duration::from_secs(5))?;
        connection.pragma_update(None, "foreign_keys", "ON")?;

        // A verified backup is required before changing an existing schema.
        let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if version < SCHEMA_VERSION
            && (version > 0 || migration_support::envelope::has_user_schema(&connection)?)
        {
            migration_support::envelope::require_backup(root, &database_path)?;
        }

        let mut store = Self {
            connection,
            database_path,
        };
        store.migrate()?;
        store
            .connection
            .pragma_update(None, "journal_mode", "WAL")?;
        store.recover_interrupted_runs()?;

        // Post-migration manifest update (advisory).
        migration_support::envelope::try_update_manifest(
            root,
            "followed-companies",
            SCHEMA_VERSION,
            migration_support::manifest::DatabaseState::Ready,
        );

        Ok(store)
    }

    /// Opens the complete Followed Companies domain in a product-account-owned directory. The
    /// legacy database at `root` is deliberately not consulted until the global owner registry
    /// authorizes `claim_legacy_for_account`.
    pub fn open_for_account(
        root: &Path,
        product_account_id: &str,
    ) -> Result<Self, FollowedCompaniesError> {
        validate_product_account_id(product_account_id)?;
        Self::open(&account_root(root, product_account_id))
    }

    /// Copies, rather than moves, the unowned legacy database into the verified owner's scope.
    /// The caller must first prove the global legacy-owner receipt belongs to this account.
    pub fn claim_legacy_for_account(
        root: &Path,
        product_account_id: &str,
    ) -> Result<bool, FollowedCompaniesError> {
        validate_product_account_id(product_account_id)?;
        let legacy = root.join(DATABASE_FILE);
        if !legacy.is_file() {
            return Ok(false);
        }
        let destination_root = account_root(root, product_account_id);
        let destination = destination_root.join(DATABASE_FILE);
        if destination.exists() {
            return Ok(false);
        }

        // Fold committed WAL frames into the main file before taking the durable copy. Failure to
        // obtain the checkpoint fails closed and leaves both source and destination untouched.
        let connection = Connection::open(&legacy)?;
        connection.busy_timeout(std::time::Duration::from_secs(5))?;
        connection.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
        drop(connection);
        std::fs::create_dir_all(&destination_root)?;
        let staging = destination_root.join(format!(".{DATABASE_FILE}.claiming"));
        if staging.exists() {
            std::fs::remove_file(&staging)?;
        }
        std::fs::copy(&legacy, &staging)?;
        std::fs::rename(&staging, &destination)?;
        Ok(true)
    }

    pub fn database_path(&self) -> &Path {
        &self.database_path
    }

    fn migrate(&mut self) -> Result<(), FollowedCompaniesError> {
        let version: i64 = self
            .connection
            .pragma_query_value(None, "user_version", |row| row.get(0))?;
        if migration_support::envelope::check_version_compatibility(SCHEMA_VERSION, version, &[])
            == migration_support::envelope::VersionCompatibility::TooNew
        {
            return Err(FollowedCompaniesError::SchemaTooNew(version));
        }
        if version == 0 {
            let transaction = self
                .connection
                .transaction_with_behavior(TransactionBehavior::Immediate)?;
            transaction.execute_batch(schema::SCHEMA_V1)?;
            transaction.pragma_update(None, "user_version", SCHEMA_VERSION)?;
            transaction.commit()?;
        }
        if version == 1 {
            let transaction = self
                .connection
                .transaction_with_behavior(TransactionBehavior::Immediate)?;
            transaction.execute_batch(
                "ALTER TABLE followed_company_update_runs ADD COLUMN failure_json TEXT;
                 ALTER TABLE followed_company_update_run_companies ADD COLUMN failure_json TEXT;
                 ALTER TABLE followed_company_update_run_modules ADD COLUMN failure_json TEXT;",
            )?;
            for (table, identity) in [
                ("followed_company_update_runs", "run_id"),
                (
                    "followed_company_update_run_companies",
                    "run_id || ':' || unified_social_credit_code",
                ),
                (
                    "followed_company_update_run_modules",
                    "run_id || ':' || unified_social_credit_code || ':' || module",
                ),
            ] {
                let rows = {
                    let mut statement = transaction.prepare(&format!(
                        "SELECT {identity},error_code,finished_at_ms FROM {table}
                         WHERE error_code IS NOT NULL AND finished_at_ms IS NOT NULL"
                    ))?;
                    statement
                        .query_map([], |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, String>(1)?,
                                row.get::<_, i64>(2)?,
                            ))
                        })?
                        .collect::<Result<Vec<_>, _>>()?
                };
                for (row_identity, code, occurred_at_ms) in rows {
                    let document = failure_json(&code, occurred_at_ms)?;
                    transaction.execute(
                        &format!("UPDATE {table} SET failure_json=?1 WHERE {identity}=?2"),
                        params![document, row_identity],
                    )?;
                }
            }
            transaction.pragma_update(None, "user_version", SCHEMA_VERSION)?;
            transaction.commit()?;
        }
        Ok(())
    }

    pub fn follow(
        &mut self,
        company: ConfirmedCompany,
        now_ms: i64,
    ) -> Result<(), FollowedCompaniesError> {
        self.follow_many(std::slice::from_ref(&company), now_ms)
    }

    pub fn follow_many(
        &mut self,
        companies: &[ConfirmedCompany],
        now_ms: i64,
    ) -> Result<(), FollowedCompaniesError> {
        if now_ms < 0
            || companies.iter().any(|company| {
                company.unified_social_credit_code.trim().is_empty()
                    || company.name.trim().is_empty()
                    || company.qcc_key_no.trim().is_empty()
            })
        {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        for company in companies {
            transaction.execute(
                "INSERT INTO followed_companies (
                    unified_social_credit_code,qcc_key_no,name,status,followed,followed_at_ms,
                    unfollowed_at_ms,created_at_ms,updated_at_ms
                 ) VALUES (?1,?2,?3,?4,1,?5,NULL,?5,?5)
                 ON CONFLICT(unified_social_credit_code) DO UPDATE SET
                    qcc_key_no=excluded.qcc_key_no,
                    name=excluded.name,
                    status=excluded.status,
                    followed=1,
                    followed_at_ms=CASE WHEN followed_companies.followed=0
                        THEN excluded.followed_at_ms ELSE followed_companies.followed_at_ms END,
                    unfollowed_at_ms=NULL,
                    updated_at_ms=excluded.updated_at_ms",
                params![
                    company.unified_social_credit_code,
                    company.qcc_key_no,
                    company.name,
                    company.status,
                    now_ms,
                ],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn unfollow(
        &mut self,
        unified_social_credit_code: &str,
        now_ms: i64,
    ) -> Result<FollowedCompany, FollowedCompaniesError> {
        if unified_social_credit_code.trim().is_empty() || now_ms < 0 {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = transaction.execute(
            "UPDATE followed_companies
             SET followed=0, unfollowed_at_ms=?1, updated_at_ms=?1
             WHERE unified_social_credit_code=?2",
            params![now_ms, unified_social_credit_code],
        )?;
        if changed == 0 {
            return Err(FollowedCompaniesError::NotFound);
        }
        let company = transaction.query_row(
            "SELECT unified_social_credit_code,name,status,followed_at_ms,
                    unfollowed_at_ms,created_at_ms,updated_at_ms
             FROM followed_companies WHERE unified_social_credit_code=?1",
            [unified_social_credit_code],
            |row| {
                Ok(FollowedCompany {
                    unified_social_credit_code: row.get(0)?,
                    name: row.get(1)?,
                    status: row.get(2)?,
                    followed: false,
                    followed_at_ms: row.get(3)?,
                    unfollowed_at_ms: row.get(4)?,
                    created_at_ms: row.get(5)?,
                    updated_at_ms: row.get(6)?,
                })
            },
        )?;
        transaction.commit()?;
        Ok(company)
    }
}

fn validate_product_account_id(value: &str) -> Result<(), FollowedCompaniesError> {
    if value.is_empty() || value.len() > 512 || value.contains('\0') {
        return Err(FollowedCompaniesError::InvalidProductAccountId);
    }
    Ok(())
}

fn account_root(root: &Path, product_account_id: &str) -> PathBuf {
    let digest = Sha256::digest(product_account_id.as_bytes());
    root.join("product-accounts").join(hex::encode(digest))
}

pub(super) fn failure_json(
    code: &str,
    occurred_at_ms: i64,
) -> Result<String, FollowedCompaniesError> {
    if code.is_empty()
        || code.len() > 64
        || !(0..=MAX_PUBLIC_TIMESTAMP_MS).contains(&occurred_at_ms)
        || !code
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
    {
        return Err(FollowedCompaniesError::InvalidStoredValue);
    }
    serde_json::to_string(&serde_json::json!({
        "version": 1,
        "code": code,
        "occurredAtMs": occurred_at_ms,
    }))
    .map_err(|_| FollowedCompaniesError::InvalidStoredValue)
}

pub(super) fn decode_failure_json(
    value: &str,
) -> Result<super::model::StoredFailureSnapshot, FollowedCompaniesError> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Document {
        version: u8,
        code: String,
        occurred_at_ms: i64,
    }
    if value.len() > 512 {
        return Err(FollowedCompaniesError::InvalidStoredValue);
    }
    let document: Document =
        serde_json::from_str(value).map_err(|_| FollowedCompaniesError::InvalidStoredValue)?;
    if document.version != 1 {
        return Err(FollowedCompaniesError::InvalidStoredValue);
    }
    failure_json(&document.code, document.occurred_at_ms)?;
    Ok(super::model::StoredFailureSnapshot {
        version: document.version,
        code: document.code,
        occurred_at_ms: document.occurred_at_ms,
    })
}

#[derive(Debug, Error)]
pub enum FollowedCompaniesError {
    #[error("pre-migration backup failed")]
    Migration(#[from] migration_support::MigrationError),
    #[error("followed companies storage failed")]
    Database(#[from] rusqlite::Error),
    #[error("followed companies filesystem failed")]
    Io(#[from] std::io::Error),
    #[error("followed companies schema is newer than this application: {0}")]
    SchemaTooNew(i64),
    #[error("followed companies timestamp is invalid")]
    InvalidTimestamp,
    #[error("followed companies query is invalid")]
    InvalidQuery,
    #[error("followed companies resource was not found")]
    NotFound,
    #[error("followed companies mutation is invalid")]
    InvalidMutation,
    #[error("followed companies structured data is invalid")]
    InvalidStoredValue,
    #[error("followed companies product account id is invalid")]
    InvalidProductAccountId,
}

fn current_time_ms() -> Result<i64, FollowedCompaniesError> {
    let duration = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| FollowedCompaniesError::InvalidTimestamp)?;
    i64::try_from(duration.as_millis()).map_err(|_| FollowedCompaniesError::InvalidTimestamp)
}

#[cfg(test)]
mod failure_snapshot_bound_tests {
    use super::*;

    #[test]
    fn stored_failure_snapshot_uses_the_public_timestamp_bound() {
        assert!(failure_json("failed", MAX_PUBLIC_TIMESTAMP_MS).is_ok());
        assert!(failure_json("failed", MAX_PUBLIC_TIMESTAMP_MS + 1).is_err());
        let invalid = format!(
            r#"{{"version":1,"code":"failed","occurredAtMs":{}}}"#,
            MAX_PUBLIC_TIMESTAMP_MS + 1
        );
        assert!(decode_failure_json(&invalid).is_err());
    }
}

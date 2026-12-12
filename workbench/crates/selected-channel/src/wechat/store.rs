// Boundary: Selected Channel SQLite repository; persists only domain state and cache identities.
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use thiserror::Error;

use crate::wechat::{
    AccountSyncState, CategoryAssignment, CategoryOrigin, ServerAccount, StoredFailureSnapshot,
    WechatAccount, WechatCatalog, WechatCategory,
};

#[path = "store/articles.rs"]
mod articles;
#[path = "store/legacy.rs"]
mod legacy;
#[path = "store/migration_v7.rs"]
mod migration_v7;
#[path = "store/rss_sync.rs"]
mod rss_sync;
#[path = "store/schema.rs"]
mod schema;
#[path = "store/subscription_operations.rs"]
mod subscription_operations;
use legacy::adopt_legacy_layout;
use schema::{
    SCHEMA_V3_ARTICLES_TABLE, SCHEMA_V5_ARTICLES_TABLE, SCHEMA_V9, SCHEMA_V10_SUBSCRIPTIONS,
};

use crate::MAX_PUBLIC_TIMESTAMP_MS;

const SCHEMA_VERSION: i64 = 10;
const SCHEMA_V9_VERSION: i64 = 9;
const DATABASE_FILE: &str = "wechat-v1.sqlite3";
const LEGACY_DATABASE_FILE: &str = "selected-channel-v1.sqlite3";
const PRE_V10_BACKUP: &str = "wechat-v1.pre-v10.sqlite3";
const PRE_V10_BACKUP_TEMP: &str = "wechat-v1.pre-v10.sqlite3.tmp";
const HUB_ACCOUNT_PREFIX: &str = "wechat-hub-account-";
pub const UNCATEGORIZED_ID: &str = "wechat-uncategorized";

#[derive(Debug)]
pub struct SelectedChannelStore {
    connection: Connection,
    root: PathBuf,
}

fn create_pre_v10_backup(connection: &Connection, root: &Path) -> Result<(), StoreError> {
    let destination = root.join(PRE_V10_BACKUP);
    if destination.exists() {
        let backup = Connection::open(&destination)?;
        let quick_check: String =
            backup.pragma_query_value(None, "quick_check", |row| row.get(0))?;
        let version: i64 = backup.pragma_query_value(None, "user_version", |row| row.get(0))?;
        return if quick_check == "ok" && version == 9 {
            Ok(())
        } else {
            Err(StoreError::InvalidMutation)
        };
    }
    let temporary = root.join(PRE_V10_BACKUP_TEMP);
    match std::fs::remove_file(&temporary) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(StoreError::Io(error)),
    }
    let result = (|| -> Result<(), StoreError> {
        connection.backup(rusqlite::MAIN_DB, &temporary, None)?;
        let backup = Connection::open(&temporary)?;
        let quick_check: String =
            backup.pragma_query_value(None, "quick_check", |row| row.get(0))?;
        let version: i64 = backup.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if quick_check != "ok" || version != 9 {
            return Err(StoreError::InvalidMutation);
        }
        drop(backup);
        std::fs::rename(&temporary, &destination)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(temporary);
    }
    result
}

impl SelectedChannelStore {
    pub fn open(root: impl AsRef<Path>) -> Result<Self, StoreError> {
        let root = root.as_ref();
        adopt_legacy_layout(root)?;
        std::fs::create_dir_all(root.join("content"))?;
        // SQLite's Win32 VFS also creates -wal/-shm siblings; the canonical verbatim path avoids
        // MAX_PATH failures under deeply nested development homes.
        #[cfg(windows)]
        let root = &std::fs::canonicalize(root)?;
        let db_path = root.join(DATABASE_FILE);

        // Detection preserves source data; recovery requires explicit host confirmation.
        if db_path.exists() {
            // Unknown extensions in a future schema are incompatibility, not corruption.
            if let Ok(version) = migration_support::envelope::read_schema_version_for_open(&db_path)
            {
                if version > SCHEMA_VERSION {
                    return Err(StoreError::SchemaTooNew(version));
                }
            }
            if !matches!(
                migration_support::envelope::check_integrity(root, &db_path),
                migration_support::envelope::IntegrityCheckResult::Ok
            ) {
                return Err(migration_support::MigrationError::IntegrityCheckFailed.into());
            }
        }

        let connection = Connection::open(&db_path)?;
        connection.busy_timeout(std::time::Duration::from_secs(5))?;
        connection.pragma_update(None, "foreign_keys", "ON")?;

        // A verified backup is required before changing an existing schema.
        let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if version < SCHEMA_VERSION
            && (version > 0 || migration_support::envelope::has_user_schema(&connection)?)
        {
            migration_support::envelope::require_backup(root, &db_path)?;
        }

        let mut store = Self {
            connection,
            root: root.to_path_buf(),
        };
        store.migrate()?;
        let _ = store.connection.pragma_update(None, "journal_mode", "WAL");

        // Post-migration manifest update (advisory).
        migration_support::envelope::try_update_manifest(
            &store.root,
            "wechat",
            SCHEMA_VERSION,
            migration_support::manifest::DatabaseState::Ready,
        );

        Ok(store)
    }

    fn migrate(&mut self) -> Result<(), StoreError> {
        let version = self.schema_version()?;
        if version > SCHEMA_VERSION {
            return Err(StoreError::SchemaTooNew(version));
        }
        if version == 0 {
            let transaction = self
                .connection
                .transaction_with_behavior(TransactionBehavior::Immediate)?;
            transaction.execute_batch(SCHEMA_V9)?;
            transaction.execute_batch(SCHEMA_V10_SUBSCRIPTIONS)?;
            transaction.pragma_update(None, "user_version", SCHEMA_VERSION)?;
            transaction.commit()?;
            return Ok(());
        }
        if self.schema_version()? == 1 {
            self.reset_legacy_downloads_v2()?;
        }
        if self.schema_version()? == 2 {
            self.reset_legacy_downloads_v3()?;
        }
        if self.schema_version()? == 3 {
            self.migrate_user_management_v4()?;
        }
        if self.schema_version()? == 4 {
            self.reset_test_articles_v5()?;
        }
        if matches!(self.schema_version()?, 5 | 6) {
            self.migrate_v7()?;
        }
        if self.schema_version()? == 7 {
            self.migrate_failure_snapshots_v8()?;
        }
        if self.schema_version()? == 8 {
            self.migrate_product_account_scope_v9()?;
        }
        if self.schema_version()? == 9 {
            self.migrate_subscription_projection_v10()?;
        }
        Ok(())
    }

    fn migrate_subscription_projection_v10(&mut self) -> Result<(), StoreError> {
        create_pre_v10_backup(&self.connection, &self.root)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute_batch(SCHEMA_V10_SUBSCRIPTIONS)?;
        transaction.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        transaction.commit()?;
        Ok(())
    }

    fn migrate_product_account_scope_v9(&mut self) -> Result<(), StoreError> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.pragma_update(None, "defer_foreign_keys", "ON")?;
        transaction.execute_batch(
            "ALTER TABLE wechat_feed_sync_state RENAME TO wechat_feed_sync_state_v8;
             ALTER TABLE wechat_poll_lease RENAME TO wechat_poll_lease_v8;
             ALTER TABLE wechat_articles RENAME TO wechat_articles_v8;
             ALTER TABLE wechat_accounts RENAME TO wechat_accounts_v8;
             ALTER TABLE wechat_categories RENAME TO wechat_categories_v8;
             DROP INDEX IF EXISTS wechat_accounts_category;
             DROP INDEX IF EXISTS wechat_articles_feed;
             DROP INDEX IF EXISTS wechat_articles_discovered;",
        )?;
        transaction.execute_batch(SCHEMA_V9)?;
        transaction.execute_batch(
            "INSERT INTO wechat_categories (
                product_account_id,category_id,server_category_id,server_name,display_name,
                origin,server_sort_order,local_sort_order,hidden,created_at_ms,updated_at_ms
             ) SELECT NULL,category_id,server_category_id,server_name,display_name,origin,
                      server_sort_order,local_sort_order,hidden,created_at_ms,updated_at_ms
               FROM wechat_categories_v8;
             INSERT INTO wechat_accounts (
                product_account_id,account_id,fakeid,nickname,alias,avatar_url,discovery_url,
                server_category_id,local_category_id,category_assignment,subscribed,
                server_present,last_update_attempt_at_ms,last_update_success_at_ms,
                last_update_error,created_at_ms,updated_at_ms,user_managed,source_nickname,
                source_username,source_alias,last_failure_json
             ) SELECT NULL,account_id,fakeid,nickname,alias,avatar_url,discovery_url,
                      server_category_id,local_category_id,category_assignment,subscribed,
                      server_present,last_update_attempt_at_ms,last_update_success_at_ms,
                      last_update_error,created_at_ms,updated_at_ms,user_managed,source_nickname,
                      source_username,source_alias,last_failure_json
               FROM wechat_accounts_v8;
             INSERT INTO wechat_articles (
                product_account_id,article_id,account_id,original_url,title,summary,author_name,
                cover_url,published_at_ms,original_published_at_ms,is_original,source_biz,
                source_mid,source_idx,source_sn,metadata_parsed_at_ms,discovered_at_ms,
                parse_status,parse_error,download_state,html_path,content_hash,created_at_ms,
                updated_at_ms
             ) SELECT NULL,article_id,account_id,original_url,title,summary,author_name,cover_url,
                      published_at_ms,original_published_at_ms,is_original,source_biz,source_mid,
                      source_idx,source_sn,metadata_parsed_at_ms,discovered_at_ms,parse_status,
                      parse_error,download_state,html_path,content_hash,created_at_ms,updated_at_ms
               FROM wechat_articles_v8;
             INSERT INTO wechat_feed_sync_state (
                product_account_id,account_id,etag,last_modified,cache_until_ms,last_checked_at_ms,
                last_success_at_ms,next_due_at_ms,head_guid,archive_cursor,initial_sync_complete,
                continuity,consecutive_errors,last_error
             ) SELECT NULL,account_id,etag,last_modified,cache_until_ms,last_checked_at_ms,
                      last_success_at_ms,next_due_at_ms,head_guid,archive_cursor,
                      initial_sync_complete,continuity,consecutive_errors,last_error
               FROM wechat_feed_sync_state_v8;
             INSERT INTO wechat_poll_lease (
                product_account_id,lease_name,holder_id,acquired_at_ms,expires_at_ms
             ) SELECT NULL,lease_name,holder_id,acquired_at_ms,expires_at_ms
               FROM wechat_poll_lease_v8;
             DROP TABLE wechat_feed_sync_state_v8;
             DROP TABLE wechat_poll_lease_v8;
             DROP TABLE wechat_articles_v8;
             DROP TABLE wechat_accounts_v8;
             DROP TABLE wechat_categories_v8;",
        )?;
        transaction.pragma_update(None, "user_version", SCHEMA_V9_VERSION)?;
        transaction.commit()?;
        Ok(())
    }

    fn migrate_failure_snapshots_v8(&mut self) -> Result<(), StoreError> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction
            .execute_batch("ALTER TABLE wechat_accounts ADD COLUMN last_failure_json TEXT;")?;
        let legacy = {
            let mut statement = transaction.prepare(
                "SELECT account_id,last_update_error,
                        COALESCE(last_update_attempt_at_ms,updated_at_ms)
                   FROM wechat_accounts WHERE last_update_error IS NOT NULL",
            )?;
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
        for (account_id, code, occurred_at_ms) in legacy {
            if !valid_failure_code(&code)
                || !(0..=MAX_PUBLIC_TIMESTAMP_MS).contains(&occurred_at_ms)
            {
                return Err(stored_failure_error());
            }
            let failure_json = failure_json(&code, occurred_at_ms)?;
            transaction.execute(
                "UPDATE wechat_accounts SET last_failure_json=?1 WHERE account_id=?2",
                params![failure_json, account_id],
            )?;
        }
        transaction.pragma_update(None, "user_version", 8)?;
        transaction.commit()?;
        Ok(())
    }

    fn reset_legacy_downloads_v2(&mut self) -> Result<(), StoreError> {
        let article_ids = {
            let mut statement = self.connection.prepare(
                "SELECT article_id FROM wechat_articles WHERE download_state = 'downloaded'",
            )?;
            statement
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?
        };
        let staged = stage_history_files(&self.root, &article_ids)?;
        let database_result = (|| -> Result<(), StoreError> {
            let transaction = self
                .connection
                .transaction_with_behavior(TransactionBehavior::Immediate)?;
            transaction.execute(
                "UPDATE wechat_articles
                 SET download_state = 'not_downloaded', html_path = NULL,
                     markdown_path = NULL, content_hash = NULL, updated_at_ms = ?1
                 WHERE download_state = 'downloaded'",
                [current_time_ms()?],
            )?;
            transaction.pragma_update(None, "user_version", 2)?;
            transaction.commit()?;
            Ok(())
        })();
        if let Err(error) = database_result {
            restore_history_files(&staged)?;
            return Err(error);
        }
        discard_staged_history_files(staged);
        Ok(())
    }

    fn reset_legacy_downloads_v3(&mut self) -> Result<(), StoreError> {
        let article_ids = {
            let mut statement = self.connection.prepare(
                "SELECT article_id FROM wechat_articles WHERE download_state = 'downloaded'",
            )?;
            statement
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?
        };
        let staged = stage_history_files(&self.root, &article_ids)?;
        let database_result = (|| -> Result<(), StoreError> {
            let transaction = self
                .connection
                .transaction_with_behavior(TransactionBehavior::Immediate)?;
            transaction.execute(
                "ALTER TABLE wechat_articles RENAME TO wechat_articles_v2",
                [],
            )?;
            transaction.execute_batch(SCHEMA_V3_ARTICLES_TABLE)?;
            transaction.execute(
                "INSERT INTO wechat_articles (
                    article_id, account_id, original_url, title, published_at_ms,
                    discovered_at_ms, parse_status, parse_error, download_state,
                    html_path, content_hash, created_at_ms, updated_at_ms
                 )
                 SELECT article_id, account_id, original_url, title, published_at_ms,
                        discovered_at_ms, parse_status, parse_error, 'not_downloaded',
                        NULL, NULL, created_at_ms, ?1
                 FROM wechat_articles_v2",
                [current_time_ms()?],
            )?;
            transaction.execute("DROP TABLE wechat_articles_v2", [])?;
            transaction.execute_batch(
                "CREATE INDEX wechat_articles_feed
                 ON wechat_articles(published_at_ms DESC, discovered_at_ms DESC, article_id);",
            )?;
            transaction.pragma_update(None, "user_version", 3)?;
            transaction.commit()?;
            Ok(())
        })();
        if let Err(error) = database_result {
            restore_history_files(&staged)?;
            return Err(error);
        }
        discard_staged_history_files(staged);
        Ok(())
    }

    fn migrate_user_management_v4(&mut self) -> Result<(), StoreError> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute_batch(
            "ALTER TABLE wechat_accounts
             ADD COLUMN user_managed INTEGER NOT NULL DEFAULT 0
             CHECK (user_managed IN (0, 1));
             UPDATE wechat_accounts
             SET user_managed = 1
             WHERE subscribed = 1
                OR category_assignment = 'user'
                OR EXISTS (
                    SELECT 1 FROM wechat_articles
                    WHERE wechat_articles.account_id = wechat_accounts.account_id
                );",
        )?;
        transaction.pragma_update(None, "user_version", 4)?;
        transaction.commit()?;
        Ok(())
    }

    fn reset_test_articles_v5(&mut self) -> Result<(), StoreError> {
        let article_ids = {
            let mut statement = self
                .connection
                .prepare("SELECT article_id FROM wechat_articles")?;
            statement
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?
        };
        let staged = stage_history_files(&self.root, &article_ids)?;
        let database_result = (|| -> Result<(), StoreError> {
            let transaction = self
                .connection
                .transaction_with_behavior(TransactionBehavior::Immediate)?;
            transaction.execute_batch(
                "ALTER TABLE wechat_accounts ADD COLUMN source_nickname TEXT;
                 ALTER TABLE wechat_accounts ADD COLUMN source_username TEXT;
                 ALTER TABLE wechat_accounts ADD COLUMN source_alias TEXT;
                 ALTER TABLE wechat_articles RENAME TO wechat_articles_v4;",
            )?;
            transaction.execute_batch(SCHEMA_V5_ARTICLES_TABLE)?;
            transaction.execute("DROP TABLE wechat_articles_v4", [])?;
            transaction.execute_batch(
                "CREATE INDEX wechat_articles_feed
                 ON wechat_articles(published_at_ms DESC, discovered_at_ms DESC, article_id);
                 CREATE INDEX wechat_articles_discovered
                 ON wechat_articles(discovered_at_ms DESC, article_id);",
            )?;
            transaction.pragma_update(None, "user_version", 5)?;
            transaction.commit()?;
            Ok(())
        })();
        if let Err(error) = database_result {
            restore_history_files(&staged)?;
            return Err(error);
        }
        discard_staged_history_files(staged);
        Ok(())
    }

    pub fn schema_version(&self) -> Result<i64, StoreError> {
        Ok(self
            .connection
            .pragma_query_value(None, "user_version", |row| row.get(0))?)
    }

    pub fn list_categories(
        &self,
        product_account_id: &str,
    ) -> Result<Vec<WechatCategory>, StoreError> {
        validate_product_account_id(product_account_id)?;
        let mut statement = self.connection.prepare(
            "SELECT category_id, server_category_id, server_name, display_name, origin,
                    server_sort_order, local_sort_order, hidden, created_at_ms, updated_at_ms
             FROM wechat_categories WHERE product_account_id = ?1
             ORDER BY CASE origin WHEN 'system' THEN 1 ELSE 0 END,
                      local_sort_order, category_id",
        )?;
        statement
            .query_map([product_account_id], |row| {
                let origin: String = row.get(4)?;
                let hidden: i64 = row.get(7)?;
                let origin = CategoryOrigin::from_storage(&origin).ok_or_else(|| {
                    rusqlite::Error::FromSqlConversionFailure(
                        4,
                        rusqlite::types::Type::Text,
                        Box::new(InvalidStoredValue),
                    )
                })?;
                let hidden = match hidden {
                    0 => false,
                    1 => true,
                    _ => {
                        return Err(rusqlite::Error::FromSqlConversionFailure(
                            7,
                            rusqlite::types::Type::Integer,
                            Box::new(InvalidStoredValue),
                        ));
                    }
                };
                Ok(WechatCategory {
                    category_id: row.get(0)?,
                    server_category_id: row.get(1)?,
                    server_name: row.get(2)?,
                    display_name: row.get(3)?,
                    origin,
                    server_sort_order: row.get(5)?,
                    local_sort_order: row.get(6)?,
                    hidden,
                    created_at_ms: row.get(8)?,
                    updated_at_ms: row.get(9)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)
    }

    pub fn list_accounts(
        &self,
        product_account_id: &str,
    ) -> Result<Vec<WechatAccount>, StoreError> {
        validate_product_account_id(product_account_id)?;
        let mut statement = self.connection.prepare(
            "SELECT wechat_accounts.account_id, fakeid, nickname, alias, avatar_url, discovery_url,
                    server_category_id, local_category_id, category_assignment,
                    subscribed, server_present, source_nickname, source_username, source_alias,
                    last_update_attempt_at_ms,
                    last_update_success_at_ms, last_update_error, created_at_ms, updated_at_ms,
                    sync.last_success_at_ms, sync.archive_cursor, sync.last_error,
                    wechat_accounts.last_failure_json
             FROM wechat_accounts
             LEFT JOIN wechat_feed_sync_state AS sync
               ON sync.product_account_id = wechat_accounts.product_account_id
              AND sync.account_id = wechat_accounts.account_id
             WHERE wechat_accounts.product_account_id = ?1
               AND wechat_accounts.account_id NOT LIKE 'wechat-hub-account-%'
             ORDER BY nickname, wechat_accounts.account_id",
        )?;
        Ok(statement
            .query_map([product_account_id], |row| {
                let assignment: String = row.get(8)?;
                let assignment = CategoryAssignment::from_storage(&assignment)
                    .ok_or_else(|| invalid_stored_value(8, rusqlite::types::Type::Text))?;
                let sync_state = if row.get::<_, Option<String>>(20)?.is_some() {
                    AccountSyncState::CatchingUp
                } else if row.get::<_, Option<String>>(21)?.is_some() {
                    AccountSyncState::Retrying
                } else if row.get::<_, Option<i64>>(19)?.is_none() {
                    AccountSyncState::WaitingFirstSync
                } else {
                    AccountSyncState::Current
                };
                let error_code = row.get::<_, Option<String>>(16)?;
                let failure = row
                    .get::<_, Option<String>>(22)?
                    .as_deref()
                    .map(decode_failure_snapshot)
                    .transpose()
                    .map_err(|_| invalid_stored_value(22, rusqlite::types::Type::Text))?;
                if failure.as_ref().map(|value| value.code.as_str()) != error_code.as_deref() {
                    return Err(invalid_stored_value(22, rusqlite::types::Type::Text));
                }
                Ok(WechatAccount {
                    account_id: row.get(0)?,
                    fakeid: row.get(1)?,
                    nickname: row.get(2)?,
                    alias: row.get(3)?,
                    avatar_url: row.get(4)?,
                    discovery_url: row.get(5)?,
                    server_category_id: row.get(6)?,
                    category_id: row.get(7)?,
                    category_assignment: assignment,
                    subscribed: stored_bool(row.get(9)?, 9)?,
                    server_present: stored_bool(row.get(10)?, 10)?,
                    sync_state,
                    source_nickname: row.get(11)?,
                    source_username: row.get(12)?,
                    source_alias: row.get(13)?,
                    last_update_attempt_at_ms: row.get(14)?,
                    last_update_success_at_ms: row.get(15)?,
                    last_update_error: error_code,
                    failure,
                    created_at_ms: row.get(17)?,
                    updated_at_ms: row.get(18)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?)
    }

    pub fn read_catalog(&self, product_account_id: &str) -> Result<WechatCatalog, StoreError> {
        Ok(WechatCatalog {
            categories: self.list_categories(product_account_id)?,
            accounts: self.list_accounts(product_account_id)?,
        })
    }

    pub fn merge_server_catalog(
        &mut self,
        product_account_id: &str,
        accounts: &[ServerAccount],
    ) -> Result<(), StoreError> {
        self.merge_server_accounts(product_account_id, accounts, true, false)
    }

    pub fn merge_user_source(
        &mut self,
        product_account_id: &str,
        account: &ServerAccount,
    ) -> Result<(), StoreError> {
        self.merge_server_accounts(
            product_account_id,
            std::slice::from_ref(account),
            false,
            true,
        )
    }

    fn merge_server_accounts(
        &mut self,
        product_account_id: &str,
        accounts: &[ServerAccount],
        reset_presence: bool,
        user_source: bool,
    ) -> Result<(), StoreError> {
        self.ensure_product_account(product_account_id)?;
        let now_ms = current_time_ms()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if reset_presence {
            transaction.execute(
                "UPDATE wechat_accounts SET server_present = 0
                 WHERE product_account_id = ?1 AND user_managed = 0
                   AND account_id NOT LIKE 'wechat-hub-account-%'",
                [product_account_id],
            )?;
        }
        for (index, account) in accounts.iter().enumerate() {
            let server_sort_order =
                i64::try_from(index).map_err(|_| StoreError::InvalidMutation)?;
            let local_category_id = match (
                account.server_category_id,
                account.server_category_name.as_deref(),
            ) {
                (Some(server_id), Some(server_name)) => upsert_server_category(
                    &transaction,
                    product_account_id,
                    server_id,
                    server_name,
                    server_sort_order,
                    now_ms,
                )?,
                (None, None) => UNCATEGORIZED_ID.to_owned(),
                _ => return Err(StoreError::InvalidMutation),
            };
            let existing: Option<(String, String, String)> = transaction
                .query_row(
                    "SELECT account_id, category_assignment, discovery_url
                     FROM wechat_accounts WHERE product_account_id = ?1 AND fakeid = ?2
                       AND account_id NOT LIKE 'wechat-hub-account-%'",
                    params![product_account_id, account.fakeid],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()?;
            match existing {
                Some((account_id, assignment, discovery_url)) => {
                    let local_category_id = if assignment == "server" {
                        Some(local_category_id.as_str())
                    } else {
                        None
                    };
                    transaction.execute(
                        "UPDATE wechat_accounts
                         SET nickname = ?1, alias = ?2,
                             avatar_url = CASE WHEN ?3 = '' THEN avatar_url ELSE ?3 END,
                             discovery_url = ?4,
                             server_category_id = ?5,
                             local_category_id = COALESCE(?6, local_category_id),
                             server_present = 1,
                             user_managed = CASE WHEN ?7 THEN 1 ELSE user_managed END,
                             updated_at_ms = ?8
                         WHERE product_account_id = ?9 AND account_id = ?10",
                        params![
                            account.nickname,
                            account.alias,
                            account.avatar_url,
                            account.discovery_url,
                            account.server_category_id,
                            local_category_id,
                            user_source,
                            now_ms,
                            product_account_id,
                            account_id,
                        ],
                    )?;
                    if discovery_url != account.discovery_url {
                        transaction.execute(
                            "UPDATE wechat_feed_sync_state
                             SET etag = NULL, last_modified = NULL, cache_until_ms = NULL,
                                 last_checked_at_ms = NULL, last_success_at_ms = NULL,
                                 next_due_at_ms = NULL, head_guid = NULL, archive_cursor = NULL,
                                 initial_sync_complete = 0, continuity = 'unknown',
                                 consecutive_errors = 0, last_error = NULL
                             WHERE product_account_id = ?1 AND account_id = ?2",
                            params![product_account_id, account_id],
                        )?;
                    }
                }
                None => {
                    let account_id = random_id("wechat-account")?;
                    transaction.execute(
                        "INSERT INTO wechat_accounts (
                            product_account_id, account_id, fakeid, nickname, alias, avatar_url, discovery_url,
                            server_category_id, local_category_id, category_assignment,
                            subscribed, server_present, user_managed, created_at_ms, updated_at_ms
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'server', 0, 1, ?10, ?11, ?11)",
                        params![
                            product_account_id,
                            account_id,
                            account.fakeid,
                            account.nickname,
                            account.alias,
                            account.avatar_url,
                            account.discovery_url,
                            account.server_category_id,
                            local_category_id,
                            user_source,
                            now_ms,
                        ],
                    )?;
                }
            }
        }
        if reset_presence {
            transaction.execute(
                "DELETE FROM wechat_accounts
                 WHERE product_account_id = ?1 AND server_present = 0
                    AND user_managed = 0
                    AND account_id NOT LIKE 'wechat-hub-account-%'
                   AND NOT EXISTS (
                       SELECT 1 FROM wechat_articles
                       WHERE wechat_articles.product_account_id = wechat_accounts.product_account_id
                         AND wechat_articles.account_id = wechat_accounts.account_id
                   )",
                [product_account_id],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn account_id_by_fakeid(
        &self,
        product_account_id: &str,
        fakeid: &str,
    ) -> Result<Option<String>, StoreError> {
        validate_product_account_id(product_account_id)?;
        Ok(self
            .connection
            .query_row(
                "SELECT account_id FROM wechat_accounts
                 WHERE product_account_id = ?1 AND fakeid = ?2
                   AND account_id NOT LIKE 'wechat-hub-account-%'",
                params![product_account_id, fakeid],
                |row| row.get(0),
            )
            .optional()?)
    }

    pub fn account_avatar_source(
        &self,
        product_account_id: &str,
        account_id: &str,
    ) -> Result<Option<String>, StoreError> {
        validate_product_account_id(product_account_id)?;
        Ok(self
            .connection
            .query_row(
                "SELECT NULLIF(avatar_url, '') FROM wechat_accounts
                 WHERE product_account_id = ?1 AND account_id = ?2
                   AND account_id NOT LIKE 'wechat-hub-account-%'",
                params![product_account_id, account_id],
                |row| row.get(0),
            )
            .optional()?
            .flatten())
    }

    pub fn account_avatar_identity(
        &self,
        product_account_id: &str,
        account_id: &str,
    ) -> Result<Option<(String, String, String, String)>, StoreError> {
        Ok(self
            .connection
            .query_row(
                "SELECT fakeid, nickname, alias, avatar_url
                 FROM wechat_accounts WHERE product_account_id = ?1 AND account_id = ?2
                   AND account_id NOT LIKE 'wechat-hub-account-%'",
                params![product_account_id, account_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?)
    }

    pub fn account_conversation_identity(
        &self,
        product_account_id: &str,
        account_id: &str,
    ) -> Result<Option<(String, String)>, StoreError> {
        validate_product_account_id(product_account_id)?;
        Ok(self
            .connection
            .query_row(
                "SELECT nickname, alias FROM wechat_accounts
                 WHERE product_account_id = ?1 AND account_id = ?2",
                params![product_account_id, account_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?)
    }

    pub fn set_account_avatar_source(
        &mut self,
        product_account_id: &str,
        account_id: &str,
        avatar_url: &str,
    ) -> Result<(), StoreError> {
        if avatar_url.trim().is_empty() {
            return Err(StoreError::InvalidMutation);
        }
        let updated = self.connection.execute(
            "UPDATE wechat_accounts
             SET avatar_url = ?1, updated_at_ms = ?2
             WHERE product_account_id = ?3 AND account_id = ?4
               AND account_id NOT LIKE 'wechat-hub-account-%'",
            params![
                avatar_url,
                current_time_ms()?,
                product_account_id,
                account_id
            ],
        )?;
        if updated == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    pub fn create_category(
        &mut self,
        product_account_id: &str,
        display_name: &str,
    ) -> Result<String, StoreError> {
        self.ensure_product_account(product_account_id)?;
        let now_ms = current_time_ms()?;
        let category_id = random_id("wechat-category")?;
        let next_order: i64 = self.connection.query_row(
            "SELECT COALESCE(MAX(local_sort_order), -1) + 1
             FROM wechat_categories
             WHERE product_account_id = ?1 AND origin != 'system' AND hidden = 0",
            [product_account_id],
            |row| row.get(0),
        )?;
        self.connection.execute(
            "INSERT INTO wechat_categories (
                product_account_id, category_id, display_name, origin, local_sort_order, hidden,
                created_at_ms, updated_at_ms
             ) VALUES (?1, ?2, ?3, 'user', ?4, 0, ?5, ?5)",
            params![
                product_account_id,
                category_id,
                display_name,
                next_order,
                now_ms
            ],
        )?;
        Ok(category_id)
    }

    pub fn rename_category(
        &mut self,
        product_account_id: &str,
        category_id: &str,
        display_name: &str,
    ) -> Result<(), StoreError> {
        let changed = self.connection.execute(
            "UPDATE wechat_categories SET display_name = ?1, updated_at_ms = ?2
             WHERE product_account_id = ?3 AND category_id = ?4 AND origin != 'system'",
            params![
                display_name,
                current_time_ms()?,
                product_account_id,
                category_id
            ],
        )?;
        if changed == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    pub fn delete_category(
        &mut self,
        product_account_id: &str,
        category_id: &str,
    ) -> Result<(), StoreError> {
        validate_product_account_id(product_account_id)?;
        let now_ms = current_time_ms()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let origin: Option<String> = transaction
            .query_row(
                "SELECT origin FROM wechat_categories
                 WHERE product_account_id = ?1 AND category_id = ?2",
                params![product_account_id, category_id],
                |row| row.get(0),
            )
            .optional()?;
        let origin = origin.ok_or(StoreError::NotFound)?;
        if origin == "system" {
            return Err(StoreError::InvalidMutation);
        }
        transaction.execute(
            "UPDATE wechat_accounts
             SET local_category_id = ?1, category_assignment = 'user', updated_at_ms = ?2
             WHERE product_account_id = ?3 AND local_category_id = ?4
               AND account_id NOT LIKE 'wechat-hub-account-%'",
            params![UNCATEGORIZED_ID, now_ms, product_account_id, category_id],
        )?;
        if origin == "server" {
            transaction.execute(
                "UPDATE wechat_categories SET hidden = 1, updated_at_ms = ?1
                 WHERE product_account_id = ?2 AND category_id = ?3",
                params![now_ms, product_account_id, category_id],
            )?;
        } else {
            transaction.execute(
                "DELETE FROM wechat_categories
                 WHERE product_account_id = ?1 AND category_id = ?2",
                params![product_account_id, category_id],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn reorder_categories(
        &mut self,
        product_account_id: &str,
        category_ids: &[String],
    ) -> Result<(), StoreError> {
        validate_product_account_id(product_account_id)?;
        let mut statement = self.connection.prepare(
            "SELECT category_id FROM wechat_categories
             WHERE product_account_id = ?1 AND origin != 'system' AND hidden = 0",
        )?;
        let expected = statement
            .query_map([product_account_id], |row| row.get::<_, String>(0))?
            .collect::<Result<HashSet<_>, _>>()?;
        drop(statement);
        let supplied = category_ids.iter().cloned().collect::<HashSet<_>>();
        if expected != supplied || supplied.len() != category_ids.len() {
            return Err(StoreError::InvalidMutation);
        }
        let now_ms = current_time_ms()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        for (index, category_id) in category_ids.iter().enumerate() {
            transaction.execute(
                "UPDATE wechat_categories
                 SET local_sort_order = ?1, updated_at_ms = ?2
                 WHERE product_account_id = ?3 AND category_id = ?4",
                params![
                    i64::try_from(index).map_err(|_| StoreError::InvalidMutation)?,
                    now_ms,
                    product_account_id,
                    category_id
                ],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn assign_category(
        &mut self,
        product_account_id: &str,
        account_id: &str,
        category_id: Option<&str>,
        follow_server: bool,
    ) -> Result<(), StoreError> {
        let target = if follow_server {
            let server_category_id: Option<i64> = self
                .connection
                .query_row(
                    "SELECT server_category_id FROM wechat_accounts
                     WHERE product_account_id = ?1 AND account_id = ?2
                       AND account_id NOT LIKE 'wechat-hub-account-%'",
                    params![product_account_id, account_id],
                    |row| row.get(0),
                )
                .optional()?
                .ok_or(StoreError::NotFound)?;
            match server_category_id {
                Some(server_category_id) => self
                    .connection
                    .query_row(
                        "SELECT category_id FROM wechat_categories
                         WHERE product_account_id = ?1 AND server_category_id = ?2 AND hidden = 0",
                        params![product_account_id, server_category_id],
                        |row| row.get(0),
                    )
                    .optional()?
                    .unwrap_or_else(|| UNCATEGORIZED_ID.to_owned()),
                None => UNCATEGORIZED_ID.to_owned(),
            }
        } else {
            let target = category_id.unwrap_or(UNCATEGORIZED_ID).to_owned();
            let exists: bool = self.connection.query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM wechat_categories
                    WHERE product_account_id = ?1 AND category_id = ?2 AND hidden = 0
                 )",
                params![product_account_id, target],
                |row| row.get(0),
            )?;
            if !exists {
                return Err(StoreError::NotFound);
            }
            target
        };
        let changed = self.connection.execute(
            "UPDATE wechat_accounts
             SET local_category_id = ?1, category_assignment = ?2,
                  user_managed = 1, updated_at_ms = ?3
             WHERE product_account_id = ?4 AND account_id = ?5
               AND account_id NOT LIKE 'wechat-hub-account-%'",
            params![
                target,
                if follow_server { "server" } else { "user" },
                current_time_ms()?,
                product_account_id,
                account_id
            ],
        )?;
        if changed == 0 {
            let exists: bool = self.connection.query_row(
                "SELECT EXISTS(SELECT 1 FROM wechat_accounts
                 WHERE product_account_id = ?1 AND account_id = ?2
                   AND account_id NOT LIKE 'wechat-hub-account-%')",
                params![product_account_id, account_id],
                |row| row.get(0),
            )?;
            return Err(if exists {
                StoreError::InvalidMutation
            } else {
                StoreError::NotFound
            });
        }
        Ok(())
    }

    pub fn set_subscription(
        &mut self,
        product_account_id: &str,
        account_id: &str,
        subscribed: bool,
        clear_history: bool,
    ) -> Result<(), StoreError> {
        let exists: bool = self.connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM wechat_accounts
             WHERE product_account_id = ?1 AND account_id = ?2
               AND account_id NOT LIKE 'wechat-hub-account-%')",
            params![product_account_id, account_id],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(StoreError::NotFound);
        }
        let article_ids = if clear_history {
            let mut statement = self.connection.prepare(
                "SELECT article_id FROM wechat_articles
                          WHERE product_account_id = ?1 AND account_id = ?2",
            )?;
            let ids = statement
                .query_map(params![product_account_id, account_id], |row| {
                    row.get::<_, String>(0)
                })?
                .collect::<Result<Vec<_>, _>>()?;
            drop(statement);
            ids
        } else {
            Vec::new()
        };
        let staged_files = if clear_history {
            Some(stage_history_files(&self.root, &article_ids)?)
        } else {
            None
        };
        let database_result = (|| -> Result<(), StoreError> {
            let transaction = self
                .connection
                .transaction_with_behavior(TransactionBehavior::Immediate)?;
            if clear_history {
                transaction.execute(
                    "DELETE FROM wechat_articles
                     WHERE product_account_id = ?1 AND account_id = ?2",
                    params![product_account_id, account_id],
                )?;
            }
            transaction.execute(
                "UPDATE wechat_accounts
                  SET subscribed = ?1, user_managed = 1, updated_at_ms = ?2
                  WHERE product_account_id = ?3 AND account_id = ?4
                    AND account_id NOT LIKE 'wechat-hub-account-%'",
                params![
                    subscribed,
                    current_time_ms()?,
                    product_account_id,
                    account_id
                ],
            )?;
            transaction.commit()?;
            Ok(())
        })();
        if let Err(error) = database_result {
            if let Some(staged_files) = staged_files.as_ref() {
                restore_history_files(staged_files)?;
            }
            return Err(error);
        }
        if let Some(staged_files) = staged_files {
            discard_staged_history_files(staged_files);
        }
        Ok(())
    }

    pub fn set_all_subscriptions(
        &mut self,
        product_account_id: &str,
        subscribed: bool,
        clear_history: bool,
    ) -> Result<(), StoreError> {
        validate_product_account_id(product_account_id)?;
        if subscribed && clear_history {
            return Err(StoreError::InvalidMutation);
        }
        let article_ids = if clear_history {
            let mut statement = self.connection.prepare(
                "SELECT article_id FROM wechat_articles
                     WHERE product_account_id = ?1
                       AND account_id NOT LIKE 'wechat-hub-account-%'",
            )?;
            let ids = statement
                .query_map([product_account_id], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            drop(statement);
            ids
        } else {
            Vec::new()
        };
        let staged_files = if clear_history {
            Some(stage_history_files(&self.root, &article_ids)?)
        } else {
            None
        };
        let database_result = (|| -> Result<(), StoreError> {
            let transaction = self
                .connection
                .transaction_with_behavior(TransactionBehavior::Immediate)?;
            if clear_history {
                transaction.execute(
                    "DELETE FROM wechat_articles WHERE product_account_id = ?1
                       AND account_id NOT LIKE 'wechat-hub-account-%'",
                    [product_account_id],
                )?;
            }
            transaction.execute(
                "UPDATE wechat_accounts
                 SET subscribed = ?1, user_managed = 1, updated_at_ms = ?2
                  WHERE product_account_id = ?3
                    AND account_id NOT LIKE 'wechat-hub-account-%'",
                params![subscribed, current_time_ms()?, product_account_id],
            )?;
            transaction.commit()?;
            Ok(())
        })();
        if let Err(error) = database_result {
            if let Some(staged_files) = staged_files.as_ref() {
                restore_history_files(staged_files)?;
            }
            return Err(error);
        }
        if let Some(staged_files) = staged_files {
            discard_staged_history_files(staged_files);
        }
        Ok(())
    }

    /// Atomically assigns schema-8 data to the externally verified legacy Product Account.
    /// New Product Account rows may already coexist; only rows still marked unowned are claimed.
    pub fn claim_legacy_data(&mut self, product_account_id: &str) -> Result<usize, StoreError> {
        validate_product_account_id(product_account_id)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = transaction
            .query_row(
                "SELECT product_account_id FROM wechat_legacy_owner WHERE claim_key = 1",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        if existing
            .as_deref()
            .is_some_and(|owner| owner != product_account_id)
        {
            transaction.commit()?;
            return Ok(0);
        }
        transaction.execute(
            "INSERT INTO wechat_legacy_owner(claim_key,product_account_id) VALUES (1,?1)
             ON CONFLICT(claim_key) DO NOTHING",
            [product_account_id],
        )?;

        // An upgraded install can hold the same subscription twice: once unowned, from
        // before v9 introduced `product_account_id`, and once under the signed-in account
        // that re-synced it from the server. Rewriting the unowned row then collides on
        // `UNIQUE (product_account_id, fakeid)` and the whole claim aborts, which takes
        // WeChat Selected Channel down on every launch rather than just once.
        //
        // The account's own rows are the live ones, so a legacy duplicate is redundant and
        // is dropped. Foreign keys are deferred because the tables are reconciled one at a
        // time and only have to agree at commit.
        transaction.pragma_update(None, "defer_foreign_keys", "ON")?;
        // Guarantee the fallback category exists before any row can be reassigned onto it.
        ensure_uncategorized(&transaction, product_account_id)?;

        let mut claimed = 0_usize;
        // Ordered by dependency: categories own accounts, accounts own articles and sync
        // state. Each table is settled before the next one reads it.
        for table in [
            "wechat_categories",
            "wechat_accounts",
            "wechat_articles",
            "wechat_feed_sync_state",
            "wechat_poll_lease",
        ] {
            claimed = claimed.saturating_add(transaction.execute(
                &format!(
                    "UPDATE OR IGNORE {table} SET product_account_id = ?1
                     WHERE product_account_id IS NULL"
                ),
                [product_account_id],
            )?);
            // Whatever OR IGNORE skipped is a duplicate of a row the account already owns.
            transaction.execute(
                &format!("DELETE FROM {table} WHERE product_account_id IS NULL"),
                [],
            )?;
        }

        // A claimed row can still point at a parent that was dropped as a duplicate.
        // Articles and sync state follow their account; an account whose category is gone
        // falls back to the uncategorized bucket rather than being discarded.
        for table in ["wechat_articles", "wechat_feed_sync_state"] {
            transaction.execute(
                &format!(
                    "DELETE FROM {table} WHERE product_account_id = ?1 AND account_id NOT IN
                     (SELECT account_id FROM wechat_accounts WHERE product_account_id = ?1)"
                ),
                [product_account_id],
            )?;
        }
        transaction.execute(
            "UPDATE wechat_accounts SET local_category_id = ?2
             WHERE product_account_id = ?1 AND local_category_id NOT IN
             (SELECT category_id FROM wechat_categories WHERE product_account_id = ?1)",
            params![product_account_id, UNCATEGORIZED_ID],
        )?;

        transaction.commit()?;
        self.ensure_product_account(product_account_id)?;
        Ok(claimed)
    }

    fn ensure_product_account(&self, product_account_id: &str) -> Result<(), StoreError> {
        validate_product_account_id(product_account_id)?;
        let now_ms = current_time_ms()?;
        self.connection.execute(
            "INSERT INTO wechat_categories (
                product_account_id,category_id,server_category_id,server_name,display_name,origin,
                server_sort_order,local_sort_order,hidden,created_at_ms,updated_at_ms
             ) VALUES (?1,?2,NULL,NULL,'未分类','system',NULL,0,0,?3,?3)
             ON CONFLICT(product_account_id,category_id) DO NOTHING",
            params![product_account_id, UNCATEGORIZED_ID, now_ms],
        )?;
        Ok(())
    }

    pub fn root(&self) -> &Path {
        &self.root
    }
}

/// The uncategorized bucket every account owns, created inside a caller's transaction so a
/// claim can reassign orphaned rows onto it before the transaction commits.
fn ensure_uncategorized(
    transaction: &rusqlite::Transaction<'_>,
    product_account_id: &str,
) -> Result<(), StoreError> {
    let now_ms = current_time_ms()?;
    transaction.execute(
        "INSERT INTO wechat_categories (
            product_account_id,category_id,server_category_id,server_name,display_name,origin,
            server_sort_order,local_sort_order,hidden,created_at_ms,updated_at_ms
         ) VALUES (?1,?2,NULL,NULL,'未分类','system',NULL,0,0,?3,?3)
         ON CONFLICT(product_account_id,category_id) DO NOTHING",
        params![product_account_id, UNCATEGORIZED_ID, now_ms],
    )?;
    Ok(())
}

fn failure_json(code: &str, occurred_at_ms: i64) -> Result<String, StoreError> {
    if !valid_failure_code(code) || !(0..=MAX_PUBLIC_TIMESTAMP_MS).contains(&occurred_at_ms) {
        return Err(StoreError::InvalidMutation);
    }
    serde_json::to_string(&serde_json::json!({
        "version": 1,
        "code": code,
        "occurredAtMs": occurred_at_ms,
    }))
    .map_err(|_| StoreError::InvalidMutation)
}

fn decode_failure_snapshot(value: &str) -> Result<StoredFailureSnapshot, StoreError> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Document {
        version: u8,
        code: String,
        occurred_at_ms: i64,
    }
    if value.len() > 512 {
        return Err(stored_failure_error());
    }
    let document: Document = serde_json::from_str(value).map_err(|_| stored_failure_error())?;
    if document.version != 1
        || !valid_failure_code(&document.code)
        || !(0..=MAX_PUBLIC_TIMESTAMP_MS).contains(&document.occurred_at_ms)
    {
        return Err(stored_failure_error());
    }
    Ok(StoredFailureSnapshot {
        version: document.version,
        code: document.code,
        occurred_at_ms: document.occurred_at_ms,
    })
}

fn valid_failure_code(code: &str) -> bool {
    !code.is_empty()
        && code.len() <= 256
        && code
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn stored_failure_error() -> StoreError {
    StoreError::Database(invalid_stored_value(0, rusqlite::types::Type::Text))
}

struct StagedHistoryFiles {
    batch_path: PathBuf,
    moved: Vec<(PathBuf, PathBuf)>,
}

fn stage_history_files(
    root: &Path,
    article_ids: &[String],
) -> Result<StagedHistoryFiles, StoreError> {
    let trash_root = root.join("content/.trash");
    let batch_path = trash_root.join(random_id("clear-history")?);
    std::fs::create_dir_all(&batch_path)?;
    let mut staged = StagedHistoryFiles {
        batch_path,
        moved: Vec::new(),
    };
    for article_id in article_ids {
        let source = root.join("content").join(article_id);
        if !source.exists() {
            continue;
        }
        let destination = staged.batch_path.join(article_id);
        if let Err(error) = std::fs::rename(&source, &destination) {
            restore_history_files(&staged)?;
            return Err(StoreError::Io(error));
        }
        staged.moved.push((source, destination));
    }
    Ok(staged)
}

fn restore_history_files(staged: &StagedHistoryFiles) -> Result<(), StoreError> {
    for (source, destination) in staged.moved.iter().rev() {
        if destination.exists() {
            std::fs::rename(destination, source)?;
        }
    }
    match std::fs::remove_dir_all(&staged.batch_path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(StoreError::Io(error)),
    }
    Ok(())
}

fn discard_staged_history_files(staged: StagedHistoryFiles) {
    let _ = std::fs::remove_dir_all(&staged.batch_path);
    if let Some(parent) = staged.batch_path.parent() {
        let _ = std::fs::remove_dir(parent);
    }
}

#[derive(Debug, Error)]
pub enum StoreError {
    #[error("pre-migration backup failed")]
    Migration(#[from] migration_support::MigrationError),
    #[error("selected channel storage failed")]
    Database(#[from] rusqlite::Error),
    #[error("selected channel filesystem failed")]
    Io(#[from] std::io::Error),
    #[error("selected channel schema is newer than this application: {0}")]
    SchemaTooNew(i64),
    #[error("selected channel timestamp is invalid")]
    InvalidTimestamp,
    #[error("selected channel query is invalid")]
    InvalidQuery,
    #[error("selected channel resource was not found")]
    NotFound,
    #[error("selected channel mutation is invalid")]
    InvalidMutation,
    #[error("selected channel identifier generation failed")]
    Random,
    #[error("selected channel account epoch is stale")]
    StaleAccountEpoch,
}

#[derive(Debug)]
struct InvalidStoredValue;

impl std::fmt::Display for InvalidStoredValue {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("invalid selected channel storage value")
    }
}

impl std::error::Error for InvalidStoredValue {}

fn invalid_stored_value(index: usize, value_type: rusqlite::types::Type) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(index, value_type, Box::new(InvalidStoredValue))
}

fn stored_bool(value: i64, index: usize) -> rusqlite::Result<bool> {
    match value {
        0 => Ok(false),
        1 => Ok(true),
        _ => Err(invalid_stored_value(index, rusqlite::types::Type::Integer)),
    }
}

fn upsert_server_category(
    transaction: &Transaction<'_>,
    product_account_id: &str,
    server_category_id: i64,
    server_name: &str,
    server_sort_order: i64,
    now_ms: i64,
) -> Result<String, StoreError> {
    let existing: Option<String> = transaction
        .query_row(
            "SELECT category_id FROM wechat_categories
             WHERE product_account_id = ?1 AND server_category_id = ?2",
            params![product_account_id, server_category_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(category_id) = existing {
        transaction.execute(
            "UPDATE wechat_categories
             SET server_name = ?1, server_sort_order = ?2, updated_at_ms = ?3
             WHERE product_account_id = ?4 AND category_id = ?5",
            params![
                server_name,
                server_sort_order,
                now_ms,
                product_account_id,
                category_id
            ],
        )?;
        return Ok(category_id);
    }
    let category_id = format!("wechat-server-category-{server_category_id}");
    transaction.execute(
        "INSERT INTO wechat_categories (
            product_account_id, category_id, server_category_id, server_name, display_name, origin,
            server_sort_order, local_sort_order, hidden, created_at_ms, updated_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?4, 'server', ?5, ?5, 0, ?6, ?6)",
        params![
            product_account_id,
            category_id,
            server_category_id,
            server_name,
            server_sort_order,
            now_ms
        ],
    )?;
    Ok(category_id)
}

fn validate_product_account_id(product_account_id: &str) -> Result<(), StoreError> {
    if product_account_id.is_empty()
        || product_account_id.len() > 512
        || product_account_id.contains('\0')
    {
        return Err(StoreError::InvalidMutation);
    }
    Ok(())
}

fn random_id(prefix: &str) -> Result<String, StoreError> {
    let mut bytes = [0_u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| StoreError::Random)?;
    Ok(format!("{prefix}_{}", hex::encode(bytes)))
}

pub(crate) fn current_time_ms() -> Result<i64, StoreError> {
    let duration = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| StoreError::InvalidTimestamp)?;
    i64::try_from(duration.as_millis()).map_err(|_| StoreError::InvalidTimestamp)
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
        assert!(decode_failure_snapshot(&invalid).is_err());
    }
}

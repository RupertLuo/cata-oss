use std::path::Path;

use rusqlite::{Connection, TransactionBehavior};

use super::schema::{SCHEMA_V7_ARTICLES_TABLE, SCHEMA_V7_SYNC_TABLES};
use super::{SelectedChannelStore, StoreError};

const PRE_V7_BACKUP: &str = "wechat-v1.pre-v7.sqlite3";
const PRE_V7_BACKUP_TEMP: &str = "wechat-v1.pre-v7.sqlite3.tmp";

impl SelectedChannelStore {
    pub(super) fn migrate_v7(&mut self) -> Result<(), StoreError> {
        create_pre_v7_backup(&self.connection, &self.root)?;
        let before_ids = article_ids(&self.connection)?;
        let before_downloaded = downloaded_count(&self.connection)?;

        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute(
            "ALTER TABLE wechat_articles RENAME TO wechat_articles_v6",
            [],
        )?;
        transaction.execute_batch(SCHEMA_V7_ARTICLES_TABLE)?;
        transaction.execute_batch(
            "INSERT INTO wechat_articles (
                article_id, account_id, original_url, title, summary, author_name,
                cover_url, published_at_ms, original_published_at_ms, is_original,
                source_biz, source_mid, source_idx, source_sn, metadata_parsed_at_ms,
                discovered_at_ms, parse_status, parse_error, download_state,
                html_path, content_hash, created_at_ms, updated_at_ms
             )
             SELECT article_id, account_id, original_url, title, summary, author_name,
                    cover_url, published_at_ms, original_published_at_ms, is_original,
                    source_biz, source_mid, source_idx, source_sn, metadata_parsed_at_ms,
                    discovered_at_ms, parse_status, parse_error, download_state,
                    html_path, content_hash, created_at_ms, updated_at_ms
             FROM wechat_articles_v6;
             DROP TABLE wechat_articles_v6;
             CREATE INDEX wechat_articles_feed
               ON wechat_articles(published_at_ms DESC, discovered_at_ms DESC, article_id);
             CREATE INDEX wechat_articles_discovered
               ON wechat_articles(discovered_at_ms DESC, article_id);",
        )?;
        transaction.execute_batch(SCHEMA_V7_SYNC_TABLES)?;
        transaction.execute_batch(
            "DROP TABLE IF EXISTS industry_articles;
             DROP TABLE IF EXISTS industry_sources;",
        )?;

        if article_ids(&transaction)? != before_ids
            || downloaded_count(&transaction)? != before_downloaded
        {
            return Err(StoreError::InvalidMutation);
        }
        let foreign_key_errors: i64 =
            transaction.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| {
                row.get(0)
            })?;
        if foreign_key_errors != 0 {
            return Err(StoreError::InvalidMutation);
        }
        transaction.pragma_update(None, "user_version", 7)?;
        transaction.commit()?;
        Ok(())
    }
}

fn create_pre_v7_backup(connection: &Connection, root: &Path) -> Result<(), StoreError> {
    let destination = root.join(PRE_V7_BACKUP);
    if destination.exists() {
        return Ok(());
    }
    let temporary = root.join(PRE_V7_BACKUP_TEMP);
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
        if quick_check != "ok" || !matches!(version, 5 | 6) {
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

fn article_ids(connection: &Connection) -> Result<Vec<String>, StoreError> {
    let mut statement =
        connection.prepare("SELECT article_id FROM wechat_articles ORDER BY article_id")?;
    Ok(statement
        .query_map([], |row| row.get(0))?
        .collect::<Result<Vec<_>, _>>()?)
}

fn downloaded_count(connection: &Connection) -> Result<i64, StoreError> {
    Ok(connection.query_row(
        "SELECT COUNT(*) FROM wechat_articles WHERE download_state='downloaded'",
        [],
        |row| row.get(0),
    )?)
}

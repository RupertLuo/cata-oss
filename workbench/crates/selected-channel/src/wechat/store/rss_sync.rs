use rusqlite::{OptionalExtension, TransactionBehavior, params};

use crate::wechat::{Continuity, FeedCommit, FeedHttpState, FeedSyncState};

use super::{
    SelectedChannelStore, StoreError, current_time_ms, failure_json, invalid_stored_value,
    random_id, stored_bool, valid_failure_code,
};

const POLL_LEASE: &str = "wechat-rss-poller";

impl SelectedChannelStore {
    pub fn latest_article_url(
        &self,
        product_account_id: &str,
        account_id: &str,
    ) -> Result<Option<String>, StoreError> {
        Ok(self
            .connection
            .query_row(
                "SELECT original_url FROM wechat_articles
                 WHERE product_account_id=?1 AND account_id=?2
                 ORDER BY published_at_ms IS NULL, published_at_ms DESC,
                          discovered_at_ms DESC, article_id LIMIT 1",
                params![product_account_id, account_id],
                |row| row.get(0),
            )
            .optional()?)
    }

    pub fn feed_sync_state(
        &self,
        product_account_id: &str,
        account_id: &str,
    ) -> Result<FeedSyncState, StoreError> {
        let state = self
            .connection
            .query_row(
                "SELECT account_id,etag,last_modified,cache_until_ms,last_checked_at_ms,
                        last_success_at_ms,next_due_at_ms,head_guid,archive_cursor,
                        initial_sync_complete,continuity,consecutive_errors,last_error
                 FROM wechat_feed_sync_state
                 WHERE product_account_id=?1 AND account_id=?2",
                params![product_account_id, account_id],
                feed_sync_state_from_row,
            )
            .optional()?;
        if let Some(state) = state {
            return Ok(state);
        }
        let exists: bool = self.connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM wechat_accounts
             WHERE product_account_id=?1 AND account_id=?2)",
            params![product_account_id, account_id],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(StoreError::NotFound);
        }
        Ok(FeedSyncState {
            account_id: account_id.to_owned(),
            etag: None,
            last_modified: None,
            cache_until_ms: None,
            last_checked_at_ms: None,
            last_success_at_ms: None,
            next_due_at_ms: None,
            head_guid: None,
            archive_cursor: None,
            initial_sync_complete: false,
            continuity: Continuity::Unknown,
            consecutive_errors: 0,
            last_error: None,
        })
    }

    pub fn save_feed_failure(
        &mut self,
        product_account_id: &str,
        account_id: &str,
        code: &str,
        next_due_at_ms: i64,
    ) -> Result<i64, StoreError> {
        if !valid_failure_code(code) || next_due_at_ms < 0 {
            return Err(StoreError::InvalidMutation);
        }
        let now_ms = current_time_ms()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let subscribed = account_subscription(&transaction, product_account_id, account_id)?;
        if !subscribed {
            transaction.commit()?;
            return Ok(now_ms);
        }
        transaction.execute(
            "INSERT INTO wechat_feed_sync_state (
                product_account_id,account_id,last_checked_at_ms,next_due_at_ms,consecutive_errors,last_error
             ) VALUES (?1,?2,?3,?4,1,?5)
             ON CONFLICT(product_account_id,account_id) DO UPDATE SET
                last_checked_at_ms=excluded.last_checked_at_ms,
                next_due_at_ms=excluded.next_due_at_ms,
                consecutive_errors=wechat_feed_sync_state.consecutive_errors+1,
                last_error=excluded.last_error",
            params![product_account_id, account_id, now_ms, next_due_at_ms, code],
        )?;
        let failure_json = failure_json(code, now_ms)?;
        transaction.execute(
            "UPDATE wechat_accounts SET last_update_attempt_at_ms=?1,
             last_update_error=?2,last_failure_json=?3,updated_at_ms=?1
             WHERE product_account_id=?4 AND account_id=?5",
            params![now_ms, code, failure_json, product_account_id, account_id],
        )?;
        transaction.commit()?;
        Ok(now_ms)
    }

    pub fn save_feed_success(
        &mut self,
        product_account_id: &str,
        commit: &FeedCommit,
    ) -> Result<usize, StoreError> {
        let now_ms = current_time_ms()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let subscribed =
            account_subscription(&transaction, product_account_id, &commit.account_id)?;
        if !subscribed {
            transaction.commit()?;
            return Ok(0);
        }
        let mut inserted = 0_usize;
        for item in &commit.items {
            if item.guid.trim().is_empty()
                || item.title.len() > 4_000
                || item
                    .summary
                    .as_ref()
                    .is_some_and(|value| value.len() > 16_000)
                || item
                    .author_name
                    .as_ref()
                    .is_some_and(|value| value.len() > 512)
                || item
                    .cover_url
                    .as_ref()
                    .is_some_and(|value| value.len() > 4_000)
            {
                return Err(StoreError::InvalidMutation);
            }
            let exists: bool = transaction.query_row(
                "SELECT EXISTS(SELECT 1 FROM wechat_articles
                 WHERE product_account_id=?1 AND account_id=?2 AND original_url=?3)",
                params![
                    product_account_id,
                    commit.account_id,
                    item.original_url.as_str()
                ],
                |row| row.get(0),
            )?;
            let article_id = random_id("wechat-article")?;
            transaction.execute(
                "INSERT INTO wechat_articles (
                    product_account_id,article_id,account_id,original_url,title,summary,author_name,cover_url,
                    published_at_ms,metadata_parsed_at_ms,discovered_at_ms,parse_status,
                    download_state,created_at_ms,updated_at_ms
                 ) VALUES (?1,?2,?3,?4,NULLIF(?5,''),?6,?7,?8,?9,?10,?10,
                           CASE WHEN ?5='' THEN 'pending' ELSE 'ready' END,
                           'not_downloaded',?10,?10)
                 ON CONFLICT(product_account_id,account_id,original_url) DO UPDATE SET
                    title=COALESCE(NULLIF(excluded.title,''),wechat_articles.title),
                    summary=COALESCE(NULLIF(excluded.summary,''),wechat_articles.summary),
                    author_name=COALESCE(NULLIF(excluded.author_name,''),wechat_articles.author_name),
                    cover_url=COALESCE(NULLIF(excluded.cover_url,''),wechat_articles.cover_url),
                    published_at_ms=COALESCE(excluded.published_at_ms,wechat_articles.published_at_ms),
                    metadata_parsed_at_ms=CASE WHEN excluded.title IS NOT NULL
                        THEN excluded.metadata_parsed_at_ms ELSE wechat_articles.metadata_parsed_at_ms END,
                    parse_status=CASE WHEN excluded.title IS NOT NULL
                        THEN 'ready' ELSE wechat_articles.parse_status END,
                    parse_error=CASE WHEN excluded.title IS NOT NULL
                        THEN NULL ELSE wechat_articles.parse_error END,
                    updated_at_ms=excluded.updated_at_ms",
                params![
                    product_account_id,
                    article_id,
                    commit.account_id,
                    item.original_url.as_str(),
                    item.title.trim(),
                    item.summary.as_deref(),
                    item.author_name.as_deref(),
                    item.cover_url.as_deref(),
                    item.published_at_ms,
                    now_ms,
                ],
            )?;
            if !exists {
                inserted = inserted.saturating_add(1);
            }
        }
        transaction.execute(
            "INSERT INTO wechat_feed_sync_state (
                product_account_id,account_id,etag,last_modified,cache_until_ms,last_checked_at_ms,
                last_success_at_ms,next_due_at_ms,head_guid,archive_cursor,
                initial_sync_complete,continuity,consecutive_errors,last_error
             ) VALUES (?1,?2,?3,?4,?5,?6,?6,?7,?8,?9,1,?10,0,NULL)
             ON CONFLICT(product_account_id,account_id) DO UPDATE SET
                etag=excluded.etag,last_modified=excluded.last_modified,
                cache_until_ms=excluded.cache_until_ms,last_checked_at_ms=excluded.last_checked_at_ms,
                last_success_at_ms=excluded.last_success_at_ms,next_due_at_ms=excluded.next_due_at_ms,
                head_guid=excluded.head_guid,archive_cursor=excluded.archive_cursor,
                initial_sync_complete=1,continuity=excluded.continuity,
                consecutive_errors=0,last_error=NULL",
            params![
                product_account_id,
                commit.account_id,
                commit.http.etag,
                commit.http.last_modified,
                commit.http.cache_until_ms,
                now_ms,
                commit.next_due_at_ms,
                commit.head_guid,
                commit.archive_cursor,
                commit.continuity.as_storage(),
            ],
        )?;
        update_legacy_refresh_success(
            &transaction,
            product_account_id,
            &commit.account_id,
            now_ms,
        )?;
        transaction.commit()?;
        Ok(inserted)
    }

    pub fn save_feed_not_modified(
        &mut self,
        product_account_id: &str,
        account_id: &str,
        http: &FeedHttpState,
        next_due_at_ms: i64,
    ) -> Result<(), StoreError> {
        let current = self.feed_sync_state(product_account_id, account_id)?;
        let commit = FeedCommit {
            account_id: account_id.to_owned(),
            items: Vec::new(),
            http: http.clone(),
            head_guid: current.head_guid,
            archive_cursor: current.archive_cursor,
            continuity: current.continuity,
            next_due_at_ms,
        };
        self.save_feed_success(product_account_id, &commit)?;
        Ok(())
    }

    pub fn try_acquire_poll_lease(
        &mut self,
        product_account_id: &str,
        holder: &str,
        now_ms: i64,
        expires_at_ms: i64,
    ) -> Result<bool, StoreError> {
        if holder.is_empty() || holder.len() > 256 || now_ms < 0 || expires_at_ms <= now_ms {
            return Err(StoreError::InvalidMutation);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = transaction.execute(
            "INSERT INTO wechat_poll_lease (product_account_id,lease_name,holder_id,acquired_at_ms,expires_at_ms)
             VALUES (?1,?2,?3,?4,?5)
             ON CONFLICT(product_account_id,lease_name) DO UPDATE SET
                holder_id=excluded.holder_id,
                acquired_at_ms=excluded.acquired_at_ms,
                expires_at_ms=excluded.expires_at_ms
             WHERE wechat_poll_lease.expires_at_ms<=excluded.acquired_at_ms
                OR wechat_poll_lease.holder_id=excluded.holder_id",
            params![product_account_id, POLL_LEASE, holder, now_ms, expires_at_ms],
        )?;
        transaction.commit()?;
        Ok(changed > 0)
    }

    pub fn release_poll_lease(
        &mut self,
        product_account_id: &str,
        holder: &str,
    ) -> Result<(), StoreError> {
        if holder.is_empty() || holder.len() > 256 {
            return Err(StoreError::InvalidMutation);
        }
        self.connection.execute(
            "DELETE FROM wechat_poll_lease
             WHERE product_account_id=?1 AND lease_name=?2 AND holder_id=?3",
            params![product_account_id, POLL_LEASE, holder],
        )?;
        Ok(())
    }
}

fn update_legacy_refresh_success(
    transaction: &rusqlite::Transaction<'_>,
    product_account_id: &str,
    account_id: &str,
    now_ms: i64,
) -> Result<(), StoreError> {
    let changed = transaction.execute(
        "UPDATE wechat_accounts SET last_update_attempt_at_ms=?1,
         last_update_success_at_ms=?1,last_update_error=NULL,last_failure_json=NULL,updated_at_ms=?1
         WHERE product_account_id=?2 AND account_id=?3",
        params![now_ms, product_account_id, account_id],
    )?;
    if changed == 0 {
        return Err(StoreError::NotFound);
    }
    Ok(())
}

fn account_subscription(
    transaction: &rusqlite::Transaction<'_>,
    product_account_id: &str,
    account_id: &str,
) -> Result<bool, StoreError> {
    transaction
        .query_row(
            "SELECT subscribed FROM wechat_accounts
             WHERE product_account_id=?1 AND account_id=?2",
            params![product_account_id, account_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()?
        .map(|value| stored_bool(value, 0).map_err(StoreError::from))
        .transpose()?
        .ok_or(StoreError::NotFound)
}

fn feed_sync_state_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<FeedSyncState> {
    let continuity_value: String = row.get(10)?;
    let continuity = Continuity::from_storage(&continuity_value)
        .ok_or_else(|| invalid_stored_value(10, rusqlite::types::Type::Text))?;
    Ok(FeedSyncState {
        account_id: row.get(0)?,
        etag: row.get(1)?,
        last_modified: row.get(2)?,
        cache_until_ms: row.get(3)?,
        last_checked_at_ms: row.get(4)?,
        last_success_at_ms: row.get(5)?,
        next_due_at_ms: row.get(6)?,
        head_guid: row.get(7)?,
        archive_cursor: row.get(8)?,
        initial_sync_complete: stored_bool(row.get(9)?, 9)?,
        continuity,
        consecutive_errors: row.get(11)?,
        last_error: row.get(12)?,
    })
}

use std::collections::HashSet;
use std::path::Path;

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};

use crate::wechat::{
    ArticlePage, ArticleQuery, ArticleSort, DownloadState, ParseStatus, WechatArticle,
    WechatArticleMetadata, WechatFeedSource, discovery_request_url, valid_wechat_asset_url,
};

use super::{
    SelectedChannelStore, StoreError, current_time_ms, failure_json, invalid_stored_value,
    random_id, stored_bool,
};

impl SelectedChannelStore {
    pub fn subscribed_feed_sources(
        &self,
        product_account_id: &str,
    ) -> Result<Vec<WechatFeedSource>, StoreError> {
        feed_sources(&self.connection, product_account_id)
    }

    pub(crate) fn refresh_feed_sources(
        &mut self,
        product_account_id: &str,
        hub_origin: &reqwest::Url,
    ) -> Result<Vec<WechatFeedSource>, StoreError> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        super::subscription_operations::reconcile_hub_feed_accounts(
            &transaction,
            product_account_id,
            Some(hub_origin),
        )?;
        let sources = feed_sources(&transaction, product_account_id)?;
        transaction.commit()?;
        Ok(sources)
    }

    pub(crate) fn feed_repair_candidate(
        &self,
        product_account_id: &str,
        account_id: &str,
    ) -> Result<Option<crate::wechat::SearchCandidate>, StoreError> {
        self.connection
            .query_row(
                "SELECT fakeid,nickname,alias,avatar_url FROM wechat_accounts
                 WHERE product_account_id=?1 AND account_id=?2
                   AND account_id NOT LIKE 'wechat-hub-account-%'",
                params![product_account_id, account_id],
                |row| {
                    Ok(crate::wechat::SearchCandidate {
                        fakeid: row.get(0)?,
                        nickname: row.get(1)?,
                        alias: row.get(2)?,
                        avatar_url: row.get(3)?,
                        source_state: crate::wechat::SearchSourceState::UserAdded,
                    })
                },
            )
            .optional()
            .map_err(StoreError::from)
    }
}

fn feed_sources(
    connection: &Connection,
    product_account_id: &str,
) -> Result<Vec<WechatFeedSource>, StoreError> {
    let mut statement = connection.prepare(
        "SELECT account_id, discovery_url FROM wechat_accounts
             WHERE product_account_id = ?1 AND subscribed = 1 AND discovery_url IS NOT NULL
             ORDER BY CASE WHEN account_id LIKE 'wechat-hub-account-%' THEN 0 ELSE 1 END,
                      account_id",
    )?;
    let sources = statement
        .query_map([product_account_id], |row| {
            Ok(WechatFeedSource {
                account_id: row.get(0)?,
                discovery_url: row.get(1)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut seen = HashSet::new();
    Ok(sources
        .into_iter()
        .filter(|source| {
            let identity = discovery_request_url(&source.discovery_url)
                .map(|url| url.to_string())
                .unwrap_or_else(|_| source.discovery_url.clone());
            seen.insert(identity)
        })
        .collect())
}

impl SelectedChannelStore {
    pub fn record_refresh_success(
        &mut self,
        product_account_id: &str,
        account_id: &str,
        urls: &[reqwest::Url],
    ) -> Result<usize, StoreError> {
        let now_ms = current_time_ms()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut discovered = 0_usize;
        for url in urls {
            let article_id = random_id("wechat-article")?;
            discovered = discovered.saturating_add(transaction.execute(
                "INSERT OR IGNORE INTO wechat_articles (
                    product_account_id, article_id, account_id, original_url, discovered_at_ms,
                    parse_status, download_state, created_at_ms, updated_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, 'pending', 'not_downloaded', ?5, ?5)",
                params![
                    product_account_id,
                    article_id,
                    account_id,
                    url.as_str(),
                    now_ms
                ],
            )?);
        }
        let changed = transaction.execute(
            "UPDATE wechat_accounts
             SET last_update_attempt_at_ms = ?1, last_update_success_at_ms = ?1,
                 last_update_error = NULL, last_failure_json = NULL, updated_at_ms = ?1
             WHERE product_account_id = ?2 AND account_id = ?3",
            params![now_ms, product_account_id, account_id],
        )?;
        if changed == 0 {
            return Err(StoreError::NotFound);
        }
        transaction.commit()?;
        Ok(discovered)
    }

    pub fn record_refresh_failure(
        &mut self,
        product_account_id: &str,
        account_id: &str,
        error_code: &str,
    ) -> Result<(), StoreError> {
        let now_ms = current_time_ms()?;
        let failure = failure_json(error_code, now_ms)?;
        let changed = self.connection.execute(
            "UPDATE wechat_accounts
             SET last_update_attempt_at_ms = ?1, last_update_error = ?2,
                 last_failure_json = ?3, updated_at_ms = ?1
             WHERE product_account_id = ?4 AND account_id = ?5",
            params![now_ms, error_code, failure, product_account_id, account_id],
        )?;
        if changed == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    pub fn list_articles(
        &self,
        product_account_id: &str,
        query: &ArticleQuery,
    ) -> Result<ArticlePage, StoreError> {
        if query.limit == 0 || query.limit > 200 {
            return Err(StoreError::InvalidQuery);
        }
        let fetch_limit = query.limit.saturating_add(1);
        let fetch_limit = i64::try_from(fetch_limit).map_err(|_| StoreError::InvalidQuery)?;
        let offset = i64::try_from(query.offset).map_err(|_| StoreError::InvalidQuery)?;
        let download_state = query.download_state.map(DownloadState::as_storage);
        let order_by = match query.sort {
            ArticleSort::PublishedNewest => {
                "article.published_at_ms IS NULL, article.published_at_ms DESC, \
                 article.discovered_at_ms DESC, article.article_id ASC"
            }
            ArticleSort::PublishedOldest => {
                "article.published_at_ms IS NULL, article.published_at_ms ASC, \
                 article.discovered_at_ms ASC, article.article_id ASC"
            }
            ArticleSort::DiscoveredNewest => {
                "article.discovered_at_ms DESC, article.article_id ASC"
            }
            ArticleSort::DiscoveredOldest => "article.discovered_at_ms ASC, article.article_id ASC",
        };
        let sql = format!(
            "SELECT article.article_id, article.account_id, article.original_url, article.title,
                    article.summary, article.author_name, article.cover_url,
                    article.published_at_ms, article.original_published_at_ms,
                    article.is_original, article.source_biz, article.source_mid,
                    article.source_idx, article.source_sn, article.metadata_parsed_at_ms,
                    article.discovered_at_ms, article.parse_status, article.parse_error,
                    article.download_state, article.html_path, article.content_hash, article.created_at_ms,
                    article.updated_at_ms, account.nickname
             FROM wechat_articles AS article
             INNER JOIN wechat_accounts AS account
                     ON account.product_account_id = article.product_account_id
                    AND account.account_id = article.account_id
             WHERE article.product_account_id = ?1
               AND (?2 IS NULL OR account.local_category_id = ?2)
               AND (?3 IS NULL OR article.account_id = ?3)
               AND (?4 IS NULL OR article.download_state = ?4)
             ORDER BY {order_by}
             LIMIT ?5 OFFSET ?6"
        );
        let mut statement = self.connection.prepare(&sql)?;
        let mut data = statement
            .query_map(
                params![
                    product_account_id,
                    query.category_id.as_deref(),
                    query.account_id.as_deref(),
                    download_state,
                    fetch_limit,
                    offset
                ],
                article_from_row,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        let next_offset = (data.len() > query.limit).then_some(query.offset + query.limit);
        data.truncate(query.limit);
        Ok(ArticlePage { data, next_offset })
    }

    pub fn get_article(
        &self,
        product_account_id: &str,
        article_id: &str,
    ) -> Result<WechatArticle, StoreError> {
        self.connection
            .query_row(
                "SELECT article_id, account_id, original_url, title, summary, author_name,
                        cover_url, published_at_ms, original_published_at_ms, is_original,
                        source_biz, source_mid, source_idx, source_sn, metadata_parsed_at_ms,
                        discovered_at_ms, parse_status, parse_error, download_state,
                        html_path, content_hash, created_at_ms, updated_at_ms,
                        (SELECT account.nickname FROM wechat_accounts AS account
                         WHERE account.product_account_id = wechat_articles.product_account_id
                           AND account.account_id = wechat_articles.account_id)
                 FROM wechat_articles
                 WHERE product_account_id = ?1 AND article_id = ?2",
                params![product_account_id, article_id],
                article_from_row,
            )
            .optional()?
            .ok_or(StoreError::NotFound)
    }

    /// Returns `(article_id, original_url)` for subscribed-source articles whose URL `matches`.
    pub fn find_subscribed_article_ids(
        &self,
        product_account_id: &str,
        mut matches: impl FnMut(&str) -> bool,
    ) -> Result<Vec<(String, String)>, StoreError> {
        let mut statement = self.connection.prepare(
            "SELECT article.article_id, article.original_url
             FROM wechat_articles AS article
             INNER JOIN wechat_accounts AS account
                     ON account.product_account_id = article.product_account_id
                    AND account.account_id = article.account_id
             WHERE article.product_account_id = ?1 AND account.subscribed = 1
             ORDER BY article.article_id",
        )?;
        let mut rows = statement.query([product_account_id])?;
        let mut found = Vec::new();
        while let Some(row) = rows.next()? {
            let url: String = row.get(1)?;
            if matches(&url) {
                found.push((row.get(0)?, url));
            }
        }
        Ok(found)
    }

    pub fn metadata_candidates(
        &self,
        product_account_id: &str,
    ) -> Result<Vec<WechatArticle>, StoreError> {
        let mut statement = self.connection.prepare(
            "SELECT article.article_id, article.account_id, article.original_url,
                    article.title, article.summary, article.author_name, article.cover_url,
                    article.published_at_ms, article.original_published_at_ms,
                    article.is_original, article.source_biz, article.source_mid,
                    article.source_idx, article.source_sn, article.metadata_parsed_at_ms,
                    article.discovered_at_ms, article.parse_status, article.parse_error,
                    article.download_state, article.html_path, article.content_hash,
                    article.created_at_ms, article.updated_at_ms, account.nickname
             FROM wechat_articles AS article
             INNER JOIN wechat_accounts AS account
                     ON account.product_account_id = article.product_account_id
                    AND account.account_id = article.account_id
             WHERE article.product_account_id = ?1 AND account.subscribed = 1
               AND article.parse_status IN ('pending', 'failed')
             ORDER BY article.discovered_at_ms, article.article_id",
        )?;
        Ok(statement
            .query_map([product_account_id], article_from_row)?
            .collect::<Result<Vec<_>, _>>()?)
    }

    pub fn record_metadata_success(
        &mut self,
        product_account_id: &str,
        article_id: &str,
        metadata: &WechatArticleMetadata,
    ) -> Result<WechatArticle, StoreError> {
        validate_metadata(metadata)?;
        let now_ms = current_time_ms()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        write_metadata(
            &transaction,
            product_account_id,
            article_id,
            metadata,
            now_ms,
        )?;
        transaction.commit()?;
        self.get_article(product_account_id, article_id)
    }

    pub fn record_metadata_failure(
        &mut self,
        product_account_id: &str,
        article_id: &str,
        error_code: &str,
    ) -> Result<WechatArticle, StoreError> {
        if error_code.is_empty() || error_code.len() > 80 {
            return Err(StoreError::InvalidMutation);
        }
        let changed = self.connection.execute(
            "UPDATE wechat_articles
             SET parse_status = 'failed', parse_error = ?1, updated_at_ms = ?2
             WHERE product_account_id = ?3 AND article_id = ?4",
            params![
                error_code,
                current_time_ms()?,
                product_account_id,
                article_id
            ],
        )?;
        if changed == 0 {
            return Err(StoreError::NotFound);
        }
        self.get_article(product_account_id, article_id)
    }

    pub fn mark_downloaded(
        &mut self,
        product_account_id: &str,
        article_id: &str,
        metadata: &WechatArticleMetadata,
        html_path: &str,
        content_hash: &str,
    ) -> Result<WechatArticle, StoreError> {
        validate_metadata(metadata)?;
        if !valid_relative_content_path(html_path)
            || content_hash.len() != 64
            || !content_hash.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(StoreError::InvalidMutation);
        }
        let now_ms = current_time_ms()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        write_metadata(
            &transaction,
            product_account_id,
            article_id,
            metadata,
            now_ms,
        )?;
        let changed = transaction.execute(
            "UPDATE wechat_articles
             SET download_state = 'downloaded', html_path = ?1,
                 content_hash = ?2, updated_at_ms = ?3
             WHERE product_account_id = ?4 AND article_id = ?5",
            params![
                html_path,
                content_hash,
                now_ms,
                product_account_id,
                article_id
            ],
        )?;
        if changed == 0 {
            return Err(StoreError::NotFound);
        }
        transaction.commit()?;
        self.get_article(product_account_id, article_id)
    }
}

fn validate_metadata(metadata: &WechatArticleMetadata) -> Result<(), StoreError> {
    let valid_optional = |value: &Option<String>, maximum: usize| {
        value
            .as_deref()
            .is_none_or(|value| !value.trim().is_empty() && value.len() <= maximum)
    };
    let valid_cover = metadata.cover_url.as_deref().is_none_or(|value| {
        reqwest::Url::parse(value)
            .ok()
            .as_ref()
            .is_some_and(valid_wechat_asset_url)
    });
    if metadata.title.trim().is_empty()
        || metadata.title.len() > 4_000
        || !valid_optional(&metadata.summary, 16_000)
        || !valid_optional(&metadata.author_name, 512)
        || !valid_optional(&metadata.cover_url, 4_000)
        || !valid_optional(&metadata.source_biz, 512)
        || !valid_optional(&metadata.source_mid, 512)
        || !valid_optional(&metadata.source_sn, 512)
        || !valid_optional(&metadata.source_nickname, 512)
        || !valid_optional(&metadata.source_username, 512)
        || !valid_optional(&metadata.source_alias, 512)
        || !valid_cover
        || metadata.source_idx.is_some_and(|value| value < 1)
        || metadata.published_at_ms.is_some_and(|value| value < 1)
        || metadata
            .original_published_at_ms
            .is_some_and(|value| value < 1)
    {
        return Err(StoreError::InvalidMutation);
    }
    Ok(())
}

fn write_metadata(
    transaction: &Transaction<'_>,
    product_account_id: &str,
    article_id: &str,
    metadata: &WechatArticleMetadata,
    now_ms: i64,
) -> Result<(), StoreError> {
    let changed = transaction.execute(
        "UPDATE wechat_articles
         SET title = ?1,
             summary = COALESCE(?2, summary),
             author_name = COALESCE(?3, author_name),
             cover_url = COALESCE(?4, cover_url),
             published_at_ms = COALESCE(?5, published_at_ms),
             original_published_at_ms = COALESCE(?6, original_published_at_ms),
             is_original = COALESCE(?7, is_original),
             source_biz = COALESCE(?8, source_biz),
             source_mid = COALESCE(?9, source_mid),
             source_idx = COALESCE(?10, source_idx),
             source_sn = COALESCE(?11, source_sn),
             metadata_parsed_at_ms = ?12,
             parse_status = 'ready', parse_error = NULL, updated_at_ms = ?12
         WHERE product_account_id = ?13 AND article_id = ?14",
        params![
            metadata.title.trim(),
            metadata.summary.as_deref(),
            metadata.author_name.as_deref(),
            metadata.cover_url.as_deref(),
            metadata.published_at_ms,
            metadata.original_published_at_ms,
            metadata.is_original.map(i64::from),
            metadata.source_biz.as_deref(),
            metadata.source_mid.as_deref(),
            metadata.source_idx,
            metadata.source_sn.as_deref(),
            now_ms,
            product_account_id,
            article_id,
        ],
    )?;
    if changed == 0 {
        return Err(StoreError::NotFound);
    }
    transaction.execute(
        "UPDATE wechat_accounts
         SET source_nickname = COALESCE(?1, source_nickname),
             source_username = COALESCE(?2, source_username),
             source_alias = COALESCE(?3, source_alias),
             updated_at_ms = ?4
         WHERE product_account_id = ?5 AND account_id = (
             SELECT account_id FROM wechat_articles
             WHERE product_account_id = ?5 AND article_id = ?6
         )",
        params![
            metadata.source_nickname.as_deref(),
            metadata.source_username.as_deref(),
            metadata.source_alias.as_deref(),
            now_ms,
            product_account_id,
            article_id,
        ],
    )?;
    Ok(())
}

fn article_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<WechatArticle> {
    let parse_status: String = row.get(16)?;
    let parse_status = ParseStatus::from_storage(&parse_status)
        .ok_or_else(|| invalid_stored_value(16, rusqlite::types::Type::Text))?;
    let download_state: String = row.get(18)?;
    let download_state = DownloadState::from_storage(&download_state)
        .ok_or_else(|| invalid_stored_value(18, rusqlite::types::Type::Text))?;
    let is_original = row
        .get::<_, Option<i64>>(9)?
        .map(|value| stored_bool(value, 9))
        .transpose()?;
    Ok(WechatArticle {
        article_id: row.get(0)?,
        account_id: row.get(1)?,
        account_name: row.get(23)?,
        original_url: row.get(2)?,
        title: row.get(3)?,
        summary: row.get(4)?,
        author_name: row.get(5)?,
        cover_url: row.get(6)?,
        published_at_ms: row.get(7)?,
        original_published_at_ms: row.get(8)?,
        is_original,
        source_biz: row.get(10)?,
        source_mid: row.get(11)?,
        source_idx: row.get(12)?,
        source_sn: row.get(13)?,
        metadata_parsed_at_ms: row.get(14)?,
        discovered_at_ms: row.get(15)?,
        parse_status,
        parse_error: row.get(17)?,
        download_state,
        html_path: row.get(19)?,
        content_hash: row.get(20)?,
        created_at_ms: row.get(21)?,
        updated_at_ms: row.get(22)?,
    })
}

fn valid_relative_content_path(value: &str) -> bool {
    let path = Path::new(value);
    !value.is_empty()
        && !path.is_absolute()
        && path.components().all(|component| {
            matches!(
                component,
                std::path::Component::Normal(_) | std::path::Component::CurDir
            )
        })
}

use std::collections::HashSet;
use std::path::Path;

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use sha2::{Digest, Sha256};

use crate::MAX_PUBLIC_TIMESTAMP_MS;

use super::schema::SCHEMA_V3;
use super::{
    RssArticle, RssArticlePage, RssArticleQuery, RssCatalog, RssCategory, RssDueSource, RssError,
    RssFeedCommit, RssFeedItem, RssHttpValidators, RssSource, RssSourceGroup, RssSourceMetadata,
    StoredFailureSnapshot,
};

const SCHEMA_VERSION: i64 = 3;
const DATABASE_FILE: &str = "rss-v1.sqlite3";
const POLL_LEASE: &str = "industry-rss-poller-v1";
const MAX_PAGE_SIZE: usize = 200;

#[derive(Debug)]
pub struct RssStore {
    connection: Connection,
}

impl RssStore {
    pub fn open(root: impl AsRef<Path>) -> Result<Self, RssError> {
        let root = root.as_ref();
        std::fs::create_dir_all(root).map_err(|_| RssError::Storage)?;
        #[cfg(windows)]
        let root = &std::fs::canonicalize(root).map_err(|_| RssError::Storage)?;
        let db_path = root.join(DATABASE_FILE);

        // Detection preserves source data; recovery requires explicit host confirmation.
        if db_path.exists() {
            // Unknown extensions in a future schema are incompatibility, not corruption.
            if let Ok(version) = migration_support::envelope::read_schema_version_for_open(&db_path)
            {
                if version > SCHEMA_VERSION {
                    return Err(RssError::SchemaTooNew(version));
                }
            }
            if !matches!(
                migration_support::envelope::check_integrity(root, &db_path),
                migration_support::envelope::IntegrityCheckResult::Ok
            ) {
                return Err(RssError::Storage);
            }
        }

        let connection = Connection::open(&db_path).map_err(|_| RssError::Storage)?;
        connection
            .busy_timeout(std::time::Duration::from_secs(5))
            .map_err(|_| RssError::Storage)?;
        connection
            .pragma_update(None, "foreign_keys", "ON")
            .map_err(|_| RssError::Storage)?;

        // A verified backup is required before changing an existing schema.
        let version: i64 = connection
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .map_err(|_| RssError::Storage)?;
        if version < SCHEMA_VERSION
            && (version > 0
                || migration_support::envelope::has_user_schema(&connection)
                    .map_err(|_| RssError::Storage)?)
        {
            migration_support::envelope::require_backup(root, &db_path)
                .map_err(|_| RssError::MigrationBlocked)?;
        }

        let mut store = Self { connection };
        store.migrate()?;
        store
            .connection
            .pragma_update(None, "journal_mode", "WAL")
            .map_err(|_| RssError::Storage)?;

        // Post-migration manifest update (advisory).
        migration_support::envelope::try_update_manifest(
            root,
            "rss",
            SCHEMA_VERSION,
            migration_support::manifest::DatabaseState::Ready,
        );

        Ok(store)
    }

    fn migrate(&mut self) -> Result<(), RssError> {
        let version = self.schema_version()?;
        if migration_support::envelope::check_version_compatibility(SCHEMA_VERSION, version, &[])
            == migration_support::envelope::VersionCompatibility::TooNew
        {
            return Err(RssError::SchemaTooNew(version));
        }
        match version {
            0 => {
                let transaction = self
                    .connection
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|_| RssError::Storage)?;
                transaction
                    .execute_batch(SCHEMA_V3)
                    .map_err(|_| RssError::Storage)?;
                transaction
                    .pragma_update(None, "user_version", SCHEMA_VERSION)
                    .map_err(|_| RssError::Storage)?;
                transaction.commit().map_err(|_| RssError::Storage)
            }
            1 => {
                let transaction = self
                    .connection
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|_| RssError::Storage)?;
                transaction
                    .execute_batch(
                        "ALTER TABLE rss_sources
                         ADD COLUMN source_group TEXT
                         CHECK(source_group IN ('CHINA','GLOBAL'));
                         ALTER TABLE rss_sources ADD COLUMN last_failure_json TEXT;",
                    )
                    .map_err(|_| RssError::Storage)?;
                backfill_failure_snapshots(&transaction)?;
                transaction
                    .pragma_update(None, "user_version", SCHEMA_VERSION)
                    .map_err(|_| RssError::Storage)?;
                transaction.commit().map_err(|_| RssError::Storage)
            }
            2 => {
                let transaction = self
                    .connection
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|_| RssError::Storage)?;
                transaction
                    .execute_batch("ALTER TABLE rss_sources ADD COLUMN last_failure_json TEXT;")
                    .map_err(|_| RssError::Storage)?;
                backfill_failure_snapshots(&transaction)?;
                transaction
                    .pragma_update(None, "user_version", SCHEMA_VERSION)
                    .map_err(|_| RssError::Storage)?;
                transaction.commit().map_err(|_| RssError::Storage)
            }
            SCHEMA_VERSION => Ok(()),
            _ => Err(RssError::Storage), // unreachable: handled above
        }
    }

    pub fn schema_version(&self) -> Result<i64, RssError> {
        self.connection
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .map_err(|_| RssError::Storage)
    }

    pub fn apply_registry(
        &mut self,
        sources: &[RssSourceMetadata],
        now_ms: i64,
    ) -> Result<(), RssError> {
        if now_ms < 0 || !valid_metadata_batch(sources) {
            return Err(RssError::Storage);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| RssError::Storage)?;
        for source in sources {
            transaction
                .execute(
                    "INSERT INTO rss_sources (
                        source_id,name,category,source_group,sort_order,active,next_poll_at_ms
                     ) VALUES (?1,?2,?3,?4,?5,1,?6)
                     ON CONFLICT(source_id) DO UPDATE SET
                        name=excluded.name,
                        category=excluded.category,
                        source_group=excluded.source_group,
                        sort_order=excluded.sort_order,
                        active=1,
                        next_poll_at_ms=CASE
                            WHEN rss_sources.active=0 THEN excluded.next_poll_at_ms
                            ELSE rss_sources.next_poll_at_ms
                        END",
                    params![
                        source.source_id,
                        source.name,
                        source.category,
                        source.source_group.as_str(),
                        source.sort_order,
                        now_ms
                    ],
                )
                .map_err(|_| RssError::Storage)?;
        }
        transaction
            .execute("UPDATE rss_sources SET active=0", [])
            .map_err(|_| RssError::Storage)?;
        for source in sources {
            transaction
                .execute(
                    "UPDATE rss_sources SET active=1 WHERE source_id=?1",
                    [&source.source_id],
                )
                .map_err(|_| RssError::Storage)?;
        }
        transaction.commit().map_err(|_| RssError::Storage)
    }

    pub fn catalog(&self) -> Result<RssCatalog, RssError> {
        let categories = {
            let mut statement = self
                .connection
                .prepare(
                    "SELECT category,MIN(sort_order),COUNT(*)
                     FROM rss_sources WHERE active=1
                     GROUP BY category
                     ORDER BY MIN(sort_order),category",
                )
                .map_err(|_| RssError::Storage)?;
            statement
                .query_map([], |row| {
                    Ok(RssCategory {
                        category: row.get(0)?,
                        sort_order: row.get(1)?,
                        source_count: row.get::<_, i64>(2)? as usize,
                    })
                })
                .map_err(|_| RssError::Storage)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| RssError::Storage)?
        };
        let sources = {
            let mut statement = self
                .connection
                .prepare(
                    "SELECT source_id,name,category,source_group,sort_order,active,
                            last_success_at_ms,last_error_code,last_failure_json
                     FROM rss_sources ORDER BY active DESC,sort_order,source_id",
                )
                .map_err(|_| RssError::Storage)?;
            let rows = statement
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, i64>(5)?,
                        row.get::<_, Option<i64>>(6)?,
                        row.get::<_, Option<String>>(7)?,
                        row.get::<_, Option<String>>(8)?,
                    ))
                })
                .map_err(|_| RssError::Storage)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| RssError::Storage)?;
            rows.into_iter()
                .map(
                    |(
                        source_id,
                        name,
                        category,
                        source_group,
                        sort_order,
                        active,
                        last_success_at_ms,
                        last_error_code,
                        last_failure_json,
                    )| {
                        let source_group = source_group
                            .map(|value| RssSourceGroup::parse(&value).ok_or(RssError::Storage))
                            .transpose()?;
                        let failure = last_failure_json
                            .as_deref()
                            .map(decode_failure_snapshot)
                            .transpose()?;
                        if failure.as_ref().map(|value| value.code.as_str())
                            != last_error_code.as_deref()
                        {
                            return Err(RssError::Storage);
                        }
                        Ok(RssSource {
                            source_id,
                            name,
                            category,
                            source_group,
                            sort_order,
                            active: active == 1,
                            last_success_at_ms,
                            last_error_code,
                            failure,
                        })
                    },
                )
                .collect::<Result<Vec<_>, RssError>>()?
        };
        Ok(RssCatalog {
            categories,
            sources,
        })
    }

    pub fn list_articles(&self, query: &RssArticleQuery) -> Result<RssArticlePage, RssError> {
        if query.limit == 0 {
            return Err(RssError::Storage);
        }
        let limit = query.limit.min(MAX_PAGE_SIZE);
        let sql = "SELECT a.article_id,a.source_id,s.name,s.category,a.original_url,a.title,
                          a.author,a.published_at_ms,a.first_seen_at_ms
                   FROM rss_articles a JOIN rss_sources s USING(source_id)
                   WHERE s.active=1
                     AND (?1 IS NULL OR s.source_group=?1)
                     AND (?2 IS NULL OR s.category=?2)
                   ORDER BY COALESCE(a.published_at_ms,a.first_seen_at_ms) DESC,
                            a.first_seen_at_ms DESC,a.article_id DESC
                   LIMIT ?3 OFFSET ?4";
        let mut statement = self
            .connection
            .prepare(sql)
            .map_err(|_| RssError::Storage)?;
        let fetch_limit = i64::try_from(limit + 1).map_err(|_| RssError::Storage)?;
        let offset = i64::try_from(query.offset).map_err(|_| RssError::Storage)?;
        let source_group = query.source_group.map(RssSourceGroup::as_str);
        let mut data = statement
            .query_map(
                params![source_group, query.category.as_deref(), fetch_limit, offset],
                Self::article_from_row,
            )
            .map_err(|_| RssError::Storage)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| RssError::Storage)?;
        let next_offset = (data.len() > limit).then_some(query.offset.saturating_add(limit));
        data.truncate(limit);
        Ok(RssArticlePage { data, next_offset })
    }

    pub fn article(&self, article_id: &str) -> Result<Option<RssArticle>, RssError> {
        self.connection
            .query_row(
                "SELECT a.article_id,a.source_id,s.name,s.category,a.original_url,a.title,
                        a.author,a.published_at_ms,a.first_seen_at_ms
                 FROM rss_articles a JOIN rss_sources s USING(source_id)
                 WHERE s.active=1 AND a.article_id=?1",
                [article_id],
                Self::article_from_row,
            )
            .optional()
            .map_err(|_| RssError::Storage)
    }

    /// Returns `(article_id, original_url)` for every active article whose URL `matches`.
    pub fn find_article_ids(
        &self,
        mut matches: impl FnMut(&str) -> bool,
    ) -> Result<Vec<(String, String)>, RssError> {
        let mut statement = self
            .connection
            .prepare(
                "SELECT a.article_id,a.original_url
                 FROM rss_articles a JOIN rss_sources s USING(source_id)
                 WHERE s.active=1 ORDER BY a.article_id",
            )
            .map_err(|_| RssError::Storage)?;
        let mut rows = statement.query([]).map_err(|_| RssError::Storage)?;
        let mut found = Vec::new();
        while let Some(row) = rows.next().map_err(|_| RssError::Storage)? {
            let url: String = row.get(1).map_err(|_| RssError::Storage)?;
            if matches(&url) {
                found.push((row.get(0).map_err(|_| RssError::Storage)?, url));
            }
        }
        Ok(found)
    }

    fn article_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RssArticle> {
        Ok(RssArticle {
            article_id: row.get(0)?,
            source_id: row.get(1)?,
            source_name: row.get(2)?,
            category: row.get(3)?,
            original_url: row.get(4)?,
            title: row.get(5)?,
            author: row.get(6)?,
            published_at_ms: row.get(7)?,
            first_seen_at_ms: row.get(8)?,
        })
    }

    pub fn due_sources(&self, now_ms: i64, maximum: usize) -> Result<Vec<RssDueSource>, RssError> {
        if now_ms < 0 {
            return Err(RssError::Storage);
        }
        let maximum = i64::try_from(maximum).map_err(|_| RssError::Storage)?;
        let mut statement = self
            .connection
            .prepare(
                "SELECT source_id,etag,last_modified,consecutive_failures
                 FROM rss_sources
                 WHERE active=1 AND (next_poll_at_ms IS NULL OR next_poll_at_ms<=?1)
                 ORDER BY COALESCE(next_poll_at_ms,0),sort_order,source_id
                 LIMIT ?2",
            )
            .map_err(|_| RssError::Storage)?;
        statement
            .query_map(params![now_ms, maximum], |row| {
                let failures: i64 = row.get(3)?;
                Ok(RssDueSource {
                    source_id: row.get(0)?,
                    etag: row.get(1)?,
                    last_modified: row.get(2)?,
                    consecutive_failures: u32::try_from(failures).unwrap_or(u32::MAX),
                })
            })
            .map_err(|_| RssError::Storage)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| RssError::Storage)
    }

    pub fn save_feed_success(&mut self, commit: &RssFeedCommit) -> Result<usize, RssError> {
        if commit.source_id.is_empty()
            || commit.now_ms < 0
            || commit.next_poll_at_ms < commit.now_ms
        {
            return Err(RssError::Storage);
        }
        let normalized_items = commit
            .items
            .iter()
            .map(normalize_feed_item)
            .collect::<Result<Vec<_>, _>>()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| RssError::Storage)?;
        let mut inserted = 0;
        for item in normalized_items {
            let guid_article_id = if let Some(guid) = item.guid.as_deref() {
                transaction
                    .query_row(
                        "SELECT article_id FROM rss_articles WHERE source_id=?1 AND guid=?2",
                        params![commit.source_id, guid],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()
                    .map_err(|_| RssError::Storage)?
            } else {
                None
            };
            let url_article_id = transaction
                .query_row(
                    "SELECT article_id FROM rss_articles WHERE source_id=?1 AND original_url=?2",
                    params![commit.source_id, item.original_url],
                    |row| row.get::<_, String>(0),
                )
                .optional()
                .map_err(|_| RssError::Storage)?;
            let article_id = match (guid_article_id, url_article_id) {
                (Some(guid_id), Some(url_id)) if guid_id != url_id => {
                    let detached = transaction
                        .execute(
                            "UPDATE rss_articles SET guid=NULL WHERE article_id=?1 AND guid=?2",
                            params![guid_id, item.guid.as_deref()],
                        )
                        .map_err(|_| RssError::Storage)?;
                    if detached != 1 {
                        return Err(RssError::Storage);
                    }
                    Some(url_id)
                }
                (Some(article_id), _) => Some(article_id),
                (None, Some(article_id)) => Some(article_id),
                (None, None) => None,
            };
            if let Some(article_id) = article_id {
                transaction
                    .execute(
                        "UPDATE rss_articles SET guid=COALESCE(?1,guid),original_url=?2,title=?3,
                         author=?4,published_at_ms=?5,last_seen_at_ms=?6 WHERE article_id=?7",
                        params![
                            item.guid,
                            item.original_url,
                            item.title,
                            item.author,
                            item.published_at_ms,
                            commit.now_ms,
                            article_id
                        ],
                    )
                    .map_err(|_| RssError::Storage)?;
            } else {
                let article_id = article_id_for(&commit.source_id, &item, commit.now_ms);
                transaction
                    .execute(
                        "INSERT INTO rss_articles (
                            article_id,source_id,guid,original_url,title,author,published_at_ms,
                            first_seen_at_ms,last_seen_at_ms
                         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?8)",
                        params![
                            article_id,
                            commit.source_id,
                            item.guid,
                            item.original_url,
                            item.title,
                            item.author,
                            item.published_at_ms,
                            commit.now_ms
                        ],
                    )
                    .map_err(|_| RssError::Storage)?;
                inserted += 1;
            }
        }
        update_success(
            &transaction,
            &commit.source_id,
            &commit.validators,
            commit.now_ms,
            commit.next_poll_at_ms,
        )?;
        transaction.commit().map_err(|_| RssError::Storage)?;
        Ok(inserted)
    }

    pub fn save_not_modified(
        &mut self,
        source_id: &str,
        validators: &RssHttpValidators,
        now_ms: i64,
        next_poll_at_ms: i64,
    ) -> Result<(), RssError> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| RssError::Storage)?;
        update_success(&transaction, source_id, validators, now_ms, next_poll_at_ms)?;
        transaction.commit().map_err(|_| RssError::Storage)
    }

    pub fn save_failure(
        &mut self,
        source_id: &str,
        code: &str,
        now_ms: i64,
        next_poll_at_ms: i64,
    ) -> Result<(), RssError> {
        if source_id.is_empty()
            || !valid_failure_code(code)
            || !(0..=MAX_PUBLIC_TIMESTAMP_MS).contains(&now_ms)
            || next_poll_at_ms < now_ms
        {
            return Err(RssError::Storage);
        }
        let failure_json = serde_json::to_string(&serde_json::json!({
            "version": 1,
            "code": code,
            "occurredAtMs": now_ms,
        }))
        .map_err(|_| RssError::Storage)?;
        let changed = self
            .connection
            .execute(
                "UPDATE rss_sources SET last_attempt_at_ms=?1,
                 consecutive_failures=consecutive_failures+1,last_error_code=?2,
                 last_failure_json=?3,next_poll_at_ms=?4
                 WHERE source_id=?5",
                params![now_ms, code, failure_json, next_poll_at_ms, source_id],
            )
            .map_err(|_| RssError::Storage)?;
        if changed == 1 {
            Ok(())
        } else {
            Err(RssError::Storage)
        }
    }

    pub fn try_acquire_poll_lease(
        &mut self,
        holder: &str,
        now_ms: i64,
        expires_at_ms: i64,
    ) -> Result<bool, RssError> {
        if holder.is_empty() || holder.len() > 256 || now_ms < 0 || expires_at_ms <= now_ms {
            return Err(RssError::Storage);
        }
        let changed = self
            .connection
            .execute(
                "INSERT INTO rss_poll_lease (lease_name,holder_id,acquired_at_ms,expires_at_ms)
                 VALUES (?1,?2,?3,?4)
                 ON CONFLICT(lease_name) DO UPDATE SET
                    holder_id=excluded.holder_id,
                    acquired_at_ms=excluded.acquired_at_ms,
                    expires_at_ms=excluded.expires_at_ms
                 WHERE rss_poll_lease.expires_at_ms<=excluded.acquired_at_ms
                    OR rss_poll_lease.holder_id=excluded.holder_id",
                params![POLL_LEASE, holder, now_ms, expires_at_ms],
            )
            .map_err(|_| RssError::Storage)?;
        Ok(changed > 0)
    }

    pub fn release_poll_lease(&mut self, holder: &str) -> Result<(), RssError> {
        if holder.is_empty() || holder.len() > 256 {
            return Err(RssError::Storage);
        }
        self.connection
            .execute(
                "DELETE FROM rss_poll_lease WHERE lease_name=?1 AND holder_id=?2",
                params![POLL_LEASE, holder],
            )
            .map_err(|_| RssError::Storage)?;
        Ok(())
    }
}

fn valid_metadata_batch(sources: &[RssSourceMetadata]) -> bool {
    let mut source_ids = HashSet::with_capacity(sources.len());
    sources.iter().all(|source| {
        !source.source_id.trim().is_empty()
            && !source.name.trim().is_empty()
            && !source.category.trim().is_empty()
            && source_ids.insert(source.source_id.as_str())
    })
}

fn normalize_feed_item(item: &RssFeedItem) -> Result<RssFeedItem, RssError> {
    let mut url = reqwest::Url::parse(&item.original_url).map_err(|_| RssError::Storage)?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(RssError::Storage);
    }
    url.set_fragment(None);
    let title = item.title.trim();
    if title.is_empty() {
        return Err(RssError::Storage);
    }
    Ok(RssFeedItem {
        guid: item
            .guid
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned),
        original_url: url.to_string(),
        title: title.to_owned(),
        author: item
            .author
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned),
        published_at_ms: item.published_at_ms,
    })
}

fn article_id_for(source_id: &str, item: &RssFeedItem, now_ms: i64) -> String {
    let mut digest = Sha256::new();
    digest.update(b"industry-rss-article-v1\0");
    digest.update(source_id.as_bytes());
    digest.update(b"\0");
    digest.update(
        item.guid
            .as_deref()
            .unwrap_or(&item.original_url)
            .as_bytes(),
    );
    digest.update(b"\0");
    digest.update(now_ms.to_be_bytes());
    hex::encode(digest.finalize())
}

fn update_success(
    transaction: &rusqlite::Transaction<'_>,
    source_id: &str,
    validators: &RssHttpValidators,
    now_ms: i64,
    next_poll_at_ms: i64,
) -> Result<(), RssError> {
    if source_id.is_empty() || now_ms < 0 || next_poll_at_ms < now_ms {
        return Err(RssError::Storage);
    }
    let changed = transaction
        .execute(
            "UPDATE rss_sources SET etag=?1,last_modified=?2,last_attempt_at_ms=?3,
             last_success_at_ms=?3,consecutive_failures=0,last_error_code=NULL,
             last_failure_json=NULL,next_poll_at_ms=?4
             WHERE source_id=?5",
            params![
                validators.etag,
                validators.last_modified,
                now_ms,
                next_poll_at_ms,
                source_id
            ],
        )
        .map_err(|_| RssError::Storage)?;
    if changed == 1 {
        Ok(())
    } else {
        Err(RssError::Storage)
    }
}

fn backfill_failure_snapshots(transaction: &rusqlite::Transaction<'_>) -> Result<(), RssError> {
    let legacy = {
        let mut statement = transaction
            .prepare(
                "SELECT source_id,last_error_code,last_attempt_at_ms FROM rss_sources
                 WHERE last_error_code IS NOT NULL",
            )
            .map_err(|_| RssError::Storage)?;
        statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<i64>>(2)?,
                ))
            })
            .map_err(|_| RssError::Storage)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| RssError::Storage)?
    };
    for (source_id, code, occurred_at_ms) in legacy {
        let occurred_at_ms = occurred_at_ms.ok_or(RssError::Storage)?;
        if !valid_failure_code(&code) || !(0..=MAX_PUBLIC_TIMESTAMP_MS).contains(&occurred_at_ms) {
            return Err(RssError::Storage);
        }
        let failure_json = serde_json::to_string(&serde_json::json!({
            "version": 1,
            "code": code,
            "occurredAtMs": occurred_at_ms,
        }))
        .map_err(|_| RssError::Storage)?;
        transaction
            .execute(
                "UPDATE rss_sources SET last_failure_json=?1 WHERE source_id=?2",
                params![failure_json, source_id],
            )
            .map_err(|_| RssError::Storage)?;
    }
    Ok(())
}

fn decode_failure_snapshot(value: &str) -> Result<StoredFailureSnapshot, RssError> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Document {
        version: u8,
        code: String,
        occurred_at_ms: i64,
    }
    if value.len() > 512 {
        return Err(RssError::Storage);
    }
    let document: Document = serde_json::from_str(value).map_err(|_| RssError::Storage)?;
    if document.version != 1
        || !valid_failure_code(&document.code)
        || !(0..=MAX_PUBLIC_TIMESTAMP_MS).contains(&document.occurred_at_ms)
    {
        return Err(RssError::Storage);
    }
    Ok(StoredFailureSnapshot {
        version: document.version,
        code: document.code,
        occurred_at_ms: document.occurred_at_ms,
    })
}

fn valid_failure_code(code: &str) -> bool {
    !code.is_empty()
        && code.len() <= 128
        && code
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

#[cfg(test)]
mod tests;

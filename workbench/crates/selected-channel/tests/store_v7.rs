use std::fs;

mod support;

use catalyst_selected_channel::wechat::{
    AccountSyncState, Continuity, FeedCommit, FeedHttpState, ServerAccount, StoreError,
    UNCATEGORIZED_ID,
};
use rusqlite::{Connection, params};
use support::account_scoped::{PRODUCT_ACCOUNT_ID, SelectedChannelStore};
use tempfile::tempdir;

const DATABASE: &str = "wechat-v1.sqlite3";
const BACKUP: &str = "wechat-v1.pre-v7.sqlite3";

#[test]
fn v7_migration_preserves_every_article_and_download_file() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    prepare_v6(&root);
    let path = root.join(DATABASE);
    let before = snapshot(&path);
    let file_path = root.join("content/downloaded/article.html");
    let file_bytes = fs::read(&file_path).unwrap();

    let store = SelectedChannelStore::open(&root).unwrap();

    assert_eq!(store.schema_version().unwrap(), 10);
    drop(store);
    let v10_table_count: i64 = Connection::open(&path)
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master
             WHERE type='table' AND name='wechat_subscription_operations'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(v10_table_count, 1);
    assert_eq!(snapshot(&path), before);
    assert_eq!(fs::read(&file_path).unwrap(), file_bytes);

    let backup_path = root.join(BACKUP);
    assert!(backup_path.is_file());
    let backup = Connection::open(&backup_path).unwrap();
    assert_eq!(
        backup
            .pragma_query_value(None, "quick_check", |row| row.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    assert_eq!(
        backup
            .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        6
    );
    drop(backup);

    let connection = Connection::open(&path).unwrap();
    assert!(!table_exists(&connection, "industry_sources"));
    assert!(!table_exists(&connection, "industry_articles"));
    insert_article(
        &connection,
        "same-url-other-account",
        "account-2",
        "https://mp.weixin.qq.com/s/ready",
        "pending",
        "not_downloaded",
        None,
    )
    .unwrap();
    assert!(
        insert_article(
            &connection,
            "same-url-same-account",
            "account-1",
            "https://mp.weixin.qq.com/s/ready",
            "pending",
            "not_downloaded",
            None,
        )
        .is_err()
    );
}

#[test]
fn failed_v7_migration_rolls_back_and_keeps_version_six() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    prepare_v6(&root);
    let path = root.join(DATABASE);
    let before = snapshot(&path);
    let file_path = root.join("content/downloaded/article.html");
    let file_bytes = fs::read(&file_path).unwrap();
    let connection = Connection::open(&path).unwrap();
    connection
        .execute("CREATE TABLE wechat_feed_sync_state (broken INTEGER)", [])
        .unwrap();
    drop(connection);

    let error = SelectedChannelStore::open(&root).unwrap_err();

    assert!(matches!(error, StoreError::Database(_)));
    assert_eq!(fs::read(&file_path).unwrap(), file_bytes);
    let connection = Connection::open(&path).unwrap();
    assert_eq!(
        connection
            .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        6
    );
    assert_eq!(snapshot(&path), before);
    assert_eq!(
        connection
            .query_row("SELECT COUNT(*) FROM wechat_articles", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        3
    );
    assert!(root.join(BACKUP).is_file());
    // Remove only the injected conflicting table, then exercise the real retry and repeated open.
    connection
        .execute("DROP TABLE wechat_feed_sync_state", [])
        .unwrap();
    drop(connection);
    for _ in 0..2 {
        let reopened = SelectedChannelStore::open(&root).unwrap();
        assert_eq!(reopened.schema_version().unwrap(), 10);
        drop(reopened);
        assert_eq!(snapshot(&path), before);
        assert_eq!(fs::read(&file_path).unwrap(), file_bytes);
    }
}

#[test]
fn feed_state_and_poll_lease_are_persistent_and_fenced() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    let mut store = SelectedChannelStore::open(&root).unwrap();
    store
        .merge_user_source(&ServerAccount {
            fakeid: "fakeid-sync".into(),
            nickname: "同步号".into(),
            alias: String::new(),
            avatar_url: String::new(),
            server_category_id: None,
            server_category_name: None,
            discovery_url: "https://example.com/api/rss/fakeid-sync".into(),
        })
        .unwrap();
    let account_id = store.account_id_by_fakeid("fakeid-sync").unwrap().unwrap();
    store.set_subscription(&account_id, true, false).unwrap();

    let initial = store.feed_sync_state(&account_id).unwrap();
    assert_eq!(initial.account_id, account_id);
    assert_eq!(initial.continuity, Continuity::Unknown);
    assert_eq!(initial.consecutive_errors, 0);
    assert!(!initial.initial_sync_complete);
    assert_eq!(
        store.list_accounts().unwrap()[0].sync_state,
        AccountSyncState::WaitingFirstSync
    );

    store
        .save_feed_failure(&account_id, "transport", 2_000)
        .unwrap();
    let persisted_failure_at_ms = store
        .save_feed_failure(&account_id, "http_503", 4_000)
        .unwrap();
    let failed = store.feed_sync_state(&account_id).unwrap();
    assert_eq!(failed.consecutive_errors, 2);
    assert_eq!(failed.last_error.as_deref(), Some("http_503"));
    assert_eq!(failed.next_due_at_ms, Some(4_000));
    drop(store);
    let mut store = SelectedChannelStore::open(&root).unwrap();
    let account = &store.list_accounts().unwrap()[0];
    assert_eq!(account.failure.as_ref().unwrap().version, 1);
    assert_eq!(account.failure.as_ref().unwrap().code, "http_503");
    assert_eq!(
        account.failure.as_ref().unwrap().occurred_at_ms,
        persisted_failure_at_ms
    );
    assert_eq!(account.sync_state, AccountSyncState::Retrying);

    let archive_cursor = "https://example.com/api/rss/fakeid-sync/archive?before_id=100".to_owned();
    store
        .save_feed_success(&FeedCommit {
            account_id: account_id.clone(),
            items: Vec::new(),
            http: FeedHttpState {
                etag: Some("\"cursor\"".into()),
                last_modified: None,
                cache_until_ms: Some(10_000),
            },
            head_guid: Some("old-head".into()),
            archive_cursor: Some(archive_cursor.clone()),
            continuity: Continuity::Complete,
            next_due_at_ms: 5_000,
        })
        .unwrap();
    drop(store);

    let mut store = SelectedChannelStore::open(&root).unwrap();
    let pending = store.feed_sync_state(&account_id).unwrap();
    assert_eq!(pending.head_guid.as_deref(), Some("old-head"));
    assert_eq!(
        pending.archive_cursor.as_deref(),
        Some(archive_cursor.as_str())
    );
    assert_eq!(
        store.list_accounts().unwrap()[0].sync_state,
        AccountSyncState::CatchingUp
    );
    store
        .save_feed_success(&FeedCommit {
            account_id: account_id.clone(),
            items: Vec::new(),
            http: FeedHttpState {
                etag: Some("\"complete\"".into()),
                last_modified: None,
                cache_until_ms: Some(20_000),
            },
            head_guid: Some("new-head".into()),
            archive_cursor: None,
            continuity: Continuity::Complete,
            next_due_at_ms: 20_000,
        })
        .unwrap();
    let complete = store.feed_sync_state(&account_id).unwrap();
    assert_eq!(complete.head_guid.as_deref(), Some("new-head"));
    assert!(complete.archive_cursor.is_none());
    assert_eq!(
        store.list_accounts().unwrap()[0].sync_state,
        AccountSyncState::Current
    );

    assert!(store.try_acquire_poll_lease("holder-a", 100, 200).unwrap());
    assert!(!store.try_acquire_poll_lease("holder-b", 150, 250).unwrap());
    assert!(store.try_acquire_poll_lease("holder-b", 200, 300).unwrap());
    store.release_poll_lease("holder-a").unwrap();
    assert!(!store.try_acquire_poll_lease("holder-a", 250, 350).unwrap());
    store.release_poll_lease("holder-b").unwrap();
    assert!(store.try_acquire_poll_lease("holder-a", 250, 350).unwrap());
}

#[test]
fn legacy_refresh_writers_keep_account_failure_snapshot_consistent() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    let mut store = SelectedChannelStore::open(&root).unwrap();
    store
        .merge_user_source(&ServerAccount {
            fakeid: "legacy-refresh".into(),
            nickname: "旧刷新入口".into(),
            alias: String::new(),
            avatar_url: String::new(),
            server_category_id: None,
            server_category_name: None,
            discovery_url: "https://example.com/api/rss/legacy-refresh".into(),
        })
        .unwrap();
    let account_id = store
        .account_id_by_fakeid("legacy-refresh")
        .unwrap()
        .unwrap();

    store
        .record_refresh_failure(&account_id, "feed-host-unavailable")
        .unwrap();
    drop(store);

    let mut store = SelectedChannelStore::open(&root).unwrap();
    let account = store
        .list_accounts()
        .unwrap()
        .into_iter()
        .find(|account| account.account_id == account_id)
        .unwrap();
    assert_eq!(
        account.last_update_error.as_deref(),
        Some("feed-host-unavailable")
    );
    assert_eq!(
        account
            .failure
            .as_ref()
            .map(|failure| failure.code.as_str()),
        Some("feed-host-unavailable")
    );

    store.record_refresh_success(&account_id, &[]).unwrap();
    let account = store
        .list_accounts()
        .unwrap()
        .into_iter()
        .find(|account| account.account_id == account_id)
        .unwrap();
    assert_eq!(account.last_update_error, None);
    assert_eq!(account.failure, None);
}

#[test]
fn legacy_refresh_failure_writer_rejects_codes_its_reader_cannot_decode() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    let mut store = SelectedChannelStore::open(&root).unwrap();
    store
        .merge_user_source(&ServerAccount {
            fakeid: "invalid-refresh-code".into(),
            nickname: "非法错误码".into(),
            alias: String::new(),
            avatar_url: String::new(),
            server_category_id: None,
            server_category_name: None,
            discovery_url: "https://example.com/api/rss/invalid-refresh-code".into(),
        })
        .unwrap();
    let account_id = store
        .account_id_by_fakeid("invalid-refresh-code")
        .unwrap()
        .unwrap();

    for code in [
        "x".repeat(257),
        "contains a space".to_owned(),
        "错误".to_owned(),
    ] {
        assert!(matches!(
            store.record_refresh_failure(&account_id, &code),
            Err(StoreError::InvalidMutation)
        ));
    }
    drop(store);

    let store = SelectedChannelStore::open(&root).unwrap();
    let account = store
        .list_accounts()
        .unwrap()
        .into_iter()
        .find(|account| account.account_id == account_id)
        .unwrap();
    assert_eq!(account.last_update_error, None);
    assert_eq!(account.failure, None);
}

#[test]
fn changing_a_discovery_url_resets_feed_state_for_an_immediate_first_sync() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    let mut store = SelectedChannelStore::open(&root).unwrap();
    let mut account = ServerAccount {
        fakeid: "source-change".into(),
        nickname: "换源公众号".into(),
        alias: String::new(),
        avatar_url: String::new(),
        server_category_id: None,
        server_category_name: None,
        discovery_url: "https://old.example/feed.xml".into(),
    };
    store.merge_user_source(&account).unwrap();
    let account_id = store
        .account_id_by_fakeid("source-change")
        .unwrap()
        .unwrap();
    store.set_subscription(&account_id, true, false).unwrap();
    store
        .save_feed_success(&FeedCommit {
            account_id: account_id.clone(),
            items: Vec::new(),
            http: FeedHttpState {
                etag: Some("\"old-etag\"".into()),
                last_modified: Some("Wed, 29 Jul 2026 09:55:02 GMT".into()),
                cache_until_ms: Some(i64::MAX),
            },
            head_guid: Some("old-head".into()),
            archive_cursor: Some("https://old.example/archive.xml".into()),
            continuity: Continuity::Complete,
            next_due_at_ms: i64::MAX,
        })
        .unwrap();

    account.discovery_url = "https://new.example/feed.xml".into();
    store.merge_user_source(&account).unwrap();

    let reset = store.feed_sync_state(&account_id).unwrap();
    assert_eq!(reset.etag, None);
    assert_eq!(reset.last_modified, None);
    assert_eq!(reset.cache_until_ms, None);
    assert_eq!(reset.next_due_at_ms, None);
    assert_eq!(reset.head_guid, None);
    assert_eq!(reset.archive_cursor, None);
    assert_eq!(reset.continuity, Continuity::Unknown);
    assert!(!reset.initial_sync_complete);
}

#[test]
fn refreshing_an_unchanged_discovery_url_preserves_feed_state() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    let mut store = SelectedChannelStore::open(&root).unwrap();
    let account = ServerAccount {
        fakeid: "same-source".into(),
        nickname: "原源公众号".into(),
        alias: String::new(),
        avatar_url: String::new(),
        server_category_id: None,
        server_category_name: None,
        discovery_url: "https://same.example/feed.xml".into(),
    };
    store.merge_user_source(&account).unwrap();
    let account_id = store.account_id_by_fakeid("same-source").unwrap().unwrap();
    store.set_subscription(&account_id, true, false).unwrap();
    store
        .save_feed_success(&FeedCommit {
            account_id: account_id.clone(),
            items: Vec::new(),
            http: FeedHttpState {
                etag: Some("\"same-etag\"".into()),
                last_modified: None,
                cache_until_ms: Some(10_000),
            },
            head_guid: Some("same-head".into()),
            archive_cursor: None,
            continuity: Continuity::Complete,
            next_due_at_ms: 20_000,
        })
        .unwrap();

    store.merge_user_source(&account).unwrap();

    let preserved = store.feed_sync_state(&account_id).unwrap();
    assert_eq!(preserved.etag.as_deref(), Some("\"same-etag\""));
    assert_eq!(preserved.cache_until_ms, Some(10_000));
    assert_eq!(preserved.next_due_at_ms, Some(20_000));
    assert_eq!(preserved.head_guid.as_deref(), Some("same-head"));
    assert!(preserved.initial_sync_complete);
}

fn prepare_v6(root: &std::path::Path) {
    drop(SelectedChannelStore::open(root).unwrap());
    let path = root.join(DATABASE);
    let connection = Connection::open(&path).unwrap();
    let version: i64 = connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    connection
        .execute("DROP TABLE IF EXISTS wechat_legacy_owner", [])
        .unwrap();
    if version >= 7 {
        downgrade_articles_to_v6(&connection);
    }
    if version >= 8 {
        connection
            .execute(
                "ALTER TABLE wechat_accounts DROP COLUMN last_failure_json",
                [],
            )
            .unwrap();
    }
    connection
        .execute("DROP TABLE IF EXISTS wechat_feed_sync_state", [])
        .unwrap();
    connection
        .execute("DROP TABLE IF EXISTS wechat_poll_lease", [])
        .unwrap();
    connection
        .execute_batch(
            "CREATE TABLE industry_sources (
               source_id TEXT PRIMARY KEY NOT NULL,
               name TEXT NOT NULL,
               category TEXT NOT NULL,
               enabled INTEGER NOT NULL,
               active INTEGER NOT NULL,
               sort_order INTEGER NOT NULL
             );
             CREATE TABLE industry_articles (
               id INTEGER PRIMARY KEY,
               source_id TEXT NOT NULL REFERENCES industry_sources(source_id),
               item_key TEXT NOT NULL,
               title TEXT NOT NULL,
               url TEXT NOT NULL,
               summary TEXT,
               author TEXT,
               published_at INTEGER,
               discovered_at INTEGER NOT NULL,
               UNIQUE(source_id, item_key)
             );
             INSERT INTO industry_sources
               VALUES ('legacy-source', '旧行业源', '行业', 1, 1, 0);
             INSERT INTO industry_articles
               VALUES (1, 'legacy-source', 'legacy-item', '旧文章',
                       'https://example.com/legacy', NULL, NULL, 1, 1);",
        )
        .unwrap();
    drop_v10_subscription_tables(&connection);
    connection.pragma_update(None, "user_version", 6).unwrap();
    insert_account(&connection, "account-1", "fakeid-1");
    insert_account(&connection, "account-2", "fakeid-2");
    insert_article(
        &connection,
        "ready",
        "account-1",
        "https://mp.weixin.qq.com/s/ready",
        "ready",
        "not_downloaded",
        None,
    )
    .unwrap();
    insert_article(
        &connection,
        "failed",
        "account-1",
        "https://mp.weixin.qq.com/s/failed",
        "failed",
        "not_downloaded",
        None,
    )
    .unwrap();
    insert_article(
        &connection,
        "downloaded",
        "account-1",
        "https://mp.weixin.qq.com/s/downloaded",
        "ready",
        "downloaded",
        Some("content/downloaded/article.html"),
    )
    .unwrap();
    connection
        .execute(
            "UPDATE wechat_articles
             SET title='下载文章', summary='摘要', author_name='作者',
                 cover_url='https://mmbiz.qpic.cn/cover', published_at_ms=123,
                 original_published_at_ms=120, is_original=1, source_biz='biz',
                 source_mid='mid', source_idx=1, source_sn='sn',
                 metadata_parsed_at_ms=130, parse_error=NULL,
                 content_hash=?1, updated_at_ms=140
             WHERE article_id='downloaded'",
            ["a".repeat(64)],
        )
        .unwrap();
    drop(connection);
    let content = root.join("content/downloaded");
    fs::create_dir_all(&content).unwrap();
    fs::write(content.join("article.html"), b"preserve exact bytes").unwrap();
    let _ = fs::remove_file(root.join(BACKUP));
}

fn downgrade_articles_to_v6(connection: &Connection) {
    connection
        .pragma_update(None, "foreign_keys", "OFF")
        .unwrap();
    connection
        .execute_batch(
            "ALTER TABLE wechat_articles RENAME TO wechat_articles_v7;
             CREATE TABLE wechat_articles (
               article_id TEXT PRIMARY KEY NOT NULL,
               account_id TEXT NOT NULL REFERENCES wechat_accounts(account_id) ON DELETE CASCADE,
               original_url TEXT NOT NULL UNIQUE, title TEXT, summary TEXT, author_name TEXT,
               cover_url TEXT, published_at_ms INTEGER, original_published_at_ms INTEGER,
               is_original INTEGER CHECK (is_original IN (0,1)), source_biz TEXT,
               source_mid TEXT, source_idx INTEGER, source_sn TEXT,
               metadata_parsed_at_ms INTEGER, discovered_at_ms INTEGER NOT NULL,
               parse_status TEXT NOT NULL CHECK (parse_status IN ('pending','ready','failed')),
               parse_error TEXT,
               download_state TEXT NOT NULL CHECK (download_state IN ('not_downloaded','downloaded')),
               html_path TEXT, content_hash TEXT, created_at_ms INTEGER NOT NULL,
               updated_at_ms INTEGER NOT NULL,
               CHECK ((download_state='not_downloaded' AND html_path IS NULL)
                   OR (download_state='downloaded' AND html_path IS NOT NULL))
             );
             INSERT INTO wechat_articles (
               article_id,account_id,original_url,title,summary,author_name,cover_url,
               published_at_ms,original_published_at_ms,is_original,source_biz,source_mid,
               source_idx,source_sn,metadata_parsed_at_ms,discovered_at_ms,parse_status,
               parse_error,download_state,html_path,content_hash,created_at_ms,updated_at_ms
             ) SELECT article_id,account_id,original_url,title,summary,author_name,cover_url,
                      published_at_ms,original_published_at_ms,is_original,source_biz,source_mid,
                      source_idx,source_sn,metadata_parsed_at_ms,discovered_at_ms,parse_status,
                      parse_error,download_state,html_path,content_hash,created_at_ms,updated_at_ms
               FROM wechat_articles_v7;
             DROP TABLE wechat_articles_v7;
             CREATE INDEX wechat_articles_feed
               ON wechat_articles(published_at_ms DESC, discovered_at_ms DESC, article_id);
             CREATE INDEX wechat_articles_discovered
               ON wechat_articles(discovered_at_ms DESC, article_id);",
        )
        .unwrap();
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .unwrap();
}

fn insert_account(connection: &Connection, account_id: &str, fakeid: &str) {
    let has_product_account_id = connection
        .prepare("PRAGMA table_info(wechat_accounts)")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
        .iter()
        .any(|column| column == "product_account_id");
    if has_product_account_id {
        connection
            .execute(
                "INSERT INTO wechat_accounts (
                   product_account_id,account_id,fakeid,nickname,alias,avatar_url,local_category_id,
                   category_assignment,subscribed,server_present,user_managed,created_at_ms,updated_at_ms
                 ) VALUES (?1,?2,?3,'公众号','','',?4,'user',1,0,1,1,1)",
                params![PRODUCT_ACCOUNT_ID, account_id, fakeid, UNCATEGORIZED_ID],
            )
            .unwrap();
        return;
    }
    connection
        .execute(
            "INSERT INTO wechat_accounts (
               account_id,fakeid,nickname,alias,avatar_url,local_category_id,
               category_assignment,subscribed,server_present,user_managed,created_at_ms,updated_at_ms
             ) VALUES (?1,?2,'公众号','','',?3,'user',1,0,1,1,1)",
            params![account_id, fakeid, UNCATEGORIZED_ID],
        )
        .unwrap();
}

fn insert_article(
    connection: &Connection,
    article_id: &str,
    account_id: &str,
    original_url: &str,
    parse_status: &str,
    download_state: &str,
    html_path: Option<&str>,
) -> rusqlite::Result<usize> {
    let has_product_account_id = connection
        .prepare("PRAGMA table_info(wechat_articles)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?
        .iter()
        .any(|column| column == "product_account_id");
    if has_product_account_id {
        return connection.execute(
            "INSERT INTO wechat_articles (
               product_account_id,article_id,account_id,original_url,discovered_at_ms,
               parse_status,parse_error,download_state,html_path,created_at_ms,updated_at_ms
             ) VALUES (?1,?2,?3,?4,10,?5,CASE WHEN ?5='failed' THEN 'parse' END,?6,?7,10,10)",
            params![
                PRODUCT_ACCOUNT_ID,
                article_id,
                account_id,
                original_url,
                parse_status,
                download_state,
                html_path
            ],
        );
    }
    connection.execute(
        "INSERT INTO wechat_articles (
           article_id,account_id,original_url,discovered_at_ms,parse_status,parse_error,
           download_state,html_path,created_at_ms,updated_at_ms
         ) VALUES (?1,?2,?3,10,?4,CASE WHEN ?4='failed' THEN 'parse' END,?5,?6,10,10)",
        params![
            article_id,
            account_id,
            original_url,
            parse_status,
            download_state,
            html_path
        ],
    )
}

fn snapshot(path: &std::path::Path) -> Vec<(String, String, String, String, Option<String>)> {
    let connection = Connection::open(path).unwrap();
    connection
        .prepare(
            "SELECT article_id,account_id,parse_status,download_state,html_path
             FROM wechat_articles ORDER BY article_id",
        )
        .unwrap()
        .query_map([], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
}

fn table_exists(connection: &Connection, table: &str) -> bool {
    connection
        .query_row(
            "SELECT EXISTS(
               SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1
             )",
            [table],
            |row| row.get(0),
        )
        .unwrap()
}

fn drop_v10_subscription_tables(connection: &Connection) {
    connection
        .execute_batch(
            "DROP TABLE IF EXISTS wechat_subscription_poll_schedule;
             DROP TABLE IF EXISTS wechat_subscription_notification_cursor;
             DROP TABLE IF EXISTS wechat_subscription_notifications;
             DROP TABLE IF EXISTS wechat_hub_memberships;
             DROP TABLE IF EXISTS wechat_subscription_operations;
             DROP TABLE IF EXISTS wechat_subscription_quota;
             DROP TABLE IF EXISTS wechat_subscription_owner_epoch;",
        )
        .unwrap();
}

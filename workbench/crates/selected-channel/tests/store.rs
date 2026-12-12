use std::fs;

mod support;

use catalyst_selected_channel::wechat::{
    ArticleQuery, ArticleSort, CategoryAssignment, StoreError, UNCATEGORIZED_ID,
    WechatArticleMetadata,
};
use rusqlite::{Connection, params};
use support::account_scoped::{PRODUCT_ACCOUNT_ID, SelectedChannelStore};
use tempfile::tempdir;

#[cfg(windows)]
#[test]
fn opens_wechat_database_when_its_wal_path_exceeds_max_path() {
    let directory = tempdir().unwrap();
    let database_file = "wechat-v1.sqlite3";
    let nested_length = 259 - directory.path().as_os_str().len() - database_file.len() - 2;
    let root = directory.path().join("d".repeat(nested_length));
    assert_eq!(root.join(database_file).as_os_str().len(), 259);

    let store = SelectedChannelStore::open(&root).unwrap();

    assert_eq!(store.schema_version().unwrap(), 10);
}

#[test]
fn first_open_creates_only_wechat_tables_and_system_category() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");

    let store = SelectedChannelStore::open(&root).unwrap();

    assert_eq!(store.schema_version().unwrap(), 10);
    assert!(root.join("wechat-v1.sqlite3").is_file());
    assert!(!root.join("selected-channel-v1.sqlite3").exists());
    assert!(root.join("content").is_dir());
    let categories = store.list_categories().unwrap();
    assert_eq!(categories.len(), 1);
    assert_eq!(categories[0].category_id, UNCATEGORIZED_ID);
    assert_eq!(categories[0].display_name, "未分类");
    drop(store);

    let connection = Connection::open(root.join("wechat-v1.sqlite3")).unwrap();
    let mut statement = connection
        .prepare(
            "SELECT name FROM sqlite_master
             WHERE type = 'table' AND name LIKE 'wechat_%'
             ORDER BY name",
        )
        .unwrap();
    let tables = statement
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(
        tables,
        [
            "wechat_accounts",
            "wechat_articles",
            "wechat_categories",
            "wechat_feed_sync_state",
            "wechat_hub_memberships",
            "wechat_legacy_owner",
            "wechat_poll_lease",
            "wechat_subscription_notification_cursor",
            "wechat_subscription_notifications",
            "wechat_subscription_operations",
            "wechat_subscription_owner_epoch",
            "wechat_subscription_poll_schedule",
            "wechat_subscription_quota"
        ]
    );
}

#[test]
fn schema_v5_clears_test_articles_and_downloads_but_preserves_user_catalog_state() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    drop(SelectedChannelStore::open(&root).unwrap());
    let path = root.join("wechat-v1.sqlite3");
    let connection = Connection::open(&path).unwrap();
    drop_v8_account_columns(&connection);
    drop_v7_tables(&connection);
    drop_v5_account_columns(&connection);
    drop_v10_subscription_tables(&connection);
    connection.pragma_update(None, "user_version", 4).unwrap();
    connection
        .execute(
            "INSERT INTO wechat_categories (
                product_account_id, category_id, display_name, origin, local_sort_order, hidden,
                created_at_ms, updated_at_ms
             ) VALUES (?1, 'user-category', '用户分类', 'user', 7, 0, 1, 1)",
            [PRODUCT_ACCOUNT_ID],
        )
        .unwrap();
    insert_account(&connection, "account-v5", "fakeid-v5", "user-category").unwrap();
    connection
        .execute(
            "UPDATE wechat_accounts
             SET subscribed = 1, server_present = 1, server_category_id = 42,
                 category_assignment = 'user', user_managed = 1
             WHERE account_id = 'account-v5'",
            [],
        )
        .unwrap();
    insert_article(
        &connection,
        "article-v5",
        "account-v5",
        "https://mp.weixin.qq.com/s/article-v5",
    )
    .unwrap();
    connection
        .execute(
            "UPDATE wechat_articles
             SET title = '测试文章', parse_status = 'ready', download_state = 'downloaded',
                 html_path = 'content/article-v5/article.html', content_hash = ?1
             WHERE article_id = 'article-v5'",
            ["a".repeat(64)],
        )
        .unwrap();
    drop(connection);
    let article_root = root.join("content/article-v5");
    fs::create_dir_all(&article_root).unwrap();
    fs::write(article_root.join("article.html"), "test snapshot").unwrap();

    let store = SelectedChannelStore::open(&root).unwrap();

    assert_eq!(store.schema_version().unwrap(), 10);
    assert!(matches!(
        store.get_article("article-v5"),
        Err(StoreError::NotFound)
    ));
    assert!(!article_root.exists());
    let accounts = store.list_accounts().unwrap();
    assert_eq!(accounts.len(), 1);
    assert!(accounts[0].subscribed);
    assert!(accounts[0].server_present);
    assert_eq!(accounts[0].server_category_id, Some(42));
    assert_eq!(accounts[0].category_assignment, CategoryAssignment::User);
    assert_eq!(accounts[0].category_id, "user-category");
    let user_category = store
        .list_categories()
        .unwrap()
        .into_iter()
        .find(|category| category.category_id == "user-category")
        .unwrap();
    assert_eq!(user_category.display_name, "用户分类");
    assert_eq!(user_category.local_sort_order, 7);
}

#[test]
fn schema_v5_database_failure_restores_staged_article_files() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    drop(SelectedChannelStore::open(&root).unwrap());
    let path = root.join("wechat-v1.sqlite3");
    let connection = Connection::open(&path).unwrap();
    drop_v10_subscription_tables(&connection);
    connection.pragma_update(None, "user_version", 4).unwrap();
    insert_account(
        &connection,
        "account-failure",
        "fakeid-failure",
        UNCATEGORIZED_ID,
    )
    .unwrap();
    insert_article(
        &connection,
        "article-failure",
        "account-failure",
        "https://mp.weixin.qq.com/s/article-failure",
    )
    .unwrap();
    drop(connection);
    let article_root = root.join("content/article-failure");
    fs::create_dir_all(&article_root).unwrap();
    fs::write(article_root.join("article.html"), "must be restored").unwrap();

    let error = SelectedChannelStore::open(&root).unwrap_err();

    assert!(matches!(error, StoreError::Database(_)));
    assert_eq!(
        fs::read_to_string(article_root.join("article.html")).unwrap(),
        "must be restored"
    );
    let connection = Connection::open(path).unwrap();
    let version: i64 = connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(version, 4);
}

#[test]
fn metadata_success_persists_article_fields_and_separate_account_source_identity() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    drop(SelectedChannelStore::open(&root).unwrap());
    let connection = Connection::open(root.join("wechat-v1.sqlite3")).unwrap();
    insert_account(
        &connection,
        "account-metadata",
        "fakeid-metadata",
        UNCATEGORIZED_ID,
    )
    .unwrap();
    insert_article(
        &connection,
        "article-metadata",
        "account-metadata",
        "https://mp.weixin.qq.com/s/article-metadata",
    )
    .unwrap();
    drop(connection);
    let mut store = SelectedChannelStore::open(&root).unwrap();

    let article = store
        .record_metadata_success("article-metadata", &complete_metadata())
        .unwrap();

    assert_eq!(article.title.as_deref(), Some("完整标题"));
    assert_eq!(article.summary.as_deref(), Some("完整摘要"));
    assert_eq!(article.author_name.as_deref(), Some("署名作者"));
    assert_eq!(article.published_at_ms, Some(1_783_861_260_000));
    assert_eq!(article.original_published_at_ms, Some(1_783_774_800_000));
    assert_eq!(article.is_original, Some(true));
    assert_eq!(article.source_idx, Some(1));
    assert!(article.metadata_parsed_at_ms.is_some());
    let account = store.list_accounts().unwrap().remove(0);
    assert_eq!(account.nickname, "公众号");
    assert_eq!(account.fakeid, "fakeid-metadata");
    assert_eq!(account.source_nickname.as_deref(), Some("原文公众号"));
    assert_eq!(account.source_username.as_deref(), Some("gh_metadata"));
    assert_eq!(account.source_alias.as_deref(), Some("metadata_alias"));

    let sparse = WechatArticleMetadata {
        title: "更新标题".into(),
        summary: None,
        author_name: None,
        cover_url: None,
        published_at_ms: None,
        original_published_at_ms: None,
        is_original: None,
        source_biz: None,
        source_mid: None,
        source_idx: None,
        source_sn: None,
        source_nickname: None,
        source_username: None,
        source_alias: None,
    };
    let updated = store
        .record_metadata_success("article-metadata", &sparse)
        .unwrap();
    assert_eq!(updated.title.as_deref(), Some("更新标题"));
    assert_eq!(updated.summary.as_deref(), Some("完整摘要"));
    assert_eq!(updated.published_at_ms, Some(1_783_861_260_000));
    assert_eq!(
        store.list_accounts().unwrap()[0].source_username.as_deref(),
        Some("gh_metadata")
    );
}

#[test]
fn article_sort_is_global_stable_and_applied_before_pagination() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    drop(SelectedChannelStore::open(&root).unwrap());
    let connection = Connection::open(root.join("wechat-v1.sqlite3")).unwrap();
    insert_account(&connection, "account-sort", "fakeid-sort", UNCATEGORIZED_ID).unwrap();
    for (article_id, published_at_ms, discovered_at_ms) in [
        ("a-newest", Some(300), 30),
        ("b-tie", Some(200), 20),
        ("c-tie", Some(200), 10),
        ("d-oldest", Some(100), 40),
        ("e-unknown", None, 50),
    ] {
        insert_article(
            &connection,
            article_id,
            "account-sort",
            &format!("https://mp.weixin.qq.com/s/{article_id}"),
        )
        .unwrap();
        connection
            .execute(
                "UPDATE wechat_articles
                 SET published_at_ms = ?1, discovered_at_ms = ?2
                 WHERE article_id = ?3",
                params![published_at_ms, discovered_at_ms, article_id],
            )
            .unwrap();
    }
    drop(connection);
    let store = SelectedChannelStore::open(&root).unwrap();

    assert_eq!(
        sorted_article_ids(&store, ArticleSort::PublishedNewest, 0, 10),
        ["a-newest", "b-tie", "c-tie", "d-oldest", "e-unknown"]
    );
    assert_eq!(
        sorted_article_ids(&store, ArticleSort::PublishedOldest, 0, 10),
        ["d-oldest", "c-tie", "b-tie", "a-newest", "e-unknown"]
    );
    assert_eq!(
        sorted_article_ids(&store, ArticleSort::DiscoveredNewest, 0, 10),
        ["e-unknown", "d-oldest", "a-newest", "b-tie", "c-tie"]
    );
    assert_eq!(
        sorted_article_ids(&store, ArticleSort::DiscoveredOldest, 0, 10),
        ["c-tie", "b-tie", "a-newest", "d-oldest", "e-unknown"]
    );
    assert_eq!(
        sorted_article_ids(&store, ArticleSort::PublishedNewest, 0, 2),
        ["a-newest", "b-tie"]
    );
    assert_eq!(
        sorted_article_ids(&store, ArticleSort::PublishedNewest, 2, 2),
        ["c-tie", "d-oldest"]
    );
}

#[test]
fn schema_v3_chain_removes_legacy_articles_and_preserves_catalog_data() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    drop(SelectedChannelStore::open(&root).unwrap());
    let path = root.join("wechat-v1.sqlite3");
    let connection = Connection::open(&path).unwrap();
    drop_v8_account_columns(&connection);
    drop_v7_tables(&connection);
    drop_v5_account_columns(&connection);
    if column_exists(&connection, "wechat_accounts", "user_managed") {
        connection
            .execute("ALTER TABLE wechat_accounts DROP COLUMN user_managed", [])
            .unwrap();
    }
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .unwrap();
    insert_account(&connection, "account-1", "fakeid-1", UNCATEGORIZED_ID).unwrap();
    connection
        .execute(
            "UPDATE wechat_accounts SET subscribed = 1 WHERE account_id = 'account-1'",
            [],
        )
        .unwrap();
    insert_article(
        &connection,
        "article-1",
        "account-1",
        "https://mp.weixin.qq.com/s/article-1",
    )
    .unwrap();
    connection
        .execute(
            "ALTER TABLE wechat_articles ADD COLUMN markdown_path TEXT",
            [],
        )
        .unwrap();
    connection
        .execute(
            "UPDATE wechat_articles
             SET title = '保留标题', parse_status = 'ready', download_state = 'downloaded',
                 html_path = 'content/article-1/article.html',
                 markdown_path = 'content/article-1/article.md',
                 content_hash = ?1
             WHERE article_id = 'article-1'",
            ["a".repeat(64)],
        )
        .unwrap();
    drop_v10_subscription_tables(&connection);
    connection.pragma_update(None, "user_version", 2).unwrap();
    drop(connection);
    let article_root = root.join("content/article-1");
    fs::create_dir_all(article_root.join("assets")).unwrap();
    fs::write(article_root.join("article.html"), "legacy").unwrap();
    fs::write(article_root.join("article.md"), "legacy").unwrap();
    fs::write(article_root.join("assets/0001.png"), b"legacy").unwrap();

    let store = SelectedChannelStore::open(&root).unwrap();

    assert_eq!(store.schema_version().unwrap(), 10);
    assert!(matches!(
        store.get_article("article-1"),
        Err(StoreError::NotFound)
    ));
    assert!(!article_root.exists());
    assert!(store.list_accounts().unwrap()[0].subscribed);
    assert_eq!(
        store.list_categories().unwrap()[0].category_id,
        UNCATEGORIZED_ID
    );
    let connection = Connection::open(path).unwrap();
    let columns = connection
        .prepare("PRAGMA table_info(wechat_articles)")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert!(!columns.iter().any(|column| column == "markdown_path"));
}

#[test]
fn schema_v4_marks_only_existing_user_managed_accounts() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    drop(SelectedChannelStore::open(&root).unwrap());
    let path = root.join("wechat-v1.sqlite3");
    let connection = Connection::open(&path).unwrap();
    drop_v8_account_columns(&connection);
    drop_v7_tables(&connection);
    drop_v5_account_columns(&connection);
    if column_exists(&connection, "wechat_accounts", "user_managed") {
        connection
            .execute("ALTER TABLE wechat_accounts DROP COLUMN user_managed", [])
            .unwrap();
    }
    insert_account(&connection, "selected", "fakeid-selected", UNCATEGORIZED_ID).unwrap();
    insert_account(
        &connection,
        "untouched",
        "fakeid-untouched",
        UNCATEGORIZED_ID,
    )
    .unwrap();
    connection
        .execute(
            "UPDATE wechat_accounts
             SET subscribed = CASE WHEN account_id = 'selected' THEN 1 ELSE subscribed END,
                 category_assignment = CASE
                     WHEN account_id = 'untouched' THEN 'server'
                     ELSE category_assignment
                 END",
            [],
        )
        .unwrap();
    drop_v10_subscription_tables(&connection);
    connection.pragma_update(None, "user_version", 3).unwrap();
    drop(connection);

    let store = SelectedChannelStore::open(&root).unwrap();
    assert_eq!(store.schema_version().unwrap(), 10);
    drop(store);
    let connection = Connection::open(path).unwrap();
    assert_eq!(user_managed(&connection, "selected"), 1);
    assert_eq!(user_managed(&connection, "untouched"), 0);
}

#[test]
fn schema_enforces_account_article_uniqueness_and_foreign_keys() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    drop(SelectedChannelStore::open(&root).unwrap());
    let connection = Connection::open(root.join("wechat-v1.sqlite3")).unwrap();
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .unwrap();

    insert_account(&connection, "account-1", "fakeid-1", UNCATEGORIZED_ID).unwrap();
    assert!(insert_account(&connection, "account-2", "fakeid-1", UNCATEGORIZED_ID).is_err());
    assert!(insert_account(&connection, "account-3", "fakeid-3", "missing-category").is_err());

    insert_article(
        &connection,
        "article-1",
        "account-1",
        "https://mp.weixin.qq.com/s/article-1",
    )
    .unwrap();
    assert!(
        insert_article(
            &connection,
            "article-2",
            "account-1",
            "https://mp.weixin.qq.com/s/article-1",
        )
        .is_err()
    );
    assert!(
        insert_article(
            &connection,
            "article-3",
            "missing-account",
            "https://mp.weixin.qq.com/s/article-3",
        )
        .is_err()
    );
}

#[test]
fn newer_schema_is_rejected_without_mutating_the_database() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    fs::create_dir_all(&root).unwrap();
    let path = root.join("wechat-v1.sqlite3");
    let connection = Connection::open(&path).unwrap();
    connection.pragma_update(None, "user_version", 99).unwrap();
    drop(connection);

    let error = SelectedChannelStore::open(&root).unwrap_err();

    assert!(matches!(error, StoreError::SchemaTooNew(99)));
    let connection = Connection::open(path).unwrap();
    let version: i64 = connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(version, 99);
}

fn insert_account(
    connection: &Connection,
    account_id: &str,
    fakeid: &str,
    category_id: &str,
) -> rusqlite::Result<usize> {
    if column_exists(connection, "wechat_accounts", "product_account_id") {
        return connection.execute(
            "INSERT INTO wechat_accounts (
                product_account_id, account_id, fakeid, nickname, alias, avatar_url, discovery_url,
                server_category_id, local_category_id, category_assignment,
                subscribed, server_present, created_at_ms, updated_at_ms
             ) VALUES (?1, ?2, ?3, '公众号', '', '', NULL, NULL, ?4, 'user', 0, 0, 1, 1)",
            params![PRODUCT_ACCOUNT_ID, account_id, fakeid, category_id],
        );
    }
    connection.execute(
        "INSERT INTO wechat_accounts (
            account_id, fakeid, nickname, alias, avatar_url, discovery_url,
            server_category_id, local_category_id, category_assignment,
            subscribed, server_present, created_at_ms, updated_at_ms
         ) VALUES (?1, ?2, '公众号', '', '', NULL, NULL, ?3, 'user', 0, 0, 1, 1)",
        params![account_id, fakeid, category_id],
    )
}

fn insert_article(
    connection: &Connection,
    article_id: &str,
    account_id: &str,
    original_url: &str,
) -> rusqlite::Result<usize> {
    if column_exists(connection, "wechat_articles", "product_account_id") {
        return connection.execute(
            "INSERT INTO wechat_articles (
                product_account_id, article_id, account_id, original_url, discovered_at_ms,
                parse_status, download_state, created_at_ms, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, 1, 'pending', 'not_downloaded', 1, 1)",
            params![PRODUCT_ACCOUNT_ID, article_id, account_id, original_url],
        );
    }
    connection.execute(
        "INSERT INTO wechat_articles (
            article_id, account_id, original_url, discovered_at_ms,
            parse_status, download_state, created_at_ms, updated_at_ms
         ) VALUES (?1, ?2, ?3, 1, 'pending', 'not_downloaded', 1, 1)",
        params![article_id, account_id, original_url],
    )
}

fn user_managed(connection: &Connection, account_id: &str) -> i64 {
    connection
        .query_row(
            "SELECT user_managed FROM wechat_accounts WHERE account_id = ?1",
            [account_id],
            |row| row.get(0),
        )
        .unwrap()
}

fn column_exists(connection: &Connection, table: &str, column: &str) -> bool {
    connection
        .prepare(&format!("PRAGMA table_info({table})"))
        .unwrap()
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
        .iter()
        .any(|name| name == column)
}

fn complete_metadata() -> WechatArticleMetadata {
    WechatArticleMetadata {
        title: "完整标题".into(),
        summary: Some("完整摘要".into()),
        author_name: Some("署名作者".into()),
        cover_url: Some("https://mmbiz.qpic.cn/mmbiz_jpg/cover/0?wx_fmt=jpeg".into()),
        published_at_ms: Some(1_783_861_260_000),
        original_published_at_ms: Some(1_783_774_800_000),
        is_original: Some(true),
        source_biz: Some("MzA_METADATA".into()),
        source_mid: Some("1234567890".into()),
        source_idx: Some(1),
        source_sn: Some("abcdef".into()),
        source_nickname: Some("原文公众号".into()),
        source_username: Some("gh_metadata".into()),
        source_alias: Some("metadata_alias".into()),
    }
}

fn sorted_article_ids(
    store: &SelectedChannelStore,
    sort: ArticleSort,
    offset: usize,
    limit: usize,
) -> Vec<String> {
    store
        .list_articles(&ArticleQuery {
            category_id: None,
            account_id: None,
            download_state: None,
            sort,
            offset,
            limit,
        })
        .unwrap()
        .data
        .into_iter()
        .map(|article| article.article_id)
        .collect()
}

fn stage_legacy_store(directory: &std::path::Path, parent: &std::path::Path) {
    let staging = directory.join("legacy-staging");
    drop(SelectedChannelStore::open(&staging).unwrap());
    let staged = staging.join("wechat-v1.sqlite3");
    let connection = Connection::open(&staged).unwrap();
    drop_v8_account_columns(&connection);
    drop_v7_tables(&connection);
    drop_v5_account_columns(&connection);
    drop_v10_subscription_tables(&connection);
    connection.pragma_update(None, "user_version", 4).unwrap();
    insert_account(
        &connection,
        "legacy-account",
        "legacy-fakeid",
        UNCATEGORIZED_ID,
    )
    .unwrap();
    connection
        .execute(
            "UPDATE wechat_accounts SET subscribed = 1 WHERE account_id = 'legacy-account'",
            [],
        )
        .unwrap();
    drop(connection);
    fs::create_dir_all(parent).unwrap();
    fs::rename(&staged, parent.join("selected-channel-v1.sqlite3")).unwrap();
    fs::create_dir_all(parent.join("content/legacy-article")).unwrap();
    fs::write(
        parent.join("content/legacy-article/article.html"),
        "snapshot",
    )
    .unwrap();
    fs::create_dir_all(parent.join("cache/avatars")).unwrap();
    fs::write(parent.join("cache/avatars/avatar.png"), "png").unwrap();
}

#[test]
fn upgrade_adopts_the_legacy_root_layout_with_subscriptions_and_files() {
    let directory = tempdir().unwrap();
    let parent = directory.path().join("selected-channel");
    let root = parent.join("wechat");
    stage_legacy_store(directory.path(), &parent);

    let store = SelectedChannelStore::open(&root).unwrap();

    assert_eq!(store.schema_version().unwrap(), 10);
    let accounts = store.list_accounts().unwrap();
    assert_eq!(accounts.len(), 1);
    assert_eq!(accounts[0].account_id, "legacy-account");
    assert!(accounts[0].subscribed);
    assert!(!parent.join("selected-channel-v1.sqlite3").exists());
    assert!(root.join("content/legacy-article/article.html").is_file());
    assert!(root.join("cache/avatars/avatar.png").is_file());
}

#[test]
fn upgrade_supersedes_a_fresh_tab_store_that_never_synchronized_articles() {
    let directory = tempdir().unwrap();
    let parent = directory.path().join("selected-channel");
    let root = parent.join("wechat");
    // A pre-adoption run already created an empty per-tab store.
    drop(SelectedChannelStore::open(&root).unwrap());
    stage_legacy_store(directory.path(), &parent);

    let store = SelectedChannelStore::open(&root).unwrap();

    let accounts = store.list_accounts().unwrap();
    assert_eq!(accounts.len(), 1);
    assert_eq!(accounts[0].account_id, "legacy-account");
    assert!(root.join("wechat-v1.superseded.sqlite3").is_file());
    assert!(!parent.join("selected-channel-v1.sqlite3").exists());
}

#[test]
fn adoption_leaves_a_tab_store_with_articles_untouched() {
    let directory = tempdir().unwrap();
    let parent = directory.path().join("selected-channel");
    let root = parent.join("wechat");
    // An established store with synchronized articles must never be replaced.
    {
        let store = SelectedChannelStore::open(&root).unwrap();
        let connection = Connection::open(root.join("wechat-v1.sqlite3")).unwrap();
        insert_account(
            &connection,
            "current-account",
            "current-fakeid",
            UNCATEGORIZED_ID,
        )
        .unwrap();
        insert_article(
            &connection,
            "current-article",
            "current-account",
            "https://mp.weixin.qq.com/s/current-article",
        )
        .unwrap();
        drop(connection);
        drop(store);
    }
    stage_legacy_store(directory.path(), &parent);

    let store = SelectedChannelStore::open(&root).unwrap();

    let accounts = store.list_accounts().unwrap();
    assert_eq!(accounts.len(), 1);
    assert_eq!(accounts[0].account_id, "current-account");
    assert!(parent.join("selected-channel-v1.sqlite3").is_file());
}

fn drop_v5_account_columns(connection: &Connection) {
    for column in ["source_nickname", "source_username", "source_alias"] {
        if column_exists(connection, "wechat_accounts", column) {
            connection
                .execute(
                    &format!("ALTER TABLE wechat_accounts DROP COLUMN {column}"),
                    [],
                )
                .unwrap();
        }
    }
}

fn drop_v8_account_columns(connection: &Connection) {
    connection
        .execute("DROP TABLE IF EXISTS wechat_legacy_owner", [])
        .unwrap();
    if column_exists(connection, "wechat_accounts", "last_failure_json") {
        connection
            .execute(
                "ALTER TABLE wechat_accounts DROP COLUMN last_failure_json",
                [],
            )
            .unwrap();
    }
}

fn drop_v7_tables(connection: &Connection) {
    connection
        .execute_batch("DROP TABLE wechat_feed_sync_state; DROP TABLE wechat_poll_lease;")
        .unwrap();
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

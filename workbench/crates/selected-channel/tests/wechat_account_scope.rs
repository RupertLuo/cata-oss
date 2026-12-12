use catalyst_selected_channel::wechat::{
    ArticleQuery, Continuity, FeedCommit, FeedHttpState, FeedItem, SelectedChannelStore,
    ServerAccount, StoreError,
};
use rusqlite::Connection;
use tempfile::tempdir;

const A: &str = "product-account-a";
const B: &str = "product-account-b";

fn source() -> ServerAccount {
    ServerAccount {
        fakeid: "shared-source".into(),
        nickname: "共享公众号".into(),
        alias: "shared".into(),
        avatar_url: String::new(),
        server_category_id: Some(7),
        server_category_name: Some("服务端分类".into()),
        discovery_url: "https://example.com/api/rss/shared-source".into(),
    }
}

fn seed_article(
    store: &mut SelectedChannelStore,
    product_account_id: &str,
    account_id: &str,
    suffix: &str,
) -> String {
    store
        .save_feed_success(
            product_account_id,
            &FeedCommit {
                account_id: account_id.into(),
                items: vec![FeedItem {
                    guid: format!("guid-{suffix}"),
                    original_url: reqwest::Url::parse(&format!(
                        "https://mp.weixin.qq.com/s/article-{suffix}"
                    ))
                    .unwrap(),
                    title: format!("文章 {suffix}"),
                    summary: None,
                    author_name: None,
                    cover_url: None,
                    published_at_ms: Some(1_700_000_000_000),
                }],
                http: FeedHttpState {
                    etag: Some(format!("etag-{suffix}")),
                    last_modified: None,
                    cache_until_ms: None,
                },
                head_guid: Some(format!("guid-{suffix}")),
                archive_cursor: Some(format!("cursor-{suffix}")),
                continuity: Continuity::Complete,
                next_due_at_ms: 1_800_000_000_000,
            },
        )
        .unwrap();
    store
        .list_articles(product_account_id, &ArticleQuery::default())
        .unwrap()
        .data[0]
        .article_id
        .clone()
}

#[test]
fn product_accounts_keep_same_source_preferences_articles_and_jobs_independent() {
    let directory = tempdir().unwrap();
    let mut store = SelectedChannelStore::open(directory.path()).unwrap();

    store.merge_server_catalog(A, &[source()]).unwrap();
    store.merge_server_catalog(B, &[source()]).unwrap();
    let a_source = store.read_catalog(A).unwrap().accounts[0]
        .account_id
        .clone();
    let b_source = store.read_catalog(B).unwrap().accounts[0]
        .account_id
        .clone();
    assert_ne!(a_source, b_source);

    store.set_subscription(A, &a_source, true, false).unwrap();
    store.set_subscription(B, &b_source, true, false).unwrap();
    let a_category = store.create_category(A, "A 的分类").unwrap();
    store
        .assign_category(A, &a_source, Some(&a_category), false)
        .unwrap();
    assert!(matches!(
        store.set_subscription(B, &a_source, false, false),
        Err(StoreError::NotFound)
    ));
    assert!(matches!(
        store.assign_category(B, &b_source, Some(&a_category), false),
        Err(StoreError::NotFound)
    ));
    assert_ne!(
        store.read_catalog(A).unwrap().accounts[0].category_id,
        store.read_catalog(B).unwrap().accounts[0].category_id
    );

    let a_article = seed_article(&mut store, A, &a_source, "a");
    let b_article = seed_article(&mut store, B, &b_source, "b");
    assert!(matches!(
        store.get_article(B, &a_article),
        Err(StoreError::NotFound)
    ));
    assert!(matches!(
        store.get_article(A, &b_article),
        Err(StoreError::NotFound)
    ));
    assert_eq!(
        store
            .feed_sync_state(A, &a_source)
            .unwrap()
            .archive_cursor
            .as_deref(),
        Some("cursor-a")
    );
    assert_eq!(
        store
            .feed_sync_state(B, &b_source)
            .unwrap()
            .archive_cursor
            .as_deref(),
        Some("cursor-b")
    );

    assert!(store.try_acquire_poll_lease(A, "worker-a", 10, 20).unwrap());
    assert!(store.try_acquire_poll_lease(B, "worker-b", 10, 20).unwrap());
    store.set_subscription(B, &b_source, false, true).unwrap();
    assert_eq!(
        store
            .list_articles(B, &ArticleQuery::default())
            .unwrap()
            .data
            .len(),
        0
    );
    assert_eq!(
        store
            .list_articles(A, &ArticleQuery::default())
            .unwrap()
            .data
            .len(),
        1
    );
    assert!(store.read_catalog(A).unwrap().accounts[0].subscribed);
}

#[test]
fn legacy_rows_remain_unowned_until_claim_and_coexist_with_b_data() {
    let directory = tempdir().unwrap();
    let database = directory.path().join("wechat-v1.sqlite3");
    {
        let mut store = SelectedChannelStore::open(directory.path()).unwrap();
        store.merge_server_catalog(A, &[source()]).unwrap();
        let source_id = store.read_catalog(A).unwrap().accounts[0]
            .account_id
            .clone();
        store.set_subscription(A, &source_id, true, false).unwrap();
        seed_article(&mut store, A, &source_id, "legacy");
    }
    {
        let connection = Connection::open(&database).unwrap();
        connection
            .execute("DROP TABLE wechat_legacy_owner", [])
            .unwrap();
        drop_v10_subscription_tables(&connection);
        connection.pragma_update(None, "user_version", 8).unwrap();
    }

    let mut store = SelectedChannelStore::open(directory.path()).unwrap();
    assert!(store.read_catalog(A).unwrap().accounts.is_empty());
    store.merge_server_catalog(B, &[source()]).unwrap();
    let b_source = store.read_catalog(B).unwrap().accounts[0]
        .account_id
        .clone();
    store.set_subscription(B, &b_source, true, false).unwrap();
    assert!(store.claim_legacy_data(A).unwrap() > 0);
    assert_eq!(store.read_catalog(A).unwrap().accounts.len(), 1);
    assert_eq!(
        store
            .list_articles(A, &ArticleQuery::default())
            .unwrap()
            .data
            .len(),
        1
    );
    assert_eq!(store.read_catalog(B).unwrap().accounts.len(), 1);
    assert_eq!(store.claim_legacy_data(B).unwrap(), 0);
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

#[test]
fn schema_too_new_fails_closed_and_database_uses_wal() {
    let directory = tempdir().unwrap();
    let database = directory.path().join("wechat-v1.sqlite3");
    drop(SelectedChannelStore::open(directory.path()).unwrap());
    let connection = Connection::open(&database).unwrap();
    let journal: String = connection
        .pragma_query_value(None, "journal_mode", |row| row.get(0))
        .unwrap();
    assert_eq!(journal.to_ascii_lowercase(), "wal");
    // Exceed the +2 read-only compatibility window to require a hard rejection.
    connection.pragma_update(None, "user_version", 99).unwrap();
    drop(connection);
    assert!(matches!(
        SelectedChannelStore::open(directory.path()),
        Err(StoreError::SchemaTooNew(99))
    ));
}

#[test]
fn subscribed_article_lookup_skips_other_product_accounts_and_unsubscribed_sources() {
    let directory = tempdir().unwrap();
    let mut store = SelectedChannelStore::open(directory.path()).unwrap();
    store.merge_server_catalog(A, &[source()]).unwrap();
    let account = store.read_catalog(A).unwrap().accounts[0]
        .account_id
        .clone();
    store.set_subscription(A, &account, true, false).unwrap();
    let article = seed_article(&mut store, A, &account, "a");
    let url = "https://mp.weixin.qq.com/s/article-a";

    assert_eq!(
        store
            .find_subscribed_article_ids(A, |candidate| candidate == url)
            .unwrap(),
        vec![(article, url.to_owned())]
    );
    assert!(
        store
            .find_subscribed_article_ids(B, |_| true)
            .unwrap()
            .is_empty()
    );

    store.set_subscription(A, &account, false, false).unwrap();
    assert!(
        store
            .find_subscribed_article_ids(A, |_| true)
            .unwrap()
            .is_empty()
    );
}

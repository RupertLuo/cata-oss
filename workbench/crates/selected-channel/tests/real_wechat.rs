use std::fs;

mod support;

use catalyst_selected_channel::wechat::{DownloadState, ParseStatus, WechatServerClient};
use rusqlite::{Connection, params};
use support::account_scoped::WechatService;
use tempfile::tempdir;

const ARCHIVED_SOURCE_FAKEID: &str = "MzA5NDQ2NzQyMg==";

#[test]
#[ignore = "requires an isolated copy of a real pre-V7 Selected Channel profile"]
fn v7_migrates_an_isolated_real_profile_fixture() {
    let root = std::env::var("CATALYST_SELECTED_CHANNEL_MIGRATION_FIXTURE")
        .expect("CATALYST_SELECTED_CHANNEL_MIGRATION_FIXTURE must contain an isolated directory");
    let service = WechatService::open(
        &root,
        WechatServerClient::new("http://127.0.0.1:1").unwrap(),
    )
    .unwrap();
    service.read_catalog().unwrap();
    drop(service);

    let root = std::path::Path::new(&root);
    let connection = Connection::open(root.join("wechat-v1.sqlite3")).unwrap();
    assert_eq!(
        connection
            .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        7
    );
    assert_eq!(
        connection
            .pragma_query_value(None, "quick_check", |row| row.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    assert!(root.join("wechat-v1.pre-v7.sqlite3").is_file());
}

#[tokio::test]
#[ignore = "requires live access to the Catalyst WeChat V2 server"]
async fn native_v2_catalog_and_feed_sync_through_the_public_prefix() {
    let server_url = std::env::var("CATALYST_SELECTED_CHANNEL_SERVER_URL")
        .expect("CATALYST_SELECTED_CHANNEL_SERVER_URL must contain the V2 server URL");
    let directory = tempdir().unwrap();
    let service = WechatService::open(
        directory.path().join("selected-channel"),
        WechatServerClient::new(&server_url).unwrap(),
    )
    .unwrap();

    let catalog = service.refresh_catalog().await.unwrap();
    let account = catalog
        .accounts
        .iter()
        .find(|account| account.fakeid == ARCHIVED_SOURCE_FAKEID)
        .expect("the archived V2 fixture source must remain in the public catalog");
    service
        .set_subscription(account.account_id.clone(), true, false)
        .unwrap();

    let refreshed = service.refresh_articles().await.unwrap();
    assert_eq!(refreshed.account_total, 1);
    assert_eq!(refreshed.account_succeeded, 1, "{refreshed:?}");
    assert_eq!(refreshed.account_failed, 0);
    assert!(refreshed.article_discovered > 0);
}

#[tokio::test]
#[ignore = "requires live access to a public WeChat article"]
async fn native_transport_reads_metadata_and_explicitly_downloads_a_real_article() {
    let original_url = std::env::var("CATALYST_WECHAT_ARTICLE_URL")
        .expect("CATALYST_WECHAT_ARTICLE_URL must contain a public WeChat article URL");
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    let service = WechatService::open(
        &root,
        WechatServerClient::new("http://127.0.0.1:1").unwrap(),
    )
    .unwrap();
    insert_article(&root, &original_url);

    let metadata = service.retry_metadata("real-article".into()).await.unwrap();
    assert_eq!(metadata.parse_status, ParseStatus::Ready);
    assert!(metadata.title.is_some_and(|title| !title.trim().is_empty()));
    assert!(!root.join("content/real-article").exists());

    let downloaded = service
        .download_article("real-article".into())
        .await
        .unwrap();
    assert_eq!(downloaded.download_state, DownloadState::Downloaded);
    let article_root = root.join("content/real-article");
    assert!(article_root.join("article.html").is_file());
    assert!(!article_root.join("article.md").exists());
    assert!(!article_root.join("assets").exists());
    assert!(
        fs::read_dir(article_root.join("assets"))
            .unwrap()
            .next()
            .is_some()
    );
}

fn insert_article(root: &std::path::Path, original_url: &str) {
    let connection = Connection::open(root.join("wechat-v1.sqlite3")).unwrap();
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .unwrap();
    connection
        .execute(
            "INSERT INTO wechat_accounts (
                account_id, fakeid, nickname, alias, avatar_url, local_category_id,
                category_assignment, subscribed, server_present, created_at_ms, updated_at_ms
             ) VALUES ('real-account', 'real-fakeid', '真实公众号', '', '',
                       'wechat-uncategorized', 'user', 1, 0, 1, 1)",
            [],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO wechat_articles (
                article_id, account_id, original_url, discovered_at_ms,
                parse_status, download_state, created_at_ms, updated_at_ms
             ) VALUES ('real-article', 'real-account', ?1, 1, 'pending',
                       'not_downloaded', 1, 1)",
            params![original_url],
        )
        .unwrap();
}

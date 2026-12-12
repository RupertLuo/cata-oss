mod support;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use catalyst_selected_channel::wechat::{
    ArticleQuery, Continuity, DownloadState, FeedCommit, FeedError, FeedHttpState, FeedItem,
    FeedSyncOutcome, FeedSyncState, ServerAccount, WechatArticleMetadata, WechatFeedSource,
    device_poll_jitter_ms, feed_failure_backoff_ms, parse_native_feed, synchronize_feed,
};
use support::account_scoped::SelectedChannelStore;
use tempfile::tempdir;

const NOW_MS: i64 = 1_800_000_000_000;

#[test]
fn automatic_schedule_has_device_scatter_and_fixed_capped_backoff() {
    let first = device_poll_jitter_ms("device-a", "account-a");
    assert_eq!(first, device_poll_jitter_ms("device-a", "account-a"));
    assert!((0..=120_000).contains(&first));
    assert!((0..=120_000).contains(&device_poll_jitter_ms("device-b", "account-a")));
    assert_eq!(
        (0..7).map(feed_failure_backoff_ms).collect::<Vec<_>>(),
        [
            300_000, 900_000, 1_800_000, 3_600_000, 7_200_000, 14_400_000, 21_600_000
        ]
    );
    assert_eq!(feed_failure_backoff_ms(99), 6 * 60 * 60 * 1_000);
}

#[test]
fn native_parser_reads_all_supported_fields_and_archive_link() {
    let document = reqwest::Url::parse("http://127.0.0.1:3000/api/rss/account?limit=50").unwrap();
    let parsed = parse_native_feed(
        feed(
            &[item(
                "guid-1",
                "https://mp.weixin.qq.com/s/article-1",
                "标题",
                Some("摘要"),
            )],
            Some("/api/rss/account/archive?before_id=51"),
        )
        .as_bytes(),
        &document,
    )
    .unwrap();

    assert_eq!(parsed.items.len(), 1);
    let article = &parsed.items[0];
    assert_eq!(article.guid, "guid-1");
    assert_eq!(article.title, "标题");
    assert_eq!(article.summary.as_deref(), Some("摘要"));
    assert_eq!(article.author_name.as_deref(), Some("RSS 作者"));
    assert_eq!(
        article.cover_url.as_deref(),
        Some("https://mmbiz.qpic.cn/mmbiz_jpg/cover/0")
    );
    assert_eq!(article.published_at_ms, Some(1_784_185_800_000));
    assert_eq!(
        parsed.older_archive_url.unwrap().as_str(),
        "http://127.0.0.1:3000/api/rss/account/archive?before_id=51"
    );
}

#[test]
fn native_parser_normalizes_http_wechat_links_from_static_feeds() {
    let document =
        reqwest::Url::parse("https://easybacktest.cn/wechat-rss/feeds/wx-e872b2abf8e9b58a.xml")
            .unwrap();
    let parsed = parse_native_feed(
        feed(
            &[item(
                "guid-http",
                "http://mp.weixin.qq.com/s/article-http",
                "标题",
                None,
            )],
            None,
        )
        .as_bytes(),
        &document,
    )
    .unwrap();

    assert_eq!(parsed.items.len(), 1);
    assert_eq!(
        parsed.items[0].original_url.as_str(),
        "https://mp.weixin.qq.com/s/article-http"
    );
}

#[test]
fn prev_archive_wins_and_legacy_next_archive_remains_compatible() {
    let document = reqwest::Url::parse("http://127.0.0.1:3000/api/rss/account?limit=50").unwrap();
    let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel><title>公众号</title><link>https://example.com</link><description>RSS</description>
<atom:link rel="next-archive" href="/api/rss/account/archive?before_id=200" />
<atom:link rel="prev-archive" href="/api/rss/account/archive?before_id=100" />
</channel></rss>"#;

    let parsed = parse_native_feed(xml.as_bytes(), &document).unwrap();
    assert!(
        parsed
            .older_archive_url
            .unwrap()
            .query()
            .unwrap()
            .contains("before_id=100")
    );
}

#[derive(Clone, Default)]
struct ArchiveState {
    requests: Arc<Mutex<Vec<String>>>,
}

async fn archive_feed(
    State(state): State<ArchiveState>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let cursor = query.get("before_id").cloned().unwrap_or_default();
    state
        .requests
        .lock()
        .unwrap()
        .push(format!("archive:{cursor}"));
    let body = match cursor.as_str() {
        "51" => feed(
            &[item(
                "new-guid-1",
                "https://mp.weixin.qq.com/s/new-1",
                "新文章 1",
                None,
            )],
            Some("/api/rss/account/archive?before_id=1"),
        ),
        "1" => feed(
            &[item(
                "old-guid",
                "https://mp.weixin.qq.com/s/old",
                "旧文章",
                None,
            )],
            None,
        ),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    (
        StatusCode::OK,
        [("content-type", "application/rss+xml")],
        body,
    )
        .into_response()
}

async fn current_feed(
    State(state): State<ArchiveState>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    state.requests.lock().unwrap().push(format!(
        "current:{}",
        query.get("limit").cloned().unwrap_or_default()
    ));
    let body = feed(
        &[
            item(
                "new-guid-3",
                "https://mp.weixin.qq.com/s/new-3",
                "新文章 3",
                None,
            ),
            item(
                "new-guid-2",
                "https://mp.weixin.qq.com/s/new-2",
                "新文章 2",
                None,
            ),
        ],
        Some("/api/rss/account/archive?before_id=51"),
    );
    (
        StatusCode::OK,
        [
            ("content-type", "application/rss+xml"),
            ("etag", "\"feed-v2\""),
            ("last-modified", "Thu, 16 Jul 2026 07:10:00 GMT"),
            ("cache-control", "public, max-age=600"),
        ],
        body,
    )
        .into_response()
}

#[tokio::test]
async fn upgrade_uses_local_head_and_follows_multiple_archive_pages_before_advancing() {
    let state = ArchiveState::default();
    let captured = state.requests.clone();
    let server = support::spawn(|_| async move {
        Router::new()
            .route("/api/rss/account", get(current_feed))
            .route("/api/rss/account/archive", get(archive_feed))
            .with_state(state)
    })
    .await;
    let source = WechatFeedSource {
        account_id: "account".into(),
        discovery_url: format!("{}/api/rss/account", server.base_url),
    };

    let result = synchronize_feed(
        &support::client(),
        &source,
        &empty_state("account"),
        Some("old-guid"),
        NOW_MS,
        0,
    )
    .await
    .unwrap();

    let FeedSyncOutcome::Updated(commit) = result else {
        panic!("expected an updated feed")
    };
    assert_eq!(
        commit
            .items
            .iter()
            .map(|item| item.guid.as_str())
            .collect::<Vec<_>>(),
        ["new-guid-3", "new-guid-2", "new-guid-1"]
    );
    assert_eq!(commit.head_guid.as_deref(), Some("new-guid-3"));
    assert_eq!(commit.continuity, Continuity::Complete);
    assert_eq!(commit.http.etag.as_deref(), Some("\"feed-v2\""));
    assert_eq!(
        commit.http.last_modified.as_deref(),
        Some("Thu, 16 Jul 2026 07:10:00 GMT")
    );
    assert_eq!(commit.http.cache_until_ms, Some(NOW_MS + 600_000));
    assert_eq!(
        *captured.lock().unwrap(),
        ["current:50", "archive:51", "archive:1"]
    );
}

#[tokio::test]
async fn fresh_cache_and_not_modified_responses_do_not_produce_article_commits() {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let captured = requests.clone();
    let server = support::spawn(|_| async move {
        Router::new().route(
            "/api/rss/account",
            get(move |headers: HeaderMap| {
                let requests = requests.clone();
                async move {
                    requests.lock().unwrap().push((
                        headers
                            .get("if-none-match")
                            .and_then(|value| value.to_str().ok())
                            .unwrap_or_default()
                            .to_owned(),
                        headers
                            .get("if-modified-since")
                            .and_then(|value| value.to_str().ok())
                            .unwrap_or_default()
                            .to_owned(),
                    ));
                    (StatusCode::NOT_MODIFIED, [("cache-control", "max-age=120")])
                }
            }),
        )
    })
    .await;
    let source = WechatFeedSource {
        account_id: "account".into(),
        discovery_url: format!("{}/api/rss/account", server.base_url),
    };
    let mut state = empty_state("account");
    state.etag = Some("\"known\"".into());
    state.last_modified = Some("Thu, 16 Jul 2026 07:10:00 GMT".into());
    state.cache_until_ms = Some(NOW_MS + 1);

    let result = synchronize_feed(&support::client(), &source, &state, None, NOW_MS, 0)
        .await
        .unwrap();
    assert!(matches!(result, FeedSyncOutcome::NotModified(_)));
    assert!(captured.lock().unwrap().is_empty());

    state.cache_until_ms = Some(NOW_MS);
    let result = synchronize_feed(&support::client(), &source, &state, None, NOW_MS, 0)
        .await
        .unwrap();
    let FeedSyncOutcome::NotModified(http) = result else {
        panic!("expected 304")
    };
    assert_eq!(http.etag.as_deref(), Some("\"known\""));
    assert_eq!(http.cache_until_ms, Some(NOW_MS + 120_000));
    assert_eq!(
        *captured.lock().unwrap(),
        [(
            "\"known\"".to_owned(),
            "Thu, 16 Jul 2026 07:10:00 GMT".to_owned()
        )]
    );
}

#[tokio::test]
async fn archive_failure_preserves_the_previous_checkpoint() {
    let server = support::spawn(|_| async move {
        Router::new()
            .route(
                "/api/rss/account",
                get(|| async {
                    feed(
                        &[item(
                            "new-guid",
                            "https://mp.weixin.qq.com/s/new",
                            "新文章",
                            None,
                        )],
                        Some("/api/rss/account/archive?before_id=51"),
                    )
                }),
            )
            .route(
                "/api/rss/account/archive",
                get(|| async { StatusCode::BAD_GATEWAY }),
            )
    })
    .await;
    let source = WechatFeedSource {
        account_id: "account".into(),
        discovery_url: format!("{}/api/rss/account", server.base_url),
    };
    let mut state = empty_state("account");
    state.head_guid = Some("old-guid".into());
    state.continuity = Continuity::Complete;

    let result = synchronize_feed(&support::client(), &source, &state, None, NOW_MS, 0).await;

    assert!(result.is_err());
    assert_eq!(state.head_guid.as_deref(), Some("old-guid"));
    assert_eq!(state.continuity, Continuity::Complete);
}

#[tokio::test]
async fn http_freshness_deducts_age_honors_no_cache_and_uses_expires() {
    let server = support::spawn(|_| async move {
        Router::new()
            .route(
                "/age",
                get(|| async {
                    (
                        StatusCode::OK,
                        [("cache-control", "public, max-age=1800"), ("age", "600")],
                        feed(&[], None),
                    )
                }),
            )
            .route(
                "/no-cache",
                get(|| async {
                    (
                        StatusCode::OK,
                        [("cache-control", "no-cache, max-age=1800")],
                        feed(&[], None),
                    )
                }),
            )
            .route(
                "/expires",
                get(|| async {
                    let mut response = (StatusCode::OK, feed(&[], None)).into_response();
                    let expires = chrono::DateTime::from_timestamp_millis(NOW_MS + 900_000)
                        .unwrap()
                        .to_rfc2822();
                    response
                        .headers_mut()
                        .insert(header::EXPIRES, HeaderValue::from_str(&expires).unwrap());
                    response
                }),
            )
    })
    .await;

    for (path, expected) in [
        ("age", Some(NOW_MS + 1_200_000)),
        ("no-cache", None),
        ("expires", Some(NOW_MS + 900_000)),
    ] {
        let source = WechatFeedSource {
            account_id: path.into(),
            discovery_url: format!("{}/{path}", server.base_url),
        };
        let outcome = synchronize_feed(
            &support::client(),
            &source,
            &empty_state(path),
            None,
            NOW_MS,
            0,
        )
        .await
        .unwrap();
        let FeedSyncOutcome::Updated(commit) = outcome else {
            panic!("expected document")
        };
        assert_eq!(commit.http.cache_until_ms, expected, "path={path}");
    }
}

#[tokio::test]
async fn retry_after_and_missing_source_statuses_are_typed() {
    let server = support::spawn(|_| async move {
        Router::new()
            .route(
                "/retry-seconds",
                get(|| async { (StatusCode::TOO_MANY_REQUESTS, [("retry-after", "120")]) }),
            )
            .route(
                "/retry-date",
                get(|| async {
                    let mut response = StatusCode::SERVICE_UNAVAILABLE.into_response();
                    let retry = chrono::DateTime::from_timestamp_millis(NOW_MS + 90_000)
                        .unwrap()
                        .to_rfc2822();
                    response
                        .headers_mut()
                        .insert(header::RETRY_AFTER, HeaderValue::from_str(&retry).unwrap());
                    response
                }),
            )
            .route("/missing", get(|| async { StatusCode::NOT_FOUND }))
            .route("/gone", get(|| async { StatusCode::GONE }))
    })
    .await;

    for (path, expected) in [
        ("retry-seconds", FeedError::RetryAfter(120_000)),
        ("retry-date", FeedError::RetryAfter(90_000)),
        ("missing", FeedError::SourceMissing),
        ("gone", FeedError::SourceGone),
    ] {
        let source = WechatFeedSource {
            account_id: path.into(),
            discovery_url: format!("{}/{path}", server.base_url),
        };
        let error = synchronize_feed(
            &support::client(),
            &source,
            &empty_state(path),
            None,
            NOW_MS,
            0,
        )
        .await
        .unwrap_err();
        assert_eq!(error, expected, "path={path}");
    }
}

#[derive(Clone, Default)]
struct BudgetState {
    requests: Arc<Mutex<Vec<String>>>,
}

async fn budget_current(State(state): State<BudgetState>) -> Response {
    state.requests.lock().unwrap().push("current".into());
    (
        StatusCode::OK,
        [("cache-control", "public, max-age=1800")],
        feed_with_relation(
            &[item(
                "new-head",
                "https://mp.weixin.qq.com/s/new-head",
                "新文章",
                None,
            )],
            Some("/api/rss/account/archive?before_id=11"),
            "prev-archive",
        ),
    )
        .into_response()
}

async fn budget_archive(
    State(state): State<BudgetState>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let cursor = query
        .get("before_id")
        .and_then(|value| value.parse::<u32>().ok())
        .unwrap_or_default();
    state
        .requests
        .lock()
        .unwrap()
        .push(format!("archive:{cursor}"));
    let (items, next) = if cursor == 1 {
        (
            vec![item(
                "old-guid",
                "https://mp.weixin.qq.com/s/old-guid",
                "旧文章",
                None,
            )],
            None,
        )
    } else {
        (
            vec![item(
                &format!("page-{cursor}"),
                &format!("https://mp.weixin.qq.com/s/page-{cursor}"),
                "归档文章",
                None,
            )],
            Some(format!(
                "/api/rss/account/archive?before_id={}",
                cursor.saturating_sub(1)
            )),
        )
    };
    feed_with_relation(&items, next.as_deref(), "prev-archive").into_response()
}

#[tokio::test]
async fn archive_catchup_stops_at_ten_pages_and_resumes_from_cursor() {
    let state = BudgetState::default();
    let requests = state.requests.clone();
    let server = support::spawn(|_| async move {
        Router::new()
            .route("/api/rss/account", get(budget_current))
            .route("/api/rss/account/archive", get(budget_archive))
            .with_state(state)
    })
    .await;
    let source = WechatFeedSource {
        account_id: "account".into(),
        discovery_url: format!("{}/api/rss/account", server.base_url),
    };
    let mut state = empty_state("account");
    state.head_guid = Some("old-guid".into());
    state.continuity = Continuity::Complete;

    let first = synchronize_feed(&support::client(), &source, &state, None, NOW_MS, 0)
        .await
        .unwrap();
    let FeedSyncOutcome::Updated(first) = first else {
        panic!("expected bounded commit")
    };
    assert_eq!(first.items.len(), 11);
    assert_eq!(first.head_guid.as_deref(), Some("old-guid"));
    assert!(
        first
            .archive_cursor
            .as_deref()
            .unwrap()
            .contains("before_id=1")
    );

    state.etag = first.http.etag.clone().or(Some("\"known\"".into()));
    state.cache_until_ms = first.http.cache_until_ms;
    state.archive_cursor = first.archive_cursor.clone();
    let resumed = synchronize_feed(
        &support::client(),
        &source,
        &state,
        None,
        NOW_MS + 60_000,
        0,
    )
    .await
    .unwrap();
    let FeedSyncOutcome::Updated(resumed) = resumed else {
        panic!("expected resumed commit")
    };
    assert!(resumed.archive_cursor.is_none());
    assert_eq!(resumed.head_guid.as_deref(), Some("new-head"));
    assert_eq!(resumed.continuity, Continuity::Complete);
    let requests = requests.lock().unwrap();
    assert_eq!(
        requests
            .iter()
            .filter(|request| *request == "current")
            .count(),
        2
    );
    assert_eq!(
        requests
            .iter()
            .filter(|request| request.starts_with("archive:"))
            .count(),
        11
    );
}

#[test]
fn blank_rss_fields_do_not_overwrite_downloaded_article_metadata() {
    let directory = tempdir().unwrap();
    let mut store = SelectedChannelStore::open(directory.path()).unwrap();
    store
        .merge_user_source(&ServerAccount {
            fakeid: "account".into(),
            nickname: "公众号".into(),
            alias: String::new(),
            avatar_url: String::new(),
            server_category_id: None,
            server_category_name: None,
            discovery_url: "https://example.com/api/rss/account".into(),
        })
        .unwrap();
    let account_id = store.account_id_by_fakeid("account").unwrap().unwrap();
    store.set_subscription(&account_id, true, false).unwrap();
    let original_url = reqwest::Url::parse("https://mp.weixin.qq.com/s/article").unwrap();
    store
        .save_feed_success(&commit(
            &account_id,
            FeedItem {
                guid: "guid".into(),
                original_url: original_url.clone(),
                title: "RSS 标题".into(),
                summary: Some("RSS 摘要".into()),
                author_name: Some("RSS 作者".into()),
                cover_url: Some("https://mmbiz.qpic.cn/mmbiz_jpg/cover/0".into()),
                published_at_ms: Some(123),
            },
        ))
        .unwrap();
    let before = store
        .list_articles(&ArticleQuery::default())
        .unwrap()
        .data
        .remove(0);
    let downloaded = store
        .mark_downloaded(
            &before.article_id,
            &WechatArticleMetadata {
                title: "下载标题".into(),
                summary: Some("下载摘要".into()),
                author_name: Some("下载作者".into()),
                cover_url: Some("https://mmbiz.qpic.cn/mmbiz_jpg/download/0".into()),
                published_at_ms: Some(456),
                original_published_at_ms: Some(450),
                is_original: Some(true),
                source_biz: Some("biz".into()),
                source_mid: Some("mid".into()),
                source_idx: Some(1),
                source_sn: Some("sn".into()),
                source_nickname: Some("来源".into()),
                source_username: Some("source-user".into()),
                source_alias: Some("source-alias".into()),
            },
            "content/article/article.html",
            &"a".repeat(64),
        )
        .unwrap();

    store
        .save_feed_success(&commit(
            &account_id,
            FeedItem {
                guid: "guid".into(),
                original_url,
                title: String::new(),
                summary: Some(String::new()),
                author_name: Some(String::new()),
                cover_url: Some(String::new()),
                published_at_ms: None,
            },
        ))
        .unwrap();
    let after = store.get_article(&downloaded.article_id).unwrap();

    assert_eq!(after.article_id, downloaded.article_id);
    assert_eq!(after.title, downloaded.title);
    assert_eq!(after.summary, downloaded.summary);
    assert_eq!(after.author_name, downloaded.author_name);
    assert_eq!(after.cover_url, downloaded.cover_url);
    assert_eq!(after.published_at_ms, downloaded.published_at_ms);
    assert_eq!(after.original_published_at_ms, Some(450));
    assert_eq!(after.source_biz.as_deref(), Some("biz"));
    assert_eq!(after.download_state, DownloadState::Downloaded);
    assert_eq!(after.html_path, downloaded.html_path);
    assert_eq!(after.content_hash, downloaded.content_hash);
}

#[test]
fn an_in_flight_feed_commit_cannot_repopulate_an_unsubscribed_account() {
    let directory = tempdir().unwrap();
    let mut store = SelectedChannelStore::open(directory.path()).unwrap();
    store
        .merge_user_source(&ServerAccount {
            fakeid: "account".into(),
            nickname: "公众号".into(),
            alias: String::new(),
            avatar_url: String::new(),
            server_category_id: None,
            server_category_name: None,
            discovery_url: "https://example.com/api/rss/account".into(),
        })
        .unwrap();
    let account_id = store.account_id_by_fakeid("account").unwrap().unwrap();
    store.set_subscription(&account_id, true, false).unwrap();
    store.set_subscription(&account_id, false, true).unwrap();

    let inserted = store
        .save_feed_success(&commit(
            &account_id,
            FeedItem {
                guid: "late-guid".into(),
                original_url: reqwest::Url::parse("https://mp.weixin.qq.com/s/late").unwrap(),
                title: "迟到文章".into(),
                summary: None,
                author_name: None,
                cover_url: None,
                published_at_ms: Some(789),
            },
        ))
        .unwrap();

    assert_eq!(inserted, 0);
    assert!(
        store
            .list_articles(&ArticleQuery::default())
            .unwrap()
            .data
            .is_empty()
    );
}

fn empty_state(account_id: &str) -> FeedSyncState {
    FeedSyncState {
        account_id: account_id.into(),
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
    }
}

fn commit(account_id: &str, item: FeedItem) -> FeedCommit {
    FeedCommit {
        account_id: account_id.into(),
        items: vec![item],
        http: FeedHttpState {
            etag: None,
            last_modified: None,
            cache_until_ms: None,
        },
        head_guid: Some("guid".into()),
        archive_cursor: None,
        continuity: Continuity::Complete,
        next_due_at_ms: NOW_MS,
    }
}

fn feed(items: &[String], archive_url: Option<&str>) -> String {
    feed_with_relation(items, archive_url, "next-archive")
}

fn feed_with_relation(items: &[String], archive_url: Option<&str>, relation: &str) -> String {
    let archive = archive_url.map_or_else(String::new, |url| {
        format!(r#"<atom:link rel="{relation}" href="{url}" />"#)
    });
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:media="http://search.yahoo.com/mrss/">
<channel><title>公众号</title><link>https://example.com</link><description>RSS</description>{archive}{}</channel></rss>"#,
        items.join("")
    )
}

fn item(guid: &str, url: &str, title: &str, summary: Option<&str>) -> String {
    let summary = summary.map_or_else(String::new, |value| {
        format!("<description>{value}</description>")
    });
    format!(
        r#"<item><guid>{guid}</guid><link>{url}</link><title>{title}</title>{summary}<dc:creator>RSS 作者</dc:creator><media:thumbnail url="https://mmbiz.qpic.cn/mmbiz_jpg/cover/0"/><pubDate>Thu, 16 Jul 2026 07:10:00 GMT</pubDate></item>"#
    )
}

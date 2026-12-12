mod support;

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use catalyst_selected_channel::wechat::{
    ArticleQuery, ArticleTransport, ArticleTransportError, HttpResource, ParseStatus, RefreshPhase,
    ServiceError, StoreError, SubscribeRequest, WechatHubToken, WechatHubTokenFuture,
    WechatHubTokenSource, WechatServerClient, WechatService as RawWechatService,
    discovery_request_url, parse_original_urls,
};
use rusqlite::Connection;
use serde_json::{Value, json};
use support::account_scoped::WechatService;
use tempfile::tempdir;
use tokio::sync::Barrier;
use zeroize::Zeroizing;

#[test]
fn rss_parser_keeps_only_unique_wechat_original_urls() {
    let urls = parse_original_urls(include_bytes!("fixtures/feed.xml")).unwrap();

    assert_eq!(
        urls.iter().map(reqwest::Url::as_str).collect::<Vec<_>>(),
        [
            "https://mp.weixin.qq.com/s/first-article",
            "https://mp.weixin.qq.com/s?__biz=MzA&mid=1",
        ]
    );
}
#[test]
fn discovery_request_replaces_any_existing_limit_with_the_fixed_fifty() {
    let url = discovery_request_url("https://server.example/api/rss/fakeid?limit=30").unwrap();

    assert_eq!(
        url.as_str(),
        "https://server.example/api/rss/fakeid?limit=50"
    );
}

#[derive(Clone)]
struct RefreshState {
    base_url: String,
    queries: Arc<Mutex<Vec<(String, String)>>>,
}

#[derive(Clone, Default)]
struct MetadataTransport {
    calls: Arc<AtomicUsize>,
}

impl ArticleTransport for MetadataTransport {
    fn fetch(
        &self,
        url: reqwest::Url,
        _maximum_bytes: usize,
    ) -> Pin<Box<dyn Future<Output = Result<HttpResource, ArticleTransportError>> + Send>> {
        let _ = url;
        self.calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Err(ArticleTransportError::RequestFailed) })
    }
}

struct StaticHubTokens;

impl WechatHubTokenSource for StaticHubTokens {
    fn token(
        &self,
        _product_account_id: String,
        _account_epoch: u64,
        _force_refresh: bool,
    ) -> WechatHubTokenFuture {
        Box::pin(async { WechatHubToken::new(Zeroizing::new("test-hub-token".to_owned())) })
    }
}

async fn catalog(State(state): State<RefreshState>) -> Json<Value> {
    Json(json!({
        "success": true,
        "data": [
            {
                "fakeid": "good-account",
                "nickname": "成功公众号",
                "alias": "good",
                "head_img": "",
                "category_id": 1,
                "category_name": "分类",
                "rss_url": format!("{}/api/rss/good-account", state.base_url)
            },
            {
                "fakeid": "failed-account",
                "nickname": "失败公众号",
                "alias": "failed",
                "head_img": "",
                "category_id": 1,
                "category_name": "分类",
                "rss_url": format!("{}/api/rss/failed-account", state.base_url)
            }
        ]
    }))
}

async fn good_feed(
    State(state): State<RefreshState>,
    Query(query): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    state.queries.lock().unwrap().push((
        "good-account".into(),
        query.get("limit").cloned().unwrap_or_default(),
    ));
    (
        StatusCode::OK,
        [("content-type", "application/rss+xml")],
        include_str!("fixtures/feed.xml"),
    )
}

async fn failed_feed(
    State(state): State<RefreshState>,
    Query(query): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    state.queries.lock().unwrap().push((
        "failed-account".into(),
        query.get("limit").cloned().unwrap_or_default(),
    ));
    (StatusCode::BAD_GATEWAY, "upstream detail must not persist")
}

#[tokio::test]
async fn manual_refresh_is_per_account_partial_and_deduplicates_persisted_urls() {
    let queries = Arc::new(Mutex::new(Vec::new()));
    let captured_queries = queries.clone();
    let server = support::spawn(|base_url| async move {
        let state = RefreshState { base_url, queries };
        Router::new()
            .route("/api/rss/subscriptions", get(catalog))
            .route("/api/rss/good-account", get(good_feed))
            .route("/api/rss/failed-account", get(failed_feed))
            .with_state(state)
    })
    .await;
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    let metadata_transport = MetadataTransport::default();
    let service = WechatService::open_with_article_transport(
        &root,
        WechatServerClient::new(&server.base_url).unwrap(),
        Arc::new(metadata_transport.clone()),
    )
    .unwrap();
    let catalog = service.refresh_catalog().await.unwrap();
    for account in catalog.accounts {
        service
            .subscribe(SubscribeRequest::Catalog {
                account_id: account.account_id,
            })
            .await
            .unwrap();
    }

    let progress = Arc::new(Mutex::new(Vec::new()));
    let first = service
        .refresh_articles_with_observer({
            let progress = Arc::clone(&progress);
            Arc::new(move |update| progress.lock().unwrap().push(update))
        })
        .await
        .unwrap();

    assert_eq!(first.account_total, 2);
    assert_eq!(first.account_succeeded, 1);
    assert_eq!(first.account_failed, 1);
    assert_eq!(first.article_discovered, 2);
    {
        let progress = progress.lock().unwrap();
        assert_eq!(progress.first().unwrap().phase, RefreshPhase::Feeds);
        assert_eq!(progress.first().unwrap().completed, 0);
        assert_eq!(progress.first().unwrap().total, 2);
        assert_eq!(progress.last().unwrap().phase, RefreshPhase::Metadata);
        assert_eq!(progress.last().unwrap().completed, 0);
        assert_eq!(progress.last().unwrap().total, 0);
    }
    let articles = service
        .list_articles(&ArticleQuery {
            category_id: None,
            account_id: None,
            download_state: None,
            sort: Default::default(),
            offset: 0,
            limit: 20,
        })
        .unwrap();
    assert_eq!(articles.data.len(), 2);
    assert_eq!(
        articles
            .data
            .iter()
            .filter(|article| article.parse_status == ParseStatus::Ready)
            .count(),
        2
    );
    let ready = articles
        .data
        .iter()
        .find(|article| article.parse_status == ParseStatus::Ready)
        .unwrap();
    assert_eq!(ready.summary.as_deref(), Some("RSS 原生摘要"));
    assert_eq!(ready.author_name.as_deref(), Some("RSS 作者"));
    assert_eq!(ready.published_at_ms, Some(1_784_185_800_000));
    assert_eq!(ready.source_idx, None);
    assert!(ready.metadata_parsed_at_ms.is_some());
    assert!(!root.join("content").join(&ready.article_id).exists());
    assert_eq!(metadata_transport.calls.load(Ordering::SeqCst), 0);
    assert!(!service.has_due_article_refresh(0).unwrap());
    assert!(service.has_due_article_refresh(i64::MAX).unwrap());
    let catalog = service.read_catalog().unwrap();
    let good = catalog
        .accounts
        .iter()
        .find(|account| account.fakeid == "good-account")
        .unwrap();
    let failed = catalog
        .accounts
        .iter()
        .find(|account| account.fakeid == "failed-account")
        .unwrap();
    assert!(good.last_update_success_at_ms.is_some());
    assert_eq!(good.last_update_error, None);
    assert_eq!(good.nickname, "成功公众号");
    assert_eq!(good.source_nickname, None);
    assert_eq!(good.source_username, None);
    assert_eq!(good.source_alias, None);
    assert_eq!(failed.last_update_success_at_ms, None);
    assert_eq!(
        failed.last_update_error.as_deref(),
        Some("feed_request_failed")
    );

    let second = service.refresh_articles().await.unwrap();
    assert_eq!(second.article_discovered, 0);
    let articles = service
        .list_articles(&ArticleQuery {
            category_id: None,
            account_id: None,
            download_state: None,
            sort: Default::default(),
            offset: 0,
            limit: 20,
        })
        .unwrap();
    assert_eq!(articles.data.len(), 2);
    assert!(
        articles
            .data
            .iter()
            .all(|article| article.parse_status == ParseStatus::Ready && article.title.is_some())
    );
    let captured = captured_queries.lock().unwrap();
    assert_eq!(captured.len(), 4);
    assert!(captured.iter().all(|(_, limit)| limit == "50"));
    assert_eq!(
        captured
            .iter()
            .filter(|(account, _)| account == "good-account")
            .count(),
        2
    );
    assert_eq!(
        captured
            .iter()
            .filter(|(account, _)| account == "failed-account")
            .count(),
        2
    );
}

#[tokio::test]
async fn refresh_with_no_selected_accounts_performs_no_feed_requests() {
    let queries = Arc::new(Mutex::new(Vec::new()));
    let server = support::spawn(|base_url| async move {
        let state = RefreshState { base_url, queries };
        Router::new()
            .route("/api/rss/subscriptions", get(catalog))
            .route("/api/rss/good-account", get(good_feed))
            .route("/api/rss/failed-account", get(failed_feed))
            .with_state(state)
    })
    .await;
    let directory = tempdir().unwrap();
    let service = WechatService::open(
        directory.path().join("selected-channel"),
        WechatServerClient::new(&server.base_url).unwrap(),
    )
    .unwrap();
    service.refresh_catalog().await.unwrap();

    let summary = service.refresh_articles().await.unwrap();

    assert_eq!(summary.account_total, 0);
    assert_eq!(summary.article_discovered, 0);
}

#[tokio::test]
async fn hub_feed_first_refresh_is_hidden_and_rejects_persisted_origin_tampering() {
    const PRODUCT_ACCOUNT_ID: &str = "hub-refresh-account";
    let feed_requests = Arc::new(AtomicUsize::new(0));
    let observed_feed_requests = Arc::clone(&feed_requests);
    let server = support::spawn(move |base_url| async move {
        let feed_url = format!("{base_url}/feeds/private/source.xml");
        Router::new()
            .route(
                "/v2/me/wechat/subscriptions",
                get(move || {
                    let feed_url = feed_url.clone();
                    async move {
                        Json(json!({
                            "items": [{
                                "source": {
                                    "sourceId": "wxs_abcdefghijklmnop",
                                    "displayName": "Hub source",
                                    "state": "active",
                                    "feedUrl": feed_url
                                },
                                "origin": "user_link",
                                "createdAt": "2026-09-03T01:00:00Z"
                            }],
                            "quota": {"used": 1, "limit": 20}
                        }))
                    }
                }),
            )
            .route(
                "/feeds/private/source.xml",
                get(move || {
                    let feed_requests = Arc::clone(&feed_requests);
                    async move {
                        feed_requests.fetch_add(1, Ordering::SeqCst);
                        (
                            StatusCode::OK,
                            [("content-type", "application/rss+xml")],
                            include_str!("fixtures/feed.xml"),
                        )
                    }
                }),
            )
    })
    .await;
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    let service = RawWechatService::open(
        &root,
        WechatServerClient::new(&server.base_url)
            .unwrap()
            .with_hub_tokens(Arc::new(StaticHubTokens)),
    )
    .unwrap();
    let memberships = service
        .hub_memberships(PRODUCT_ACCOUNT_ID, 1)
        .await
        .unwrap();
    service
        .persist_hub_memberships(PRODUCT_ACCOUNT_ID, 1, &memberships)
        .unwrap();
    assert!(
        service
            .read_catalog(PRODUCT_ACCOUNT_ID)
            .unwrap()
            .accounts
            .is_empty()
    );

    let summary = service.refresh_articles(PRODUCT_ACCOUNT_ID).await.unwrap();

    assert_eq!(summary.account_total, 1);
    assert_eq!(summary.account_succeeded, 1);
    assert_eq!(summary.article_discovered, 2);
    assert_eq!(observed_feed_requests.load(Ordering::SeqCst), 1);
    let articles = service
        .list_articles(PRODUCT_ACCOUNT_ID, &ArticleQuery::default())
        .unwrap()
        .data;
    assert_eq!(articles.len(), 2);
    assert_eq!(
        service
            .conversation_reference(PRODUCT_ACCOUNT_ID, &articles[0].article_id)
            .unwrap()
            .source,
        "Hub source"
    );
    assert!(
        service
            .read_catalog(PRODUCT_ACCOUNT_ID)
            .unwrap()
            .accounts
            .is_empty()
    );
    Connection::open(root.join("wechat-v1.sqlite3"))
        .unwrap()
        .execute(
            "UPDATE wechat_hub_memberships
             SET source_feed_url='https://127.0.0.1/feeds/private/source.xml'",
            [],
        )
        .unwrap();

    let error = service
        .refresh_articles(PRODUCT_ACCOUNT_ID)
        .await
        .unwrap_err();

    assert!(matches!(
        error,
        ServiceError::Store(StoreError::Database(_))
    ));
    assert_eq!(observed_feed_requests.load(Ordering::SeqCst), 1);
}

#[derive(Clone)]
struct ConcurrentFeedState {
    active: Arc<AtomicUsize>,
    maximum: Arc<AtomicUsize>,
    batch: Arc<Barrier>,
}

async fn concurrent_feed(
    State(state): State<ConcurrentFeedState>,
    Path(_account): Path<String>,
) -> impl IntoResponse {
    let active = state.active.fetch_add(1, Ordering::SeqCst) + 1;
    state.maximum.fetch_max(active, Ordering::SeqCst);
    state.batch.wait().await;
    state.active.fetch_sub(1, Ordering::SeqCst);
    (
        StatusCode::OK,
        [("content-type", "application/rss+xml")],
        "<?xml version=\"1.0\"?><rss version=\"2.0\"><channel><title>empty</title></channel></rss>",
    )
}

#[tokio::test]
async fn refresh_runs_four_feeds_in_parallel_without_exceeding_the_cap() {
    const ACCOUNT_COUNT: usize = 16;
    const EXPECTED_CONCURRENCY: usize = 4;
    let maximum = Arc::new(AtomicUsize::new(0));
    let observed_maximum = Arc::clone(&maximum);
    let server = support::spawn(move |base_url| async move {
        let accounts = (0..ACCOUNT_COUNT)
            .map(|index| {
                json!({
                    "fakeid": format!("account-{index}"),
                    "nickname": format!("公众号 {index}"),
                    "alias": format!("account_{index}"),
                    "head_img": "",
                    "category_id": 1,
                    "category_name": "分类",
                    "rss_url": format!("{base_url}/api/rss/account-{index}")
                })
            })
            .collect::<Vec<_>>();
        Router::new()
            .route(
                "/api/rss/subscriptions",
                get(move || {
                    let accounts = accounts.clone();
                    async move { Json(json!({"success": true, "data": accounts})) }
                }),
            )
            .route("/api/rss/{account}", get(concurrent_feed))
            .with_state(ConcurrentFeedState {
                active: Arc::new(AtomicUsize::new(0)),
                maximum,
                batch: Arc::new(Barrier::new(EXPECTED_CONCURRENCY)),
            })
    })
    .await;
    let directory = tempdir().unwrap();
    let service = WechatService::open(
        directory.path().join("selected-channel"),
        WechatServerClient::new(&server.base_url).unwrap(),
    )
    .unwrap();
    let catalog = service.refresh_catalog().await.unwrap();
    for account in catalog.accounts {
        service
            .subscribe(SubscribeRequest::Catalog {
                account_id: account.account_id,
            })
            .await
            .unwrap();
    }

    let summary = tokio::time::timeout(Duration::from_secs(3), service.refresh_articles())
        .await
        .expect("four feed requests should be able to start together")
        .unwrap();

    assert_eq!(summary.account_total, ACCOUNT_COUNT);
    assert_eq!(
        observed_maximum.load(Ordering::SeqCst),
        EXPECTED_CONCURRENCY
    );
}

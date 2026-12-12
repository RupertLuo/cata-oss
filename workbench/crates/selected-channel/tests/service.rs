mod support;

use axum::extract::Query;
use axum::http::{StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use catalyst_selected_channel::wechat::{
    AvatarPrewarmSummary, Continuity, FeedCommit, FeedHttpState, FeedItem, RefreshObserver,
    ServerAccount, ServiceError, StoreError, WechatServerClient,
};
use serde_json::json;
use std::collections::HashMap;
use std::io::Cursor;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use support::account_scoped::{SelectedChannelStore, WechatService};
use tempfile::tempdir;

#[test]
fn conversation_reference_reads_local_article_metadata_without_network_fallback() {
    let root = tempdir().unwrap();
    let article_id = {
        let mut store = SelectedChannelStore::open(root.path()).unwrap();
        store
            .merge_user_source(&ServerAccount {
                fakeid: "fakeid-reference".to_owned(),
                nickname: "芯片观察".to_owned(),
                alias: "chip-watch".to_owned(),
                avatar_url: String::new(),
                server_category_id: None,
                server_category_name: None,
                discovery_url: "http://127.0.0.1:9/api/rss/fakeid-reference".to_owned(),
            })
            .unwrap();
        let account_id = store
            .account_id_by_fakeid("fakeid-reference")
            .unwrap()
            .unwrap();
        store.set_subscription(&account_id, true, false).unwrap();
        store
            .save_feed_success(&FeedCommit {
                account_id,
                items: vec![FeedItem {
                    guid: "guid-reference".to_owned(),
                    original_url: reqwest::Url::parse(
                        "https://mp.weixin.qq.com/s/reference-article",
                    )
                    .unwrap(),
                    title: "AI 芯片进入新周期".to_owned(),
                    summary: None,
                    author_name: None,
                    cover_url: None,
                    published_at_ms: Some(1_800_000_000_000),
                }],
                http: FeedHttpState {
                    etag: None,
                    last_modified: None,
                    cache_until_ms: None,
                },
                head_guid: Some("guid-reference".to_owned()),
                archive_cursor: None,
                continuity: Continuity::Complete,
                next_due_at_ms: 1_800_000_100_000,
            })
            .unwrap();
        store.list_articles(&Default::default()).unwrap().data[0]
            .article_id
            .clone()
    };
    let service = WechatService::open(
        root.path(),
        WechatServerClient::new("http://127.0.0.1:9").unwrap(),
    )
    .unwrap();

    let reference = service.conversation_reference(&article_id).unwrap();

    assert_eq!(reference.id, article_id);
    assert_eq!(reference.title, "AI 芯片进入新周期");
    assert_eq!(reference.source, "芯片观察");
    assert_eq!(
        reference.canonical_url,
        "https://mp.weixin.qq.com/s/reference-article"
    );
    assert!(matches!(
        service.conversation_reference("wechat-article-missing"),
        Err(ServiceError::Store(StoreError::NotFound))
    ));
}

#[tokio::test]
async fn account_avatar_is_loaded_through_the_configured_server() {
    async fn image(
        Query(query): Query<HashMap<String, String>>,
    ) -> impl axum::response::IntoResponse {
        assert_eq!(
            query.get("url").map(String::as_str),
            Some("https://mmbiz.qlogo.cn/account/0")
        );
        ([(header::CONTENT_TYPE, "image/png")], vec![1_u8, 2, 3])
    }
    let server = support::spawn(|base_url| async move {
        Router::new()
            .route(
                "/api/rss/subscriptions",
                get(move || async move {
                    Json(json!({
                        "success": true,
                        "data": [{
                            "fakeid": "fakeid-1",
                            "nickname": "公众号",
                            "alias": "account",
                            "head_img": "https://mmbiz.qlogo.cn/account/0",
                            "category_id": null,
                            "category_name": null,
                            "rss_url": format!("{base_url}/api/rss/fakeid-1")
                        }]
                    }))
                }),
            )
            .route("/api/image", get(image))
    })
    .await;
    let root = tempdir().unwrap();
    let service = WechatService::open(
        root.path(),
        WechatServerClient::new(&server.base_url).unwrap(),
    )
    .unwrap()
    .with_avatar_remote_loading(true);
    let catalog = service.refresh_catalog().await.unwrap();

    let image = service
        .read_account_avatar(&catalog.accounts[0].account_id)
        .await
        .unwrap();

    assert_eq!(image.content_type, "image/png");
    assert_eq!(image.bytes, [1, 2, 3]);
}

#[tokio::test]
async fn account_avatar_bytes_are_cached_across_service_reopens() {
    let mut source = Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(image::ImageBuffer::from_pixel(
        256,
        256,
        image::Rgba([15, 80, 140, 255]),
    ))
    .write_to(&mut source, image::ImageFormat::Png)
    .unwrap();
    let source = Arc::new(source.into_inner());
    let image_count = Arc::new(AtomicUsize::new(0));
    let observed_image_count = Arc::clone(&image_count);
    let server = support::spawn(move |base_url| async move {
        let source = Arc::clone(&source);
        Router::new()
            .route(
                "/api/rss/subscriptions",
                get(move || async move {
                    Json(json!({
                        "success": true,
                        "data": [{
                            "fakeid": "fakeid-1",
                            "nickname": "公众号",
                            "alias": "account",
                            "head_img": "https://mmbiz.qlogo.cn/account/0",
                            "category_id": null,
                            "category_name": null,
                            "rss_url": format!("{base_url}/api/rss/fakeid-1")
                        }]
                    }))
                }),
            )
            .route(
                "/api/image",
                get(move || {
                    let image_count = Arc::clone(&image_count);
                    let source = Arc::clone(&source);
                    async move {
                        image_count.fetch_add(1, Ordering::SeqCst);
                        (
                            [(header::CONTENT_TYPE, "image/png")],
                            source.as_ref().clone(),
                        )
                    }
                }),
            )
    })
    .await;
    let root = tempdir().unwrap();
    let client = WechatServerClient::new(&server.base_url).unwrap();
    let service = WechatService::open(root.path(), client.clone())
        .unwrap()
        .with_avatar_remote_loading(true);
    let catalog = service.refresh_catalog().await.unwrap();
    let account_id = catalog.accounts[0].account_id.clone();

    let first = service.read_account_avatar(&account_id).await.unwrap();
    drop(service);
    let reopened = WechatService::open(root.path(), client)
        .unwrap()
        .with_avatar_remote_loading(true);
    let second = reopened.read_account_avatar(&account_id).await.unwrap();

    let thumbnail = image::load_from_memory(&first.bytes).unwrap();
    assert!(thumbnail.width() <= 128);
    assert!(thumbnail.height() <= 128);
    assert_eq!(second.bytes, first.bytes);
    assert_eq!(observed_image_count.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn unavailable_hub_avatar_is_negatively_cached_by_source() {
    let image_count = Arc::new(AtomicUsize::new(0));
    let observed_image_count = Arc::clone(&image_count);
    let server = support::spawn(move |base_url| async move {
        Router::new()
            .route(
                "/api/rss/subscriptions",
                get(move || async move {
                    Json(json!({
                        "success": true,
                        "data": [{
                            "fakeid": "fakeid-1",
                            "nickname": "公众号",
                            "alias": "account",
                            "head_img": format!("{base_url}/avatars/source.png"),
                            "category_id": null,
                            "category_name": null,
                            "rss_url": format!("{base_url}/api/rss/fakeid-1")
                        }]
                    }))
                }),
            )
            .route(
                "/avatars/source.png",
                get(move || {
                    let image_count = Arc::clone(&image_count);
                    async move {
                        image_count.fetch_add(1, Ordering::SeqCst);
                        StatusCode::SERVICE_UNAVAILABLE
                    }
                }),
            )
    })
    .await;
    let root = tempdir().unwrap();
    let client = WechatServerClient::new(&server.base_url).unwrap();
    let service = WechatService::open(root.path(), client.clone())
        .unwrap()
        .with_avatar_remote_loading(true);
    let account_id = service.refresh_catalog().await.unwrap().accounts[0]
        .account_id
        .clone();

    assert!(matches!(
        service.read_account_avatar(&account_id).await,
        Err(ServiceError::Server(_))
    ));
    drop(service);
    let reopened = WechatService::open(root.path(), client)
        .unwrap()
        .with_avatar_remote_loading(true);
    assert!(matches!(
        reopened.read_account_avatar(&account_id).await,
        Err(ServiceError::Store(StoreError::NotFound))
    ));
    assert_eq!(observed_image_count.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn missing_account_avatar_never_uses_legacy_search_discovery() {
    let search_count = Arc::new(AtomicUsize::new(0));
    let observed_search_count = Arc::clone(&search_count);
    let server = support::spawn(move |base_url| async move {
        let search_count = Arc::clone(&search_count);
        Router::new()
            .route(
                "/api/rss/subscriptions",
                get(move || async move {
                    Json(json!({
                        "success": true,
                        "data": [{
                            "fakeid": "fakeid-1",
                            "nickname": "公众号",
                            "alias": "account",
                            "head_img": "",
                            "category_id": null,
                            "category_name": null,
                            "rss_url": format!("{base_url}/api/rss/fakeid-1")
                        }]
                    }))
                }),
            )
            .route(
                "/api/public/searchbiz",
                get(move |Query(query): Query<HashMap<String, String>>| {
                    let search_count = Arc::clone(&search_count);
                    async move {
                        let attempt = search_count.fetch_add(1, Ordering::SeqCst);
                        if attempt == 0 {
                            return (StatusCode::TOO_MANY_REQUESTS, "slow down").into_response();
                        }
                        let list = if query.get("query").map(String::as_str) == Some("account") {
                            vec![json!({
                                "fakeid": "fakeid-1",
                                "nickname": "公众号",
                                "alias": "account",
                                "round_head_img": "https://mmbiz.qlogo.cn/discovered/0",
                                "source_state": "preset",
                                "service_type": 1
                            })]
                        } else {
                            Vec::new()
                        };
                        Json(json!({
                            "success": true, "data": {"total": list.len(), "list": list}
                        }))
                        .into_response()
                    }
                }),
            )
            .route(
                "/api/image",
                get(|| async { ([(header::CONTENT_TYPE, "image/png")], vec![4_u8, 5, 6]) }),
            )
    })
    .await;
    let root = tempdir().unwrap();
    let service = WechatService::open(
        root.path(),
        WechatServerClient::new(&server.base_url).unwrap(),
    )
    .unwrap()
    .with_avatar_remote_loading(true);
    let catalog = service.refresh_catalog().await.unwrap();
    assert!(catalog.accounts[0].avatar_url.is_empty());

    assert!(matches!(
        service
            .read_account_avatar(&catalog.accounts[0].account_id)
            .await,
        Err(ServiceError::Store(StoreError::NotFound))
    ));
    assert_eq!(observed_search_count.load(Ordering::SeqCst), 0);
    assert!(
        service.read_catalog().unwrap().accounts[0]
            .avatar_url
            .is_empty()
    );
}

#[tokio::test]
async fn missing_account_avatar_is_negatively_cached_across_service_reopens() {
    let search_count = Arc::new(AtomicUsize::new(0));
    let observed_search_count = Arc::clone(&search_count);
    let server = support::spawn(move |base_url| async move {
        Router::new()
            .route(
                "/api/rss/subscriptions",
                get(move || async move {
                    Json(json!({
                        "success": true,
                        "data": [{
                            "fakeid": "fakeid-1",
                            "nickname": "公众号",
                            "alias": "account",
                            "head_img": "",
                            "category_id": null,
                            "category_name": null,
                            "rss_url": format!("{base_url}/api/rss/fakeid-1")
                        }]
                    }))
                }),
            )
            .route(
                "/api/public/searchbiz",
                get(move || {
                    let search_count = Arc::clone(&search_count);
                    async move {
                        search_count.fetch_add(1, Ordering::SeqCst);
                        Json(json!({
                            "success": true,
                            "data": {"total": 0, "list": []}
                        }))
                    }
                }),
            )
    })
    .await;
    let root = tempdir().unwrap();
    let client = WechatServerClient::new(&server.base_url).unwrap();
    let service = WechatService::open(root.path(), client.clone())
        .unwrap()
        .with_avatar_remote_loading(true);
    let catalog = service.refresh_catalog().await.unwrap();
    let account_id = catalog.accounts[0].account_id.clone();

    assert!(matches!(
        service.read_account_avatar(&account_id).await,
        Err(ServiceError::Store(StoreError::NotFound))
    ));
    let first_search_count = observed_search_count.load(Ordering::SeqCst);
    assert_eq!(first_search_count, 0);
    drop(service);

    let reopened = WechatService::open(root.path(), client)
        .unwrap()
        .with_avatar_remote_loading(true);
    assert!(matches!(
        reopened.read_account_avatar(&account_id).await,
        Err(ServiceError::Store(StoreError::NotFound))
    ));
    assert_eq!(
        observed_search_count.load(Ordering::SeqCst),
        first_search_count
    );
}

#[tokio::test]
async fn empty_avatar_sources_do_not_contact_the_legacy_server() {
    let search_count = Arc::new(AtomicUsize::new(0));
    let observed_search_count = Arc::clone(&search_count);
    let server = support::spawn(move |base_url| async move {
        Router::new()
            .route(
                "/api/rss/subscriptions",
                get(move || async move {
                    Json(json!({
                        "success": true,
                        "data": [{
                            "fakeid": "fakeid-1",
                            "nickname": "公众号",
                            "alias": "account",
                            "head_img": "",
                            "category_id": null,
                            "category_name": null,
                            "rss_url": format!("{base_url}/api/rss/fakeid-1")
                        }]
                    }))
                }),
            )
            .route(
                "/api/public/searchbiz",
                get(move || {
                    let search_count = Arc::clone(&search_count);
                    async move {
                        search_count.fetch_add(1, Ordering::SeqCst);
                        (StatusCode::INTERNAL_SERVER_ERROR, "retry")
                    }
                }),
            )
    })
    .await;
    let root = tempdir().unwrap();
    let service = WechatService::open(
        root.path(),
        WechatServerClient::new(&server.base_url).unwrap(),
    )
    .unwrap()
    .with_avatar_remote_loading(true);
    let catalog = service.refresh_catalog().await.unwrap();
    let account_id = catalog.accounts[0].account_id.clone();

    assert!(matches!(
        service.read_account_avatar(&account_id).await,
        Err(ServiceError::Store(StoreError::NotFound))
    ));
    let first_search_count = observed_search_count.load(Ordering::SeqCst);
    assert_eq!(first_search_count, 0);
    assert!(matches!(
        service.read_account_avatar(&account_id).await,
        Err(ServiceError::Store(StoreError::NotFound))
    ));
    assert_eq!(
        observed_search_count.load(Ordering::SeqCst),
        first_search_count
    );
}

#[tokio::test]
async fn disabled_avatar_loading_reports_none_without_touching_the_server() {
    // The upstream catalog stopped carrying `head_img`, and an empty source used to send every
    // account down the search fallback: three `searchbiz` queries each, repeated on every read
    // because a failed search records no miss. With remote loading off the account simply has no
    // avatar, which the Renderer already draws as the nickname initial.
    let search_count = Arc::new(AtomicUsize::new(0));
    let observed_search_count = Arc::clone(&search_count);
    let server = support::spawn(move |base_url| async move {
        Router::new()
            .route(
                "/api/rss/subscriptions",
                get(move || async move {
                    Json(json!({
                        "success": true,
                        "data": [{
                            "fakeid": "fakeid-1",
                            "nickname": "公众号",
                            "alias": "account",
                            "head_img": "",
                            "category_id": null,
                            "category_name": null,
                            "rss_url": format!("{base_url}/api/rss/fakeid-1")
                        }]
                    }))
                }),
            )
            .route(
                "/api/public/searchbiz",
                get(move || {
                    let search_count = Arc::clone(&search_count);
                    async move {
                        search_count.fetch_add(1, Ordering::SeqCst);
                        (StatusCode::INTERNAL_SERVER_ERROR, "unreachable")
                    }
                }),
            )
    })
    .await;
    let root = tempdir().unwrap();
    let service = WechatService::open(
        root.path(),
        WechatServerClient::new(&server.base_url).unwrap(),
    )
    .unwrap();
    let catalog = service.refresh_catalog().await.unwrap();
    let account_id = catalog.accounts[0].account_id.clone();

    assert!(matches!(
        service.read_account_avatar(&account_id).await,
        Err(ServiceError::Store(StoreError::NotFound))
    ));
    let summary = service.prewarm_account_avatars().await.unwrap();

    assert_eq!(summary, AvatarPrewarmSummary::default());
    assert_eq!(observed_search_count.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn avatar_prewarm_never_fans_out_across_the_catalog() {
    let search_count = Arc::new(AtomicUsize::new(0));
    let observed_search_count = Arc::clone(&search_count);
    let server = support::spawn(move |base_url| async move {
        let search_count = Arc::clone(&search_count);
        Router::new()
            .route(
                "/api/rss/subscriptions",
                get(move || async move {
                    Json(json!({
                        "success": true,
                        "data": [
                            {
                                "fakeid": "fakeid-ready",
                                "nickname": "已有头像",
                                "alias": "ready",
                                "head_img": "https://mmbiz.qlogo.cn/ready/0",
                                "category_id": null,
                                "category_name": null,
                                "rss_url": format!("{base_url}/api/rss/fakeid-ready")
                            },
                            {
                                "fakeid": "fakeid-discovered",
                                "nickname": "待发现头像",
                                "alias": "discovered",
                                "head_img": "",
                                "category_id": null,
                                "category_name": null,
                                "rss_url": format!("{base_url}/api/rss/fakeid-discovered")
                            },
                            {
                                "fakeid": "fakeid-missing",
                                "nickname": "没有头像",
                                "alias": "missing",
                                "head_img": "",
                                "category_id": null,
                                "category_name": null,
                                "rss_url": format!("{base_url}/api/rss/fakeid-missing")
                            }
                        ]
                    }))
                }),
            )
            .route(
                "/api/public/searchbiz",
                get(move |Query(query): Query<HashMap<String, String>>| {
                    let search_count = Arc::clone(&search_count);
                    async move {
                        search_count.fetch_add(1, Ordering::SeqCst);
                        let list = if matches!(
                            query.get("query").map(String::as_str),
                            Some("待发现头像" | "discovered")
                        ) {
                            vec![json!({
                                "fakeid": "fakeid-discovered",
                                "nickname": "待发现头像",
                                "alias": "discovered",
                                "round_head_img": "https://mmbiz.qlogo.cn/discovered/0",
                                "source_state": "preset",
                                "service_type": 1
                            })]
                        } else {
                            Vec::new()
                        };
                        Json(json!({
                            "success": true, "data": {"total": list.len(), "list": list}
                        }))
                    }
                }),
            )
            .route(
                "/api/image",
                get(|| async { ([(header::CONTENT_TYPE, "image/png")], vec![7_u8, 8, 9]) }),
            )
    })
    .await;
    let root = tempdir().unwrap();
    let service = WechatService::open(
        root.path(),
        WechatServerClient::new(&server.base_url).unwrap(),
    )
    .unwrap()
    .with_avatar_remote_loading(true);
    service.refresh_catalog().await.unwrap();

    let summary = service.prewarm_account_avatars().await.unwrap();

    assert_eq!(summary, AvatarPrewarmSummary::default());
    assert_eq!(observed_search_count.load(Ordering::SeqCst), 0);
    let catalog = service.read_catalog().unwrap();
    let discovered = catalog
        .accounts
        .iter()
        .find(|account| account.fakeid == "fakeid-discovered")
        .unwrap();
    assert!(discovered.avatar_url.is_empty());

    let refreshed = service.refresh_catalog().await.unwrap();
    let discovered = refreshed
        .accounts
        .iter()
        .find(|account| account.fakeid == "fakeid-discovered")
        .unwrap();
    assert!(discovered.avatar_url.is_empty());
}

#[tokio::test]
async fn retry_after_controls_the_next_feed_attempt() {
    const NOW_MS: i64 = 1_800_000_000_000;
    let server = support::spawn(|_| async move {
        Router::new().route(
            "/api/rss/fakeid-retry",
            get(|| async {
                (
                    StatusCode::TOO_MANY_REQUESTS,
                    [(header::RETRY_AFTER, "120")],
                )
            }),
        )
    })
    .await;
    let root = tempdir().unwrap();
    seed_subscribed_source(
        root.path(),
        "fakeid-retry",
        &format!("{}/api/rss/fakeid-retry", server.base_url),
    );
    let service = WechatService::open(
        root.path(),
        WechatServerClient::new(&server.base_url).unwrap(),
    )
    .unwrap();

    let summary = service
        .refresh_due_articles_with_observer(Arc::new(|_| {}) as RefreshObserver, NOW_MS, "device-a")
        .await
        .unwrap();
    assert_eq!(
        summary.results[0].error_code.as_deref(),
        Some("feed_retry_after")
    );
    let store = SelectedChannelStore::open(root.path()).unwrap();
    let account_id = store.account_id_by_fakeid("fakeid-retry").unwrap().unwrap();
    let state = store.feed_sync_state(&account_id).unwrap();
    assert_eq!(state.next_due_at_ms, Some(NOW_MS + 120_000));
}

#[tokio::test]
async fn missing_source_is_repaired_once_then_marked_persistent() {
    const NOW_MS: i64 = 1_800_000_000_000;
    let repairs = Arc::new(AtomicUsize::new(0));
    let observed_repairs = Arc::clone(&repairs);
    let server = support::spawn(move |base_url| async move {
        Router::new()
            .route(
                "/api/rss/fakeid-missing",
                get(|| async { StatusCode::NOT_FOUND }),
            )
            .route(
                "/api/rss/subscribe",
                post(move || {
                    let base_url = base_url.clone();
                    let repairs = Arc::clone(&repairs);
                    async move {
                        repairs.fetch_add(1, Ordering::SeqCst);
                        Json(json!({
                            "success": true,
                            "data": {
                                "fakeid": "fakeid-missing",
                                "nickname": "缺失公众号",
                                "alias": "",
                                "head_img": "",
                                "category_id": null,
                                "category_name": null,
                                "rss_url": format!("{base_url}/api/rss/fakeid-missing")
                            }
                        }))
                    }
                }),
            )
    })
    .await;
    let root = tempdir().unwrap();
    seed_subscribed_source(
        root.path(),
        "fakeid-missing",
        &format!("{}/api/rss/fakeid-missing", server.base_url),
    );
    let service = WechatService::open(
        root.path(),
        WechatServerClient::new(&server.base_url).unwrap(),
    )
    .unwrap();

    let first = service
        .refresh_due_articles_with_observer(Arc::new(|_| {}) as RefreshObserver, NOW_MS, "device-a")
        .await
        .unwrap();
    assert_eq!(
        first.results[0].error_code.as_deref(),
        Some("feed_source_repaired")
    );
    assert_eq!(observed_repairs.load(Ordering::SeqCst), 1);

    let second = service
        .refresh_due_articles_with_observer(
            Arc::new(|_| {}) as RefreshObserver,
            NOW_MS + 60_000,
            "device-a",
        )
        .await
        .unwrap();
    assert_eq!(
        second.results[0].error_code.as_deref(),
        Some("feed_source_missing_persistent")
    );
    assert_eq!(observed_repairs.load(Ordering::SeqCst), 1);
}

fn seed_subscribed_source(root: &std::path::Path, fakeid: &str, discovery_url: &str) {
    let mut store = SelectedChannelStore::open(root).unwrap();
    store
        .merge_user_source(&ServerAccount {
            fakeid: fakeid.to_owned(),
            nickname: if fakeid == "fakeid-missing" {
                "缺失公众号".into()
            } else {
                "重试公众号".into()
            },
            alias: String::new(),
            avatar_url: String::new(),
            server_category_id: None,
            server_category_name: None,
            discovery_url: discovery_url.to_owned(),
        })
        .unwrap();
    let account_id = store.account_id_by_fakeid(fakeid).unwrap().unwrap();
    store.set_subscription(&account_id, true, false).unwrap();
}

mod support;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use catalyst_selected_channel::rss::RssHubClient;
use catalyst_selected_channel::wechat::{
    CatalogFetch, HubNotificationEventType, HubSubscriptionOrigin, SearchCandidate,
    SearchSourceState, ServerError, SubscriptionOperationState, WechatHubToken,
    WechatHubTokenFuture, WechatHubTokenSource, WechatServerClient,
};
use serde_json::{Value, json};
use zeroize::Zeroizing;

#[derive(Clone)]
struct RecordingTokens {
    calls: Arc<Mutex<Vec<(String, u64, bool)>>>,
}

impl RecordingTokens {
    fn new() -> Self {
        Self {
            calls: Arc::new(Mutex::new(Vec::new())),
        }
    }
}

impl WechatHubTokenSource for RecordingTokens {
    fn token(
        &self,
        product_account_id: String,
        account_epoch: u64,
        force_refresh: bool,
    ) -> WechatHubTokenFuture {
        self.calls
            .lock()
            .unwrap()
            .push((product_account_id, account_epoch, force_refresh));
        Box::pin(async move {
            WechatHubToken::new(Zeroizing::new(
                if force_refresh {
                    "fresh-token"
                } else {
                    "stale-token"
                }
                .to_owned(),
            ))
        })
    }
}

const OPERATION_ID: &str = "wsi_abcdefghijklmnop";
const SOURCE_ID: &str = "wxs_abcdefghijklmnop";
const NOTIFICATION_ID: &str = "wxn_abcdefghijklmnop";
const REQUEST_ID: &str = "request_abcdefgh";
const ARTICLE_URL: &str = "https://mp.weixin.qq.com/s/abcdefghijklmnop";

fn queued_operation() -> Value {
    json!({
        "operationId": OPERATION_ID,
        "state": "queued",
        "source": null,
        "quota": {"used": 1, "limit": 20},
        "message": "已加入队列",
        "retryAfterSeconds": 3,
        "error": null,
        "createdAt": "2026-09-03T01:00:00Z",
        "updatedAt": "2026-09-03T01:00:00Z"
    })
}

fn source(base_url: &str) -> Value {
    json!({
        "sourceId": SOURCE_ID,
        "displayName": "测试公众号",
        "state": "active",
        "feedUrl": format!("{base_url}/feeds/private/source.xml")
    })
}

fn active_operation(base_url: &str) -> Value {
    json!({
        "operationId": OPERATION_ID,
        "state": "active",
        "source": source(base_url),
        "quota": {"used": 1, "limit": 20},
        "message": "已关注成功",
        "retryAfterSeconds": null,
        "error": null,
        "createdAt": "2026-09-03T01:00:00Z",
        "updatedAt": "2026-09-03T01:00:01Z"
    })
}

#[tokio::test]
async fn hub_submit_reuses_request_id_and_refreshes_token_once_after_unauthorized() {
    let observed = Arc::new(Mutex::new(Vec::<(HeaderMap, Value)>::new()));
    let captured = Arc::clone(&observed);
    let server = support::spawn(move |_| async move {
        Router::new().route(
            "/v2/me/wechat/subscriptions",
            post(move |headers: HeaderMap, Json(body): Json<Value>| {
                let observed = Arc::clone(&observed);
                async move {
                    observed.lock().unwrap().push((headers.clone(), body));
                    if headers[header::AUTHORIZATION] == "Bearer stale-token" {
                        StatusCode::UNAUTHORIZED.into_response()
                    } else {
                        (StatusCode::ACCEPTED, Json(queued_operation())).into_response()
                    }
                }
            }),
        )
    })
    .await;
    let tokens = RecordingTokens::new();
    let token_calls = Arc::clone(&tokens.calls);
    let client = WechatServerClient::new(&server.base_url)
        .unwrap()
        .with_hub_tokens(Arc::new(tokens));

    let operation = client
        .submit_article_link("account-a", 7, REQUEST_ID, ARTICLE_URL)
        .await
        .unwrap();

    assert_eq!(operation.state, SubscriptionOperationState::Queued);
    assert_eq!(operation.quota.used, 1);
    assert_eq!(
        token_calls.lock().unwrap().as_slice(),
        &[
            ("account-a".to_owned(), 7, false),
            ("account-a".to_owned(), 7, true)
        ]
    );
    let requests = captured.lock().unwrap();
    assert_eq!(requests.len(), 2);
    for (headers, body) in requests.iter() {
        assert_eq!(headers["idempotency-key"], REQUEST_ID);
        assert_eq!(headers["x-catalyst-request-id"], REQUEST_ID);
        assert_eq!(body, &json!({"articleUrl": ARTICLE_URL}));
    }
}

#[tokio::test]
async fn hub_exact_replay_preserves_the_request_id_and_immediate_active_attachment() {
    let ids = Arc::new(Mutex::new(Vec::new()));
    let captured = Arc::clone(&ids);
    let server = support::spawn(move |base_url| async move {
        let operation = active_operation(&base_url);
        Router::new().route(
            "/v2/me/wechat/subscriptions",
            post(move |headers: HeaderMap| {
                let ids = Arc::clone(&ids);
                let operation = operation.clone();
                async move {
                    ids.lock().unwrap().push(
                        headers["x-catalyst-request-id"]
                            .to_str()
                            .unwrap()
                            .to_owned(),
                    );
                    Json(operation)
                }
            }),
        )
    })
    .await;
    let client = WechatServerClient::new(&server.base_url)
        .unwrap()
        .with_hub_tokens(Arc::new(RecordingTokens::new()));

    let first = client
        .submit_article_link("account-a", 1, REQUEST_ID, ARTICLE_URL)
        .await
        .unwrap();
    let replay = client
        .submit_article_link("account-a", 1, REQUEST_ID, ARTICLE_URL)
        .await
        .unwrap();

    assert_eq!(first, replay);
    assert_eq!(first.state, SubscriptionOperationState::Active);
    assert_eq!(first.source.unwrap().source_id, SOURCE_ID);
    assert_eq!(
        captured.lock().unwrap().as_slice(),
        &[REQUEST_ID, REQUEST_ID]
    );
}

#[tokio::test]
async fn hub_membership_operation_cancel_and_unsubscribe_are_owner_scoped_and_bounded() {
    let server = support::spawn(move |base_url| async move {
        let membership_source = source(&base_url);
        Router::new()
            .route(
                "/v2/me/wechat/subscriptions",
                get(move || {
                    let membership_source = membership_source.clone();
                    async move {
                        Json(json!({
                            "items": [{
                                "source": membership_source,
                                "origin": "user_link",
                                "createdAt": "2026-09-03T01:00:00Z"
                            }],
                            "quota": {"used": 1, "limit": 20}
                        }))
                    }
                }),
            )
            .route(
                "/v2/me/wechat/subscription-operations/{id}",
                get(|| async { StatusCode::NOT_FOUND })
                    .delete(|| async { Json(queued_operation()) }),
            )
            .route(
                "/v2/me/wechat/subscriptions/{id}",
                axum::routing::delete(|headers: HeaderMap| async move {
                    assert_eq!(headers["idempotency-key"], REQUEST_ID);
                    Json(json!({
                        "sourceId": SOURCE_ID,
                        "removed": true,
                        "quota": {"used": 0, "limit": 20}
                    }))
                }),
            )
    })
    .await;
    let client = WechatServerClient::new(&server.base_url)
        .unwrap()
        .with_hub_tokens(Arc::new(RecordingTokens::new()));

    let memberships = client.hub_memberships("account-a", 1).await.unwrap();
    assert_eq!(memberships.items[0].origin, HubSubscriptionOrigin::UserLink);
    assert_eq!(memberships.items[0].source.source_id, SOURCE_ID);
    assert_eq!(
        client
            .subscription_operation("account-b", 2, OPERATION_ID)
            .await
            .unwrap_err(),
        ServerError::NotFound
    );
    assert_eq!(
        client
            .cancel_subscription_operation("account-a", 1, OPERATION_ID)
            .await
            .unwrap()
            .operation_id,
        OPERATION_ID
    );
    assert_eq!(
        client
            .unsubscribe_hub_source("account-a", 1, REQUEST_ID, SOURCE_ID)
            .await
            .unwrap()
            .quota
            .used,
        0
    );
}

#[tokio::test]
async fn hub_notification_poll_and_seen_validate_cursor_event_shape_and_ids() {
    let server = support::spawn(move |base_url| async move {
        let notification_source = source(&base_url);
        Router::new()
            .route(
                "/v2/me/notifications",
                get(move || {
                    let notification_source = notification_source.clone();
                    async move {
                        Json(json!({
                            "items": [{
                                "notificationId": NOTIFICATION_ID,
                                "operationId": OPERATION_ID,
                                "eventType": "subscription_succeeded",
                                "title": "关注成功",
                                "message": "测试公众号已加入订阅",
                                "source": notification_source,
                                "error": null,
                                "createdAt": "2026-09-03T01:00:00Z",
                                "seenAt": null
                            }],
                            "nextCursor": "cursor_abcdefghijkl"
                        }))
                    }
                }),
            )
            .route(
                "/v2/me/notifications/{id}/seen",
                post(|| async {
                    Json(json!({
                        "notificationId": NOTIFICATION_ID,
                        "seenAt": "2026-09-03T01:01:00Z"
                    }))
                }),
            )
    })
    .await;
    let client = WechatServerClient::new(&server.base_url)
        .unwrap()
        .with_hub_tokens(Arc::new(RecordingTokens::new()));

    let page = client
        .notifications("account-a", 9, None, 20)
        .await
        .unwrap();
    assert_eq!(
        page.items[0].event_type,
        HubNotificationEventType::SubscriptionSucceeded
    );
    assert!(page.items[0].seen_at_ms.is_none());
    assert_eq!(page.next_cursor.as_deref(), Some("cursor_abcdefghijkl"));
    assert_eq!(
        client
            .mark_notification_seen("account-a", 9, NOTIFICATION_ID)
            .await
            .unwrap()
            .notification_id,
        NOTIFICATION_ID
    );
}

#[tokio::test]
async fn hub_rejects_quota_and_malformed_private_responses_without_leaking_bodies() {
    let server = support::spawn(move |_| async move {
        Router::new().route(
            "/v2/me/wechat/subscriptions",
            post(|| async {
                (
                    StatusCode::CONFLICT,
                    Json(json!({
                        "error": {
                            "code": "wechat_subscription_quota_exceeded",
                            "message": "已达到自订阅公众号数量上限",
                            "retryable": false
                        },
                        "requestId": REQUEST_ID,
                        "retryAfterSeconds": null
                    })),
                )
            }),
        )
    })
    .await;
    let client = WechatServerClient::new(&server.base_url)
        .unwrap()
        .with_hub_tokens(Arc::new(RecordingTokens::new()));

    assert_eq!(
        client
            .submit_article_link("account-a", 1, REQUEST_ID, ARTICLE_URL)
            .await
            .unwrap_err(),
        ServerError::SubscriptionQuotaExceeded
    );

    let malformed = support::spawn(move |_| async move {
        Router::new().route(
            "/v2/me/wechat/subscriptions",
            post(|| async {
                let mut body = queued_operation();
                body["privateToken"] = json!("JWT-MARKER");
                (StatusCode::ACCEPTED, Json(body))
            }),
        )
    })
    .await;
    let malformed_client = WechatServerClient::new(&malformed.base_url)
        .unwrap()
        .with_hub_tokens(Arc::new(RecordingTokens::new()));
    let error = malformed_client
        .submit_article_link("account-a", 1, REQUEST_ID, ARTICLE_URL)
        .await
        .unwrap_err();
    assert_eq!(error, ServerError::InvalidResponse);
    assert!(!format!("{error:?} {error}").contains("JWT-MARKER"));
}

#[tokio::test]
async fn catalog_sends_both_validators_and_accepts_not_modified() {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let observed = Arc::clone(&requests);
    let server = support::spawn(move |base_url| async move {
        Router::new().route(
            "/api/rss/subscriptions",
            get(move |headers: HeaderMap| {
                let requests = Arc::clone(&requests);
                let base_url = base_url.clone();
                async move {
                    requests.lock().unwrap().push(headers.clone());
                    if headers.contains_key(header::IF_NONE_MATCH) {
                        return StatusCode::NOT_MODIFIED.into_response();
                    }
                    (
                        StatusCode::OK,
                        [
                            (header::ETAG, "\"catalog-v1\""),
                            (header::LAST_MODIFIED, "Thu, 16 Jul 2026 07:10:00 GMT"),
                        ],
                        Json(json!({"success": true, "data": [{
                            "fakeid": "fakeid-1", "nickname": "公众号", "alias": "",
                            "head_img": "", "category_id": null, "category_name": null,
                            "rss_url": format!("{base_url}/api/rss/fakeid-1")
                        }]})),
                    )
                        .into_response()
                }
            }),
        )
    })
    .await;
    let client = WechatServerClient::new(&server.base_url).unwrap();

    assert!(matches!(
        client.catalog().await.unwrap(),
        CatalogFetch::Updated(_)
    ));
    assert_eq!(client.catalog().await.unwrap(), CatalogFetch::NotModified);
    let requests = observed.lock().unwrap();
    assert_eq!(requests[1][header::IF_NONE_MATCH], "\"catalog-v1\"");
    assert_eq!(
        requests[1][header::IF_MODIFIED_SINCE],
        "Thu, 16 Jul 2026 07:10:00 GMT"
    );
}

#[tokio::test]
async fn catalog_reads_only_source_identity_category_and_discovery_url() {
    let server = support::spawn(|base_url| async move {
        let body = include_str!("fixtures/catalog.json").replace("__BASE_URL__", &base_url);
        Router::new().route(
            "/api/rss/subscriptions",
            get(move || async move { (StatusCode::OK, body) }),
        )
    })
    .await;
    let client = WechatServerClient::new(&server.base_url).unwrap();

    let CatalogFetch::Updated(accounts) = client.catalog().await.unwrap() else {
        panic!("expected updated catalog")
    };

    assert_eq!(accounts.len(), 1);
    assert_eq!(accounts[0].fakeid, "MzA3ODMxNTIxMA==");
    assert_eq!(accounts[0].nickname, "太空与网络");
    assert_eq!(accounts[0].alias, "satnetdy");
    assert_eq!(accounts[0].server_category_id, Some(14));
    assert_eq!(
        accounts[0].server_category_name.as_deref(),
        Some("军工航天")
    );
    assert_eq!(
        accounts[0].discovery_url,
        format!("{}/api/rss/MzA3ODMxNTIxMA==", server.base_url)
    );
}

#[tokio::test]
async fn catalog_preserves_a_server_base_path() {
    let server = support::spawn(|base_url| async move {
        let service_base = format!("{base_url}/wechat-v2");
        let body = include_str!("fixtures/catalog.json").replace("__BASE_URL__", &service_base);
        Router::new().nest(
            "/wechat-v2",
            Router::new().route(
                "/api/rss/subscriptions",
                get(move || async move { (StatusCode::OK, body) }),
            ),
        )
    })
    .await;
    let client = WechatServerClient::new(&format!("{}/wechat-v2/", server.base_url)).unwrap();

    let CatalogFetch::Updated(accounts) = client.catalog().await.unwrap() else {
        panic!("expected updated catalog")
    };

    assert_eq!(accounts.len(), 1);
    assert_eq!(
        accounts[0].discovery_url,
        format!("{}/wechat-v2/api/rss/MzA3ODMxNTIxMA==", server.base_url)
    );
}

#[tokio::test]
async fn rss_registry_uses_the_configured_service_prefix() {
    let server = support::spawn(|base_url| async move {
        Router::new().route(
            "/rss-hub-urls.json",
            get(move || async move {
                Json(json!([{
                    "name": "行业来源",
                    "category": "产业",
                    "source_group": "CHINA",
                    "url": format!("{base_url}/rss-hub/source?code=secret")
                }]))
            }),
        )
    })
    .await;
    let client = RssHubClient::new(&format!("{}/rss-hub/", server.base_url)).unwrap();

    let registry = client.registry().await.unwrap();

    assert_eq!(registry.sources.len(), 1);
    assert_eq!(registry.sources[0].name, "行业来源");
}

#[tokio::test]
async fn catalog_rejects_a_discovery_url_from_another_origin() {
    let server = support::spawn(|_| async move {
        Router::new().route(
            "/api/rss/subscriptions",
            get(|| async {
                Json(json!({
                    "success": true,
                    "data": [{
                        "fakeid": "fakeid-1",
                        "nickname": "公众号",
                        "alias": "alias",
                        "head_img": "",
                        "category_id": 1,
                        "category_name": "分类",
                        "rss_url": "https://attacker.example/api/rss/fakeid-1"
                    }]
                }))
            }),
        )
    })
    .await;
    let client = WechatServerClient::new(&server.base_url).unwrap();

    let error = client.catalog().await.unwrap_err();

    assert!(matches!(error, ServerError::InvalidResponse));
}

#[tokio::test]
async fn search_and_server_add_use_the_hidden_source_response_directly() {
    #[derive(Clone, Default)]
    struct Recorder(Arc<Mutex<Vec<Value>>>);

    #[derive(Clone)]
    struct SubscribeState {
        recorder: Recorder,
        rss_url: String,
    }

    async fn search_handler(Query(query): Query<Value>) -> (StatusCode, &'static str) {
        assert_eq!(query.get("query").and_then(Value::as_str), Some("太空"));
        (StatusCode::OK, include_str!("fixtures/search.json"))
    }

    async fn subscribe_handler(
        State(state): State<SubscribeState>,
        Json(body): Json<Value>,
    ) -> Json<Value> {
        state.recorder.0.lock().unwrap().push(body);
        Json(json!({
            "success": true,
            "message": "订阅成功",
            "data": {
                "fakeid": "MzA3ODMxNTIxMA==",
                "nickname": "太空与网络",
                "alias": "satnetdy",
                "head_img": "https://mmbiz.qlogo.cn/example/0",
                "category_id": -1,
                "category_name": "用户新增",
                "rss_url": state.rss_url
            }
        }))
    }

    let recorder = Recorder::default();
    let captured = recorder.clone();
    let server = support::spawn(|base_url| async move {
        let state = SubscribeState {
            recorder,
            rss_url: format!("{base_url}/api/rss/MzA3ODMxNTIxMA=="),
        };
        Router::new()
            .route("/api/public/searchbiz", get(search_handler))
            .route("/api/rss/subscribe", post(subscribe_handler))
            .with_state(state)
    })
    .await;
    let client = WechatServerClient::new(&server.base_url).unwrap();

    let candidates = client.search("太空").await.unwrap();
    let source = client.ensure_source(&candidates[0]).await.unwrap();

    assert_eq!(source.fakeid, candidates[0].fakeid);
    assert_eq!(source.server_category_id, Some(-1));
    assert_eq!(source.server_category_name.as_deref(), Some("用户新增"));
    assert_eq!(
        source.discovery_url,
        format!("{}/api/rss/MzA3ODMxNTIxMA==", server.base_url)
    );
    assert_eq!(
        captured.0.lock().unwrap().as_slice(),
        &[json!({
            "fakeid": "MzA3ODMxNTIxMA==",
            "nickname": "太空与网络",
            "alias": "satnetdy",
            "head_img": "https://mmbiz.qlogo.cn/example/0"
        })]
    );
}

#[tokio::test]
async fn search_uses_the_public_server_route() {
    let server = support::spawn(|_| async move {
        Router::new()
            .route(
                "/api/public/searchbiz",
                get(|| async { (StatusCode::OK, include_str!("fixtures/search.json")) }),
            )
            .route("/api/searchbiz", get(|| async { StatusCode::NOT_FOUND }))
    })
    .await;
    let client = WechatServerClient::new(&server.base_url).unwrap();

    let candidates = client.search("太空").await.unwrap();

    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0].nickname, "太空与网络");
    assert_eq!(candidates[0].source_state, SearchSourceState::Preset);
}

#[tokio::test]
async fn search_rejects_an_unknown_source_state() {
    let server = support::spawn(|_| async move {
        Router::new().route(
            "/api/public/searchbiz",
            get(|| async {
                Json(json!({
                    "success": true,
                    "data": {"list": [{
                        "fakeid": "fakeid", "nickname": "公众号", "alias": "",
                        "round_head_img": "", "source_state": "private"
                    }]}
                }))
            }),
        )
    })
    .await;
    let client = WechatServerClient::new(&server.base_url).unwrap();

    assert_eq!(
        client.search("公众号").await.unwrap_err(),
        ServerError::InvalidResponse
    );
}

#[tokio::test]
async fn rejected_http_status_is_preserved_without_response_body() {
    let server = support::spawn(|_| async move {
        Router::new().route(
            "/api/public/searchbiz",
            get(|| async { (StatusCode::UNAUTHORIZED, "private server session detail") }),
        )
    })
    .await;
    let client = WechatServerClient::new(&server.base_url).unwrap();

    let error = client.search("太空").await.unwrap_err();

    assert_eq!(format!("{error:?}"), "HttpStatus(401)");
    assert!(!format!("{error:?}").contains("session detail"));
}

#[tokio::test]
async fn avatar_bytes_are_read_through_the_catalyst_server_image_route() {
    async fn image_handler(
        Query(query): Query<HashMap<String, String>>,
    ) -> impl axum::response::IntoResponse {
        assert_eq!(
            query.get("url").map(String::as_str),
            Some("https://mmbiz.qlogo.cn/example/0")
        );
        (
            [(header::CONTENT_TYPE, "image/png")],
            vec![0x89, b'P', b'N', b'G'],
        )
    }

    let server =
        support::spawn(|_| async move { Router::new().route("/api/image", get(image_handler)) })
            .await;
    let client = WechatServerClient::new(&server.base_url).unwrap();

    let image = client
        .read_avatar(
            "https://public.catalyst.example/api/image?url=https%3A%2F%2Fmmbiz.qlogo.cn%2Fexample%2F0",
        )
        .await
        .unwrap();

    assert_eq!(image.content_type, "image/png");
    assert_eq!(image.bytes, [0x89, b'P', b'N', b'G']);
}

#[tokio::test]
async fn hub_avatar_bytes_are_read_directly_without_the_legacy_proxy() {
    let server = support::spawn(|_| async move {
        Router::new()
            .route(
                "/avatars/wx-0123456789abcdef.png",
                get(|| async {
                    (
                        [(header::CONTENT_TYPE, "image/png")],
                        vec![0x89, b'P', b'N', b'G'],
                    )
                }),
            )
            .route(
                "/api/image",
                get(|| async { (StatusCode::INTERNAL_SERVER_ERROR, "legacy proxy used") }),
            )
    })
    .await;
    let client = WechatServerClient::new(&server.base_url).unwrap();

    let image = client
        .read_avatar(&format!(
            "{}/avatars/wx-0123456789abcdef.png",
            server.base_url
        ))
        .await
        .unwrap();

    assert_eq!(image.content_type, "image/png");
    assert_eq!(image.bytes, [0x89, b'P', b'N', b'G']);
}

#[tokio::test]
async fn search_candidate_cache_input_is_bounded() {
    let candidates = (0..201)
        .map(|index| {
            json!({
                "fakeid": format!("fakeid-{index}"),
                "nickname": format!("公众号-{index}"),
                "alias": "",
                "round_head_img": ""
            })
        })
        .collect::<Vec<_>>();
    let server = support::spawn(|_| async move {
        Router::new().route(
            "/api/public/searchbiz",
            get(move || {
                let candidates = candidates.clone();
                async move { Json(json!({ "success": true, "data": { "list": candidates } })) }
            }),
        )
    })
    .await;
    let client = WechatServerClient::new(&server.base_url).unwrap();

    assert_eq!(
        client.search("公众号").await.unwrap_err(),
        ServerError::InvalidResponse
    );
}

#[tokio::test]
async fn server_failures_and_invalid_public_http_configuration_are_stable() {
    assert!(matches!(
        WechatServerClient::new("http://example.com"),
        Err(ServerError::InvalidConfiguration)
    ));
    for value in [
        "https://example.com/wechat-v2/../admin",
        "https://example.com/wechat-v2/%2e%2e/admin",
        "https://user@example.com/wechat-v2/",
        "https://example.com/wechat-v2/?query=1",
        "https://example.com/wechat-v2/#fragment",
    ] {
        assert!(matches!(
            WechatServerClient::new(value),
            Err(ServerError::InvalidConfiguration)
        ));
    }
    let server = support::spawn(|_| async move {
        Router::new().route(
            "/api/public/searchbiz",
            get(|| async {
                Json(json!({
                    "success": false,
                    "data": null,
                    "error": "服务器内部登录态详情不得向客户端透传"
                }))
            }),
        )
    })
    .await;
    let client = WechatServerClient::new(&server.base_url).unwrap();

    let error = client.search("测试").await.unwrap_err();

    assert!(matches!(error, ServerError::Rejected));
    assert!(!format!("{error:?}").contains("登录态详情"));
}

#[tokio::test]
async fn oversized_and_malformed_json_responses_fail_closed() {
    let oversized = "x".repeat(2 * 1024 * 1024 + 1);
    let large_server = support::spawn(|_| async move {
        Router::new().route(
            "/api/rss/subscriptions",
            get(move || async move { (StatusCode::OK, oversized) }),
        )
    })
    .await;
    let client = WechatServerClient::new(&large_server.base_url).unwrap();
    assert!(matches!(
        client.catalog().await,
        Err(ServerError::ResponseTooLarge)
    ));

    let malformed_server = support::spawn(|_| async move {
        Router::new().route(
            "/api/rss/subscriptions",
            get(|| async { (StatusCode::OK, "not-json") }),
        )
    })
    .await;
    let client = WechatServerClient::new(&malformed_server.base_url).unwrap();
    assert!(matches!(
        client.catalog().await,
        Err(ServerError::InvalidResponse)
    ));
}

#[test]
fn search_candidate_debug_contains_no_hidden_server_state() {
    let candidate = SearchCandidate {
        fakeid: "fakeid".into(),
        nickname: "公众号".into(),
        alias: "alias".into(),
        avatar_url: "https://mmbiz.qlogo.cn/example/0".into(),
        source_state: SearchSourceState::Preset,
    };
    assert!(format!("{candidate:?}").contains("公众号"));
}

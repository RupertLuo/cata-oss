use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Response, StatusCode};
use axum::routing::get;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use super::{RssHubClient, source_id_from_url};
use crate::rss::{RssError, RssRegistrySource, RssSourceGroup};

use crate::rss::{RssFeedFailure, RssFeedFetch, RssHttpValidators};

struct RegistryServer {
    base_url: String,
    task: tokio::task::JoinHandle<()>,
}

impl RegistryServer {
    async fn json(build: impl FnOnce(&str) -> Value) -> Self {
        Self::json_at("/rss-hub", build).await
    }

    async fn json_at(prefix: &str, build: impl FnOnce(&str) -> Value) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let base_url = format!("http://{address}{prefix}/");
        let body = serde_json::to_vec(&build(&base_url)).unwrap();
        Self::bytes(listener, base_url, prefix, body).await
    }

    async fn raw(body: Vec<u8>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let prefix = "/rss-hub";
        let base_url = format!("http://{address}{prefix}/");
        Self::bytes(listener, base_url, prefix, body).await
    }

    async fn bytes(listener: TcpListener, base_url: String, prefix: &str, body: Vec<u8>) -> Self {
        let body = Arc::new(body);
        let registry_path = format!("{prefix}-urls.json");
        let application = Router::new().route(
            &registry_path,
            get(move || {
                let body = Arc::clone(&body);
                async move {
                    Response::builder()
                        .status(StatusCode::OK)
                        .header("content-type", "application/json")
                        .body(Body::from(body.as_ref().clone()))
                        .unwrap()
                }
            }),
        );
        let task = tokio::spawn(async move {
            axum::serve(listener, application).await.unwrap();
        });
        Self { base_url, task }
    }

    fn base_url(&self) -> &str {
        &self.base_url
    }

    fn feed_url(base_url: &str, path: &str, code: &str) -> String {
        let origin = reqwest::Url::parse(base_url)
            .unwrap()
            .origin()
            .ascii_serialization();
        let prefix = reqwest::Url::parse(base_url).unwrap().path().to_owned();
        format!("{origin}{prefix}{path}?code={code}")
    }
}

impl Drop for RegistryServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[derive(Clone)]
struct FeedResponse {
    status: StatusCode,
    headers: Vec<(&'static str, String)>,
    body: Arc<Vec<u8>>,
}

struct FeedServer {
    base_url: String,
    captured: Arc<std::sync::Mutex<Option<(axum::http::HeaderMap, axum::http::Uri)>>>,
    task: tokio::task::JoinHandle<()>,
}

impl FeedServer {
    async fn new(status: StatusCode, headers: Vec<(&'static str, String)>, body: Vec<u8>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let base_url = format!("http://{address}/rss-hub/");
        let captured = Arc::new(std::sync::Mutex::new(None));
        let response = FeedResponse {
            status,
            headers,
            body: Arc::new(body),
        };
        Self::serve(listener, base_url, captured, response).await
    }

    async fn streaming(body: Vec<u8>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let base_url = format!("http://{address}/rss-hub/");
        let captured = Arc::new(std::sync::Mutex::new(None));
        let task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0_u8; 4 * 1024];
            let request_bytes = socket.read(&mut request).await.unwrap();
            assert!(request_bytes > 0);
            socket.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/xml; charset=utf-8\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n").await.unwrap();
            for chunk in body.chunks(64 * 1024) {
                socket
                    .write_all(format!("{:x}\r\n", chunk.len()).as_bytes())
                    .await
                    .unwrap();
                socket.write_all(chunk).await.unwrap();
                socket.write_all(b"\r\n").await.unwrap();
            }
            socket.write_all(b"0\r\n\r\n").await.unwrap();
            socket.shutdown().await.unwrap();
        });
        Self {
            base_url,
            captured,
            task,
        }
    }

    async fn serve(
        listener: TcpListener,
        base_url: String,
        captured: Arc<std::sync::Mutex<Option<(axum::http::HeaderMap, axum::http::Uri)>>>,
        response: FeedResponse,
    ) -> Self {
        let captured_for_route = Arc::clone(&captured);
        let application = Router::new().route(
            "/rss-hub/feed",
            get(
                move |headers: axum::http::HeaderMap, uri: axum::http::Uri| {
                    let captured = Arc::clone(&captured_for_route);
                    let response = response.clone();
                    async move {
                        *captured.lock().unwrap() = Some((headers, uri));
                        let mut builder = Response::builder().status(response.status);
                        for (name, value) in response.headers {
                            builder = builder.header(name, value);
                        }
                        builder
                            .body(Body::from(response.body.as_ref().clone()))
                            .unwrap()
                    }
                },
            ),
        );
        let task = tokio::spawn(async move {
            axum::serve(listener, application).await.unwrap();
        });
        Self {
            base_url,
            captured,
            task,
        }
    }

    fn client(&self) -> RssHubClient {
        RssHubClient::new(&self.base_url).unwrap()
    }

    fn source(&self) -> RssRegistrySource {
        let feed_url = RegistryServer::feed_url(&self.base_url, "feed", "secret");
        let trusted_base_url = reqwest::Url::parse(&self.base_url).unwrap();
        let feed_url = reqwest::Url::parse(&feed_url).unwrap();
        RssRegistrySource {
            source_id: source_id_from_url(&trusted_base_url, &feed_url),
            name: "来源".into(),
            category: "宏观".into(),
            source_group: RssSourceGroup::China,
            sort_order: 0,
            feed_url,
        }
    }

    fn request(&self) -> (axum::http::HeaderMap, axum::http::Uri) {
        self.captured.lock().unwrap().clone().unwrap()
    }
}

impl Drop for FeedServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn valid_feed() -> Vec<u8> {
    r#"<?xml version="1.0"?><rss version="2.0"><channel>
        <title>行业信息</title><link>https://rss.example/</link><description>测试</description>
        <item><title>文章</title><link>https://news.example/1#fragment</link></item>
        </channel></rss>"#
        .as_bytes()
        .to_vec()
}

fn failure(
    code: &'static str,
    retry_after_ms: Option<i64>,
    refresh_registry: bool,
) -> RssFeedFailure {
    RssFeedFailure {
        code,
        retry_after_ms,
        refresh_registry,
    }
}

#[tokio::test]
async fn feed_uses_etag_and_limit_then_preserves_304_validators() {
    let server = FeedServer::new(StatusCode::NOT_MODIFIED, vec![], vec![]).await;
    let validators = RssHttpValidators {
        etag: Some("\"v1\"".into()),
        last_modified: Some("Sun, 19 Jul 2026 00:00:00 GMT".into()),
    };
    let fetched = server
        .client()
        .feed(&server.source(), &validators)
        .await
        .unwrap();
    let (headers, uri) = server.request();
    assert_eq!(headers[reqwest::header::IF_NONE_MATCH], "\"v1\"");
    assert!(!headers.contains_key(reqwest::header::IF_MODIFIED_SINCE));
    let query = uri.query().unwrap();
    assert!(query.contains("code=secret"));
    assert!(query.contains("limit=100"));
    assert_eq!(fetched, RssFeedFetch::NotModified { validators });
}

#[tokio::test]
async fn feed_falls_back_to_if_modified_since_without_etag() {
    let server = FeedServer::new(
        StatusCode::NOT_MODIFIED,
        vec![("etag", "\"v2\"".into())],
        vec![],
    )
    .await;
    let fetched = server
        .client()
        .feed(
            &server.source(),
            &RssHttpValidators {
                etag: None,
                last_modified: Some("old-date".into()),
            },
        )
        .await
        .unwrap();
    let (headers, _) = server.request();
    assert_eq!(headers[reqwest::header::IF_MODIFIED_SINCE], "old-date");
    assert_eq!(
        fetched,
        RssFeedFetch::NotModified {
            validators: RssHttpValidators {
                etag: Some("\"v2\"".into()),
                last_modified: Some("old-date".into()),
            }
        }
    );
}

#[tokio::test]
async fn feed_rejects_redirects_and_classifies_auth_and_missing_sources() {
    let cases = [
        (StatusCode::FOUND, failure("http_redirect", None, false)),
        (StatusCode::UNAUTHORIZED, failure("feed_auth", None, true)),
        (StatusCode::FORBIDDEN, failure("feed_auth", None, true)),
        (StatusCode::NOT_FOUND, failure("feed_not_found", None, true)),
    ];
    for (status, expected) in cases {
        let headers = if status == StatusCode::FOUND {
            vec![("location", "https://evil.example/".into())]
        } else {
            Vec::new()
        };
        let server = FeedServer::new(status, headers, vec![]).await;
        assert_eq!(
            server
                .client()
                .feed(&server.source(), &RssHttpValidators::default())
                .await
                .unwrap_err(),
            expected
        );
    }
}

#[tokio::test]
async fn feed_honors_retry_after_for_rate_limit_and_unavailable() {
    for status in [
        StatusCode::TOO_MANY_REQUESTS,
        StatusCode::SERVICE_UNAVAILABLE,
    ] {
        let server = FeedServer::new(status, vec![("retry-after", "120".into())], vec![]).await;
        assert_eq!(
            server
                .client()
                .feed(&server.source(), &RssHttpValidators::default())
                .await
                .unwrap_err(),
            failure("feed_retry_after", Some(120_000), false)
        );
    }
}

#[tokio::test]
async fn feed_requires_xml_content_type_and_bounds_declared_and_streamed_bodies() {
    for content_type in [None, Some("application/json")] {
        let headers = content_type
            .map(|value| vec![("content-type", value.into())])
            .unwrap_or_default();
        let server = FeedServer::new(StatusCode::OK, headers, valid_feed()).await;
        assert_eq!(
            server
                .client()
                .feed(&server.source(), &RssHttpValidators::default())
                .await
                .unwrap_err(),
            failure("feed_invalid", None, false)
        );
    }

    let server = FeedServer::new(
        StatusCode::OK,
        vec![
            ("content-type", "application/rss+xml".into()),
            ("content-length", (4 * 1024 * 1024 + 1).to_string()),
        ],
        vec![b'x'; 4 * 1024 * 1024 + 1],
    )
    .await;
    assert_eq!(
        server
            .client()
            .feed(&server.source(), &RssHttpValidators::default())
            .await
            .unwrap_err(),
        failure("feed_too_large", None, false)
    );

    let server = FeedServer::streaming(vec![b'x'; 4 * 1024 * 1024 + 1]).await;
    assert_eq!(
        server
            .client()
            .feed(&server.source(), &RssHttpValidators::default())
            .await
            .unwrap_err(),
        failure("feed_too_large", None, false)
    );
}

#[tokio::test]
async fn feed_parses_valid_rss_and_returns_response_validators() {
    let server = FeedServer::new(
        StatusCode::OK,
        vec![
            ("content-type", "application/rss+xml; charset=utf-8".into()),
            ("etag", "\"v2\"".into()),
        ],
        valid_feed(),
    )
    .await;
    let fetched = server
        .client()
        .feed(&server.source(), &RssHttpValidators::default())
        .await
        .unwrap();
    let RssFeedFetch::Updated { validators, items } = fetched else {
        panic!("expected updated feed");
    };
    assert_eq!(validators.etag.as_deref(), Some("\"v2\""));
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].original_url, "https://news.example/1");
}

async fn assert_invalid_registry(build: impl FnOnce(&str) -> Value) {
    let server = RegistryServer::json(build).await;
    let client = RssHubClient::new(server.base_url()).unwrap();
    assert_eq!(
        client.registry().await.unwrap_err(),
        RssError::InvalidRegistry
    );
}

fn entry(base_url: &str, name: &str, category: &str, path: &str) -> Value {
    json!({
        "name": name,
        "category": category,
        "source_group": "CHINA",
        "url": RegistryServer::feed_url(base_url, path, "secret"),
    })
}

#[tokio::test]
async fn registry_accepts_supported_source_group_and_additive_metadata() {
    let server = RegistryServer::json(|base_url| {
        let mut value = entry(base_url, "来源甲", "宏观", "a");
        value["source_note"] = json!("ignored additive metadata");
        json!([value])
    })
    .await;

    let registry = RssHubClient::new(server.base_url())
        .unwrap()
        .registry()
        .await
        .unwrap();

    assert_eq!(registry.sources.len(), 1);
    assert_eq!(registry.sources[0].source_group, RssSourceGroup::China);
}

#[tokio::test]
async fn registry_rejects_unknown_source_group() {
    let server = RegistryServer::json(|base_url| {
        let mut value = entry(base_url, "来源甲", "宏观", "a");
        value["source_group"] = json!("MARS");
        json!([value])
    })
    .await;

    assert_eq!(
        RssHubClient::new(server.base_url())
            .unwrap()
            .registry()
            .await
            .unwrap_err(),
        RssError::InvalidRegistry,
    );
}

#[tokio::test]
async fn registry_accepts_valid_entries_in_server_order_and_redacts_urls() {
    let server = RegistryServer::json(|base_url| {
        json!([
            entry(base_url, "来源甲", "宏观", "macro/a"),
            entry(base_url, "来源乙", "产业", "industry/b"),
        ])
    })
    .await;
    let registry = RssHubClient::new(server.base_url())
        .unwrap()
        .registry()
        .await
        .unwrap();

    assert_eq!(registry.sources.len(), 2);
    assert_eq!(registry.sources[0].name, "来源甲");
    assert_eq!(registry.sources[0].sort_order, 0);
    assert_eq!(registry.sources[1].sort_order, 1);
    let debug = format!("{:?}", registry.sources[0]);
    assert!(debug.contains("[redacted]"));
    assert!(!debug.contains("secret"));
}

#[tokio::test]
async fn registry_keeps_source_ids_stable_across_service_prefixes() {
    let legacy = RegistryServer::json_at("/rsshub-v2", |base_url| {
        json!([entry(base_url, "来源", "宏观", "macro/a")])
    })
    .await;
    let current = RegistryServer::json_at("/rss-hub", |base_url| {
        json!([entry(base_url, "来源", "宏观", "macro/a")])
    })
    .await;

    let legacy = RssHubClient::new(legacy.base_url())
        .unwrap()
        .registry()
        .await
        .unwrap();
    let current = RssHubClient::new(current.base_url())
        .unwrap()
        .registry()
        .await
        .unwrap();
    let persisted_legacy_id = hex::encode(<sha2::Sha256 as sha2::Digest>::digest(
        b"/rsshub-v2/macro/a",
    ));
    assert_eq!(legacy.sources[0].source_id, persisted_legacy_id);
    assert_eq!(legacy.sources[0].source_id, current.sources[0].source_id);
}

#[tokio::test]
async fn registry_rejects_one_invalid_record_without_returning_a_partial_snapshot() {
    let server = RegistryServer::json(|base_url| {
            json!([
                entry(base_url, "合法来源", "宏观", "a"),
                {"name":"越权来源","category":"宏观","source_group":"CHINA","url":"https://evil.example/rsshub-v2/a?code=secret"},
            ])
        })
        .await;
    let client = RssHubClient::new(server.base_url()).unwrap();
    assert_eq!(
        client.registry().await.unwrap_err(),
        RssError::InvalidRegistry
    );
}

#[test]
fn source_id_ignores_query_and_fragment_but_changes_with_path() {
    let base = reqwest::Url::parse("https://rss.example/rsshub-v2/").unwrap();
    let first = reqwest::Url::parse("https://rss.example/rsshub-v2/a?code=one#x").unwrap();
    let rotated = reqwest::Url::parse("https://rss.example/rsshub-v2/a?code=two").unwrap();
    let other = reqwest::Url::parse("https://rss.example/rsshub-v2/b?code=one").unwrap();
    assert_eq!(
        source_id_from_url(&base, &first),
        source_id_from_url(&base, &rotated)
    );
    assert_ne!(
        source_id_from_url(&base, &first),
        source_id_from_url(&base, &other)
    );
}

#[tokio::test]
async fn registry_rejects_invalid_root_and_entry_shapes() {
    assert_invalid_registry(|_| json!({"sources": []})).await;
    assert_invalid_registry(|_| json!([{"name":"来源","category":"宏观","source_group":"CHINA"}]))
        .await;
    assert_invalid_registry(|base_url| {
        let mut value = entry(base_url, "来源", "宏观", "a");
        value.as_object_mut().unwrap().remove("source_group");
        json!([value])
    })
    .await;
}

#[tokio::test]
async fn registry_enforces_text_and_url_size_limits() {
    assert_invalid_registry(|base_url| json!([entry(base_url, "   ", "宏观", "a")])).await;
    assert_invalid_registry(|base_url| json!([entry(base_url, "来源", "\n", "a")])).await;
    assert_invalid_registry(|base_url| json!([entry(base_url, &"名".repeat(501), "宏观", "a")]))
        .await;
    assert_invalid_registry(|base_url| json!([entry(base_url, "来源", &"类".repeat(501), "a")]))
        .await;
    assert_invalid_registry(|base_url| {
        let long_path = "a".repeat(8_192);
        json!([entry(base_url, "来源", "宏观", &long_path)])
    })
    .await;

    let server = RegistryServer::json(|base_url| {
        let mut value = entry(base_url, &"名".repeat(500), &"类".repeat(500), "a");
        value["url"] = json!(RegistryServer::feed_url(base_url, "a", &"x".repeat(512)));
        json!([value])
    })
    .await;
    assert_eq!(
        RssHubClient::new(server.base_url())
            .unwrap()
            .registry()
            .await
            .unwrap()
            .sources
            .len(),
        1
    );
}

#[tokio::test]
async fn registry_rejects_duplicate_normalized_paths() {
    assert_invalid_registry(|base_url| {
        json!([
            entry(base_url, "来源甲", "宏观", "group/../a"),
            entry(base_url, "来源乙", "宏观", "a"),
        ])
    })
    .await;
}

#[tokio::test]
async fn registry_accepts_duplicate_names_for_distinct_paths() {
    let server = RegistryServer::json(|base_url| {
        json!([
            entry(base_url, "同名来源", "宏观", "a"),
            entry(base_url, " 同名来源 ", "产业", "b"),
        ])
    })
    .await;
    let registry = RssHubClient::new(server.base_url())
        .unwrap()
        .registry()
        .await
        .unwrap();
    assert_eq!(registry.sources.len(), 2);
    assert_eq!(registry.sources[0].name, "同名来源");
    assert_eq!(registry.sources[1].name, "同名来源");
    assert_ne!(registry.sources[0].source_id, registry.sources[1].source_id);
}

#[tokio::test]
async fn registry_rejects_untrusted_feed_urls() {
    let invalid_urls = [
        "http://rss.example/rsshub-v2/a?code=secret",
        "https://evil.example/rsshub-v2/a?code=secret",
        "https://evil.example/not-rsshub/a?code=secret",
    ];
    for invalid_url in invalid_urls {
        assert_invalid_registry(
            |_| json!([{"name":"来源","category":"宏观","source_group":"CHINA","url":invalid_url}]),
        )
        .await;
    }

    assert_invalid_registry(|base_url| {
            let origin = reqwest::Url::parse(base_url).unwrap().origin().ascii_serialization();
            json!([{"name":"来源","category":"宏观","source_group":"CHINA","url":format!("http://user@{}/rsshub-v2/a?code=secret", origin.trim_start_matches("http://"))}])
        })
        .await;
    assert_invalid_registry(|base_url| {
        let url = format!(
            "{}#fragment",
            RegistryServer::feed_url(base_url, "a", "secret")
        );
        json!([{"name":"来源","category":"宏观","source_group":"CHINA","url":url}])
    })
    .await;
    assert_invalid_registry(|base_url| {
        let origin = reqwest::Url::parse(base_url)
            .unwrap()
            .origin()
            .ascii_serialization();
        json!([{"name":"来源","category":"宏观","source_group":"CHINA","url":format!("{origin}/other/a?code=secret")}])
    })
    .await;
}

#[tokio::test]
async fn registry_requires_exactly_one_bounded_nonempty_code_query() {
    let query_values = [
        "",
        "?code=",
        "?other=secret",
        "?code=secret&other=value",
        "?code=one&code=two",
    ];
    for query in query_values {
        assert_invalid_registry(|base_url| {
            let origin = reqwest::Url::parse(base_url)
                .unwrap()
                .origin()
                .ascii_serialization();
            json!([{"name":"来源","category":"宏观","source_group":"CHINA","url":format!("{origin}/rsshub-v2/a{query}")}])
        })
        .await;
    }
    assert_invalid_registry(|base_url| {
        let url = RegistryServer::feed_url(base_url, "a", &"x".repeat(513));
        json!([{"name":"来源","category":"宏观","source_group":"CHINA","url":url}])
    })
    .await;
}

#[tokio::test]
async fn registry_enforces_body_and_source_count_limits() {
    let mut oversized_body = b"[]".to_vec();
    oversized_body.resize(4 * 1024 * 1024 + 1, b' ');
    let server = RegistryServer::raw(oversized_body).await;
    assert_eq!(
        RssHubClient::new(server.base_url())
            .unwrap()
            .registry()
            .await
            .unwrap_err(),
        RssError::ResponseTooLarge
    );

    assert_invalid_registry(|base_url| {
        Value::Array(
            (0..=10_000)
                .map(|index| {
                    entry(
                        base_url,
                        &format!("来源{index}"),
                        "宏观",
                        &index.to_string(),
                    )
                })
                .collect(),
        )
    })
    .await;
}

#[test]
fn client_rejects_unsafe_base_urls() {
    for value in [
        "http://rss.example/rss-hub/",
        "https://user@rss.example/rss-hub/",
        "https://rss.example/rss-hub/?code=x",
        "https://rss.example/rss-hub/#fragment",
        "https://rss.example/",
    ] {
        assert_eq!(
            RssHubClient::new(value).unwrap_err(),
            RssError::InvalidConfiguration
        );
    }
}

#[test]
fn registry_source_debug_never_exposes_feed_url() {
    let source = RssRegistrySource {
        source_id: "source".into(),
        name: "来源".into(),
        category: "宏观".into(),
        source_group: RssSourceGroup::China,
        sort_order: 0,
        feed_url: reqwest::Url::parse("https://rss.example/rsshub-v2/a?code=secret").unwrap(),
    };
    let debug = format!("{source:?}");
    assert!(debug.contains("[redacted]"));
    assert!(!debug.contains("rss.example"));
    assert!(!debug.contains("secret"));
}

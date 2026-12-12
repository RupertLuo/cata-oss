mod support;

use std::collections::HashMap;
use std::fs;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use axum::routing::get;
use axum::{Json, Router};
use catalyst_selected_channel::wechat::{
    ArticleQuery, ArticleTransport, ArticleTransportError, DownloadState, HttpResource,
    ParseStatus, WechatServerClient,
};
use rusqlite::{Connection, params};
use serde_json::json;
use support::account_scoped::{PRODUCT_ACCOUNT_ID, WechatService};
use tempfile::tempdir;

type ResponseMap = HashMap<String, Result<HttpResource, ArticleTransportError>>;

#[derive(Clone, Default)]
struct FakeTransport {
    responses: Arc<Mutex<ResponseMap>>,
}

impl FakeTransport {
    fn insert(&self, url: &str, resource: HttpResource) {
        self.responses
            .lock()
            .unwrap()
            .insert(url.into(), Ok(resource));
    }

    fn fail(&self, url: &str) {
        self.responses
            .lock()
            .unwrap()
            .insert(url.into(), Err(ArticleTransportError::RequestFailed));
    }
}

impl ArticleTransport for FakeTransport {
    fn fetch(
        &self,
        url: reqwest::Url,
        maximum_bytes: usize,
    ) -> Pin<Box<dyn Future<Output = Result<HttpResource, ArticleTransportError>> + Send>> {
        let response = self
            .responses
            .lock()
            .unwrap()
            .get(url.as_str())
            .cloned()
            .unwrap_or(Err(ArticleTransportError::RequestFailed));
        Box::pin(async move {
            let resource = response?;
            if resource.body.len() > maximum_bytes {
                return Err(ArticleTransportError::ResponseTooLarge);
            }
            Ok(resource)
        })
    }
}

#[tokio::test]
async fn metadata_retry_updates_the_list_without_creating_downloaded_content() {
    let (_directory, root, service, transport, article_id) =
        service_with_pending_article("https://mp.weixin.qq.com/s/metadata-only").await;
    transport.insert(
        "https://mp.weixin.qq.com/s/metadata-only",
        html_resource(include_str!("fixtures/wechat_article.html")),
    );

    let article = service.retry_metadata(article_id.clone()).await.unwrap();

    assert_eq!(article.parse_status, ParseStatus::Ready);
    assert_eq!(article.title.as_deref(), Some("测试微信文章"));
    assert_eq!(article.download_state, DownloadState::NotDownloaded);
    assert!(!root.join("content").join(article_id).exists());
}

#[tokio::test]
async fn explicit_download_writes_one_sanitized_self_contained_html_file() {
    let original = "https://mp.weixin.qq.com/s/download-this";
    let asset = "https://mmbiz.qpic.cn/mmbiz_jpg/example/640?wx_fmt=jpeg";
    let (_directory, root, service, transport, article_id) =
        service_with_pending_article(original).await;
    transport.insert(
        original,
        html_resource(include_str!("fixtures/wechat_article_malicious.html")),
    );
    transport.insert(
        asset,
        HttpResource {
            body: vec![0xff, 0xd8, 0xff, 0xd9],
            content_type: Some("image/jpeg".into()),
        },
    );

    let article = service.download_article(article_id.clone()).await.unwrap();

    assert_eq!(article.download_state, DownloadState::Downloaded);
    let article_root = root.join("content").join(&article_id);
    let html = fs::read_to_string(article_root.join("article.html")).unwrap();
    assert!(html.contains("安全正文"));
    assert!(html.contains("id=\"js_content\""));
    assert!(html.contains("style=\"color:red\""));
    assert!(!html.contains("background-image"));
    assert!(!html.contains("image-set"));
    assert!(html.contains("data:image/jpeg;base64,/9j/2Q=="));
    for forbidden in [
        "<script",
        "<iframe",
        "<form",
        "onclick",
        "onerror",
        "attacker.example",
        "mmbiz.qpic.cn",
    ] {
        assert!(
            !html.contains(forbidden),
            "unsafe HTML retained {forbidden}"
        );
    }
    assert!(!article_root.join("article.md").exists());
    assert!(!article_root.join("assets").exists());
    let local = service.read_content(&article_id).unwrap();
    assert_eq!(local.html, html);
    assert_eq!(
        service
            .list_articles(&ArticleQuery {
                category_id: Some("wechat-uncategorized".into()),
                account_id: Some("account-download".into()),
                download_state: Some(DownloadState::Downloaded),
                sort: Default::default(),
                offset: 0,
                limit: 10,
            })
            .unwrap()
            .data
            .len(),
        1
    );
    assert!(
        service
            .list_articles(&ArticleQuery {
                category_id: None,
                account_id: None,
                download_state: Some(DownloadState::NotDownloaded),
                sort: Default::default(),
                offset: 0,
                limit: 10,
            })
            .unwrap()
            .data
            .is_empty()
    );
}

#[tokio::test]
async fn explicit_download_preserves_safe_wechat_layout_without_remote_dependencies() {
    let original = "https://mp.weixin.qq.com/s/formatted-download";
    let asset = "https://mmbiz.qpic.cn/mmbiz_png/example/640?wx_fmt=png";
    let (_directory, root, service, transport, article_id) =
        service_with_pending_article(original).await;
    transport.insert(
        original,
        html_resource(include_str!("fixtures/wechat_article.html")),
    );
    transport.insert(
        asset,
        HttpResource {
            body: vec![0x89, b'P', b'N', b'G'],
            content_type: Some("image/png".into()),
        },
    );

    let article = service.download_article(article_id.clone()).await.unwrap();

    assert_eq!(article.summary.as_deref(), Some("这是文章摘要"));
    assert_eq!(article.author_name.as_deref(), Some("测试作者"));
    assert_eq!(article.published_at_ms, Some(1_783_861_260_000));
    assert_eq!(article.source_biz.as_deref(), Some("MzA_TEST_BIZ"));
    assert!(article.metadata_parsed_at_ms.is_some());

    let article_root = root.join("content").join(article_id);
    assert_eq!(
        fs::read_dir(&article_root).unwrap().count(),
        1,
        "download must remain one self-contained HTML file"
    );
    let html = fs::read_to_string(article_root.join("article.html")).unwrap();
    assert!(html.contains("max-width: 640px"));
    assert!(html.contains("text-align: center"));
    assert!(html.contains("font-size: 24px"));
    assert!(html.contains("line-height: 2"));
    assert!(html.contains("visibility: hidden;opacity: 0"));
    assert!(
        html.contains("#js_content>:first-child{visibility:visible!important;opacity:1!important}")
    );
    assert!(html.contains("data:image/png;base64,iVBORw=="));
    assert!(!html.contains("mmbiz.qpic.cn"));
    assert!(!article_root.join("article.md").exists());
    assert!(!article_root.join("assets").exists());
}

#[tokio::test]
async fn failed_asset_download_leaves_no_partial_directory_or_downloaded_state() {
    let original = "https://mp.weixin.qq.com/s/failing-download";
    let asset = "https://mmbiz.qpic.cn/mmbiz_png/example/640?wx_fmt=png";
    let (_directory, root, service, transport, article_id) =
        service_with_pending_article(original).await;
    transport.insert(
        original,
        html_resource(include_str!("fixtures/wechat_article.html")),
    );
    transport.fail(asset);

    assert!(service.download_article(article_id.clone()).await.is_err());

    let article = service
        .list_articles(&ArticleQuery {
            category_id: None,
            account_id: None,
            download_state: None,
            sort: Default::default(),
            offset: 0,
            limit: 10,
        })
        .unwrap()
        .data
        .remove(0);
    assert_eq!(article.download_state, DownloadState::NotDownloaded);
    assert!(!root.join("content").join(article_id).exists());
    let staging = root.join("content/.staging");
    assert!(!staging.exists() || fs::read_dir(staging).unwrap().next().is_none());
}

#[tokio::test]
async fn failed_redownload_preserves_the_previous_complete_snapshot() {
    let original = "https://mp.weixin.qq.com/s/redownload";
    let first_asset = "https://mmbiz.qpic.cn/mmbiz_png/example/640?wx_fmt=png";
    let failing_asset = "https://mmbiz.qpic.cn/mmbiz_jpg/example/640?wx_fmt=jpeg";
    let (_directory, root, service, transport, article_id) =
        service_with_pending_article(original).await;
    transport.insert(
        original,
        html_resource(include_str!("fixtures/wechat_article.html")),
    );
    transport.insert(
        first_asset,
        HttpResource {
            body: vec![0x89, b'P', b'N', b'G'],
            content_type: Some("image/png".into()),
        },
    );
    service.download_article(article_id.clone()).await.unwrap();
    let article_root = root.join("content").join(&article_id);
    let original_snapshot = fs::read_to_string(article_root.join("article.html")).unwrap();

    transport.insert(
        original,
        html_resource(include_str!("fixtures/wechat_article_malicious.html")),
    );
    transport.fail(failing_asset);

    assert!(service.download_article(article_id).await.is_err());
    assert_eq!(
        fs::read_to_string(article_root.join("article.html")).unwrap(),
        original_snapshot
    );
    assert!(!article_root.join("assets").exists());
    assert!(original_snapshot.contains("data:image/png;base64,iVBORw=="));
    assert_eq!(
        service
            .list_articles(&ArticleQuery {
                category_id: None,
                account_id: None,
                download_state: None,
                sort: Default::default(),
                offset: 0,
                limit: 10,
            })
            .unwrap()
            .data[0]
            .download_state,
        DownloadState::Downloaded
    );
}

async fn service_with_pending_article(
    original_url: &str,
) -> (
    tempfile::TempDir,
    std::path::PathBuf,
    WechatService,
    FakeTransport,
    String,
) {
    let server = support::spawn(|_| async move {
        Router::new().route(
            "/api/rss/subscriptions",
            get(|| async { Json(json!({"success": true, "data": []})) }),
        )
    })
    .await;
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    let transport = FakeTransport::default();
    let service = WechatService::open_with_article_transport(
        &root,
        WechatServerClient::new(&server.base_url).unwrap(),
        Arc::new(transport.clone()),
    )
    .unwrap();
    let account_id = "account-download";
    let article_id = "article-download".to_string();
    let connection = Connection::open(root.join("wechat-v1.sqlite3")).unwrap();
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .unwrap();
    connection
        .execute(
            "INSERT INTO wechat_accounts (
                product_account_id, account_id, fakeid, nickname, alias, avatar_url, local_category_id,
                category_assignment, subscribed, server_present, created_at_ms, updated_at_ms
             ) VALUES (?1, ?2, 'fakeid-download', '公众号', '', '', 'wechat-uncategorized',
                       'user', 1, 0, 1, 1)",
            params![PRODUCT_ACCOUNT_ID, account_id],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO wechat_articles (
                product_account_id, article_id, account_id, original_url, discovered_at_ms,
                parse_status, download_state, created_at_ms, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, 1, 'pending', 'not_downloaded', 1, 1)",
            params![PRODUCT_ACCOUNT_ID, article_id, account_id, original_url],
        )
        .unwrap();
    (directory, root, service, transport, article_id)
}

fn html_resource(html: &str) -> HttpResource {
    HttpResource {
        body: html.as_bytes().to_vec(),
        content_type: Some("text/html; charset=utf-8".into()),
    }
}

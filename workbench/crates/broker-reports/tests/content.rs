use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::{
    Json, Router,
    body::Body,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use bytes::Bytes;
use catalyst_broker_reports::{
    BrokerReportDownload, BrokerReportService, ContentError, ReportHubClient, ServiceError,
    SessionToken, SessionTokenFuture, SessionTokenProvider,
};
use futures_util::StreamExt;
use reqwest::Url;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

const ACCOUNT: &str = "account-a";

const ID: &str = "rh_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const VERSION_1: &str = "cv_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const VERSION_2: &str = "cv_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PDF_1: &[u8] = b"%PDF-old";
const PDF_2: &[u8] = b"%PDF-new";

#[derive(Clone)]
struct FakeSessionProvider;

impl SessionTokenProvider for FakeSessionProvider {
    fn session_token(&self) -> SessionTokenFuture {
        Box::pin(async { SessionToken::new(Zeroizing::new("existing-session-token".to_owned())) })
    }
}

#[derive(Clone)]
struct FixtureState {
    version: Arc<AtomicUsize>,
    full_requests: Arc<AtomicUsize>,
    reject_ranges: Arc<AtomicUsize>,
    integrity_failure: Arc<AtomicUsize>,
    truncate_body: Arc<AtomicUsize>,
    ranges: Arc<Mutex<Vec<String>>>,
}

impl FixtureState {
    fn new() -> Self {
        Self {
            version: Arc::new(AtomicUsize::new(1)),
            full_requests: Arc::new(AtomicUsize::new(0)),
            reject_ranges: Arc::new(AtomicUsize::new(0)),
            integrity_failure: Arc::new(AtomicUsize::new(0)),
            truncate_body: Arc::new(AtomicUsize::new(0)),
            ranges: Arc::new(Mutex::new(Vec::new())),
        }
    }
}

#[tokio::test]
async fn online_reading_streams_pdf_without_creating_a_download() {
    let state = FixtureState::new();
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();

    let content = service.open_content(ACCOUNT, ID, None).await.unwrap();
    let bytes = collect(content.stream).await;

    assert_eq!(content.status, 200);
    assert_eq!(bytes, PDF_1);
    assert_eq!(
        service.history(ACCOUNT, None, 50).unwrap().data[0].download,
        BrokerReportDownload::NotDownloaded
    );
    assert_eq!(pdf_files(&root.path().join("downloads")), 0);
}

#[tokio::test]
async fn complete_online_read_is_reused_from_session_cache_without_download_state() {
    let state = FixtureState::new();
    let full_requests = Arc::clone(&state.full_requests);
    let (origin, task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();

    assert_eq!(
        collect(
            service
                .open_content(ACCOUNT, ID, None)
                .await
                .unwrap()
                .stream
        )
        .await,
        PDF_1
    );
    task.abort();
    let _ = task.await;
    assert_eq!(
        collect(
            service
                .open_content(ACCOUNT, ID, None)
                .await
                .unwrap()
                .stream
        )
        .await,
        PDF_1
    );

    assert_eq!(full_requests.load(Ordering::SeqCst), 1);
    assert_eq!(
        service.history(ACCOUNT, None, 50).unwrap().data[0].download,
        BrokerReportDownload::NotDownloaded
    );
    assert_eq!(pdf_files(&root.path().join("downloads")), 0);
    assert_eq!(pdf_files(&root.path().join("session-cache")), 1);
}

#[tokio::test]
async fn session_cache_survives_service_restart() {
    let state = FixtureState::new();
    let full_requests = Arc::clone(&state.full_requests);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    assert_eq!(
        collect(
            service
                .open_content(ACCOUNT, ID, None)
                .await
                .unwrap()
                .stream,
        )
        .await,
        PDF_1
    );
    drop(service);

    let reopened = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    assert_eq!(
        collect(
            reopened
                .open_content(ACCOUNT, ID, None)
                .await
                .unwrap()
                .stream,
        )
        .await,
        PDF_1
    );
    assert_eq!(full_requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn startup_evicts_old_session_cache_files_over_one_gibibyte() {
    let state = FixtureState::new();
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    drop(service);

    let cache = root.path().join("session-cache");
    let first = cache.join("first.pdf");
    let second = cache.join("second.pdf");
    std::fs::write(&first, b"%PDF-").unwrap();
    std::fs::write(&second, b"%PDF-").unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&first)
        .unwrap()
        .set_len(600 * 1024 * 1024)
        .unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&second)
        .unwrap()
        .set_len(600 * 1024 * 1024)
        .unwrap();

    let _reopened = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    assert_eq!(pdf_files(&cache), 1);
}

#[tokio::test]
async fn same_size_corrupted_session_cache_is_refetched() {
    let state = FixtureState::new();
    let full_requests = Arc::clone(&state.full_requests);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    assert_eq!(
        collect(
            service
                .open_content(ACCOUNT, ID, None)
                .await
                .unwrap()
                .stream
        )
        .await,
        PDF_1
    );
    let cache = root
        .path()
        .join("session-cache")
        .join(hex::encode(Sha256::digest(ACCOUNT.as_bytes())))
        .join(ID)
        .join(format!("{VERSION_1}.pdf"));
    std::fs::write(cache, b"%PDF-bad").unwrap();

    let bytes = collect(
        service
            .open_content(ACCOUNT, ID, None)
            .await
            .unwrap()
            .stream,
    )
    .await;

    assert_eq!(bytes, PDF_1);
    assert_eq!(full_requests.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn session_cache_is_partitioned_by_account() {
    let state = FixtureState::new();
    let full_requests = Arc::clone(&state.full_requests);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    service.refresh("account-b").await.unwrap();

    for account in [ACCOUNT, "account-b"] {
        assert_eq!(
            collect(
                service
                    .open_content(account, ID, None)
                    .await
                    .unwrap()
                    .stream
            )
            .await,
            PDF_1,
        );
    }

    let account_a = root
        .path()
        .join("session-cache")
        .join(hex::encode(Sha256::digest(ACCOUNT.as_bytes())))
        .join(ID)
        .join(format!("{VERSION_1}.pdf"));
    let account_b = root
        .path()
        .join("session-cache")
        .join(hex::encode(Sha256::digest("account-b".as_bytes())))
        .join(ID)
        .join(format!("{VERSION_1}.pdf"));
    assert!(account_a.is_file());
    assert!(account_b.is_file());
    assert_eq!(full_requests.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn session_cache_clear_rejects_an_in_flight_cache_publish() {
    let state = FixtureState::new();
    let (origin, task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    let content = service.open_content(ACCOUNT, ID, None).await.unwrap();

    service.clear_session_cache().unwrap();
    assert_eq!(collect(content.stream).await, PDF_1);
    task.abort();
    let _ = task.await;

    assert!(service.open_content(ACCOUNT, ID, None).await.is_err());
    assert_eq!(pdf_files(&root.path().join("session-cache")), 0);
}

#[tokio::test]
async fn online_reading_forwards_one_valid_range_and_rejects_multiple_ranges() {
    let state = FixtureState::new();
    let ranges = Arc::clone(&state.ranges);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();

    let content = service
        .open_content(ACCOUNT, ID, Some("bytes=0-4"))
        .await
        .unwrap();
    let status = content.status;
    let content_range = content.content_range.clone();
    let bytes = collect(content.stream).await;
    let error = service
        .open_content(ACCOUNT, ID, Some("bytes=0-1,3-4"))
        .await
        .err()
        .unwrap();

    assert_eq!(status, 206);
    assert_eq!(content_range.as_deref(), Some("bytes 0-4/8"));
    assert_eq!(bytes, b"%PDF-");
    assert_eq!(ranges.lock().unwrap().as_slice(), ["bytes=0-4"]);
    assert!(matches!(
        error,
        ServiceError::Content(ContentError::RangeNotSatisfiable { size: 8 })
    ));
}

#[tokio::test]
async fn range_rejection_falls_back_to_verified_session_cache() {
    let state = FixtureState::new();
    state.reject_ranges.store(1, Ordering::SeqCst);
    let full_requests = Arc::clone(&state.full_requests);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();

    let content = service
        .open_content(ACCOUNT, ID, Some("bytes=0-4"))
        .await
        .unwrap();
    assert_eq!(content.status, 206);
    assert_eq!(content.content_range.as_deref(), Some("bytes 0-4/8"));
    assert_eq!(collect(content.stream).await, b"%PDF-");
    assert_eq!(full_requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn interrupted_online_read_leaves_no_reusable_session_file() {
    let state = FixtureState::new();
    state.truncate_body.store(1, Ordering::SeqCst);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();

    let content = service.open_content(ACCOUNT, ID, None).await.unwrap();

    assert!(try_collect(content.stream).await.is_err());
    assert_eq!(pdf_files(&root.path().join("session-cache")), 0);
    assert!(staging_is_empty(root.path()));
}

#[tokio::test]
async fn invalid_online_content_is_not_published_to_the_session_cache() {
    for failure in 1..=2 {
        let state = FixtureState::new();
        state.integrity_failure.store(failure, Ordering::SeqCst);
        let (origin, _task) = serve(state).await;
        let root = tempfile::tempdir().unwrap();
        let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
        service.refresh(ACCOUNT).await.unwrap();

        let content = service.open_content(ACCOUNT, ID, None).await.unwrap();

        assert!(try_collect(content.stream).await.is_err());
        assert_eq!(pdf_files(&root.path().join("session-cache")), 0);
        assert!(staging_is_empty(root.path()));
    }
}

#[tokio::test]
async fn changed_content_version_does_not_reuse_the_previous_session_file() {
    let state = FixtureState::new();
    let version = Arc::clone(&state.version);
    let full_requests = Arc::clone(&state.full_requests);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    assert_eq!(
        collect(
            service
                .open_content(ACCOUNT, ID, None)
                .await
                .unwrap()
                .stream
        )
        .await,
        PDF_1
    );

    version.store(2, Ordering::SeqCst);
    service.search(ACCOUNT, "新版", None, 50).await.unwrap();
    let bytes = collect(
        service
            .open_content(ACCOUNT, ID, None)
            .await
            .unwrap()
            .stream,
    )
    .await;

    assert_eq!(bytes, PDF_2);
    assert_eq!(full_requests.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn range_read_does_not_create_a_session_file() {
    let state = FixtureState::new();
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();

    let bytes = collect(
        service
            .open_content(ACCOUNT, ID, Some("bytes=0-4"))
            .await
            .unwrap()
            .stream,
    )
    .await;

    assert_eq!(bytes, b"%PDF-");
    assert_eq!(pdf_files(&root.path().join("session-cache")), 0);
}

#[tokio::test]
async fn concurrent_online_reads_publish_one_complete_session_file() {
    let state = FixtureState::new();
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();

    let first = service.open_content(ACCOUNT, ID, None).await.unwrap();
    let second = service.open_content(ACCOUNT, ID, None).await.unwrap();
    let (first_bytes, second_bytes) =
        tokio::join!(try_collect(first.stream), try_collect(second.stream));

    assert_eq!(first_bytes.unwrap(), PDF_1);
    assert_eq!(second_bytes.unwrap(), PDF_1);
    assert_eq!(pdf_files(&root.path().join("session-cache")), 1);
    assert!(staging_is_empty(root.path()));
}

#[tokio::test]
async fn clear_session_cache_removes_only_temporary_content() {
    let state = FixtureState::new();
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    assert_eq!(
        collect(
            service
                .open_content(ACCOUNT, ID, None)
                .await
                .unwrap()
                .stream
        )
        .await,
        PDF_1
    );

    service.clear_session_cache().unwrap();

    assert_eq!(pdf_files(&root.path().join("session-cache")), 0);
    assert!(root.path().join("broker-reports.sqlite3").exists());
    assert_eq!(pdf_files(&root.path().join("downloads")), 0);
    assert!(staging_is_empty(root.path()));
}

#[tokio::test]
async fn current_download_is_read_locally_when_hangzhou_is_offline() {
    let state = FixtureState::new();
    let (origin, task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    service.download(ACCOUNT, ID).await.unwrap();
    task.abort();
    let _ = task.await;

    let content = service
        .open_content(ACCOUNT, ID, Some("bytes=0-4"))
        .await
        .unwrap();

    assert_eq!(content.status, 206);
    assert_eq!(collect(content.stream).await, b"%PDF-");
}

#[tokio::test]
async fn outdated_download_is_a_fallback_when_the_current_version_is_unavailable() {
    let state = FixtureState::new();
    let version = Arc::clone(&state.version);
    let (origin, task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    service.download(ACCOUNT, ID).await.unwrap();
    version.store(2, Ordering::SeqCst);
    service.search(ACCOUNT, "新版", None, 50).await.unwrap();
    task.abort();
    let _ = task.await;

    let content = service.open_content(ACCOUNT, ID, None).await.unwrap();
    let stored = &service.history(ACCOUNT, None, 50).unwrap().data[0];

    assert_eq!(collect(content.stream).await, PDF_1);
    assert!(matches!(
        stored.download,
        BrokerReportDownload::Outdated {
            ref content_version,
            ..
        } if content_version == VERSION_1
    ));
}

fn hub(origin: &Url) -> ReportHubClient {
    ReportHubClient::new(
        origin.join("auth/report-token").unwrap(),
        origin.clone(),
        Arc::new(FakeSessionProvider),
    )
    .unwrap()
}

async fn serve(state: FixtureState) -> (Url, tokio::task::JoinHandle<()>) {
    let app = Router::new()
        .route(
            "/auth/report-token",
            post(|| async {
                Json(json!({
                    "ok": true,
                    "access_token": "report.jwt",
                    "token_type": "Bearer",
                    "expires_at": "2099-08-24T00:00:00.000Z"
                }))
            }),
        )
        .route("/v1/broker-reports", get(metadata))
        .route("/v1/broker-reports/{id}/content", get(content))
        .with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (Url::parse(&format!("http://{address}/")).unwrap(), task)
}

async fn metadata(State(state): State<FixtureState>) -> Json<Value> {
    Json(metadata_page(state.version.load(Ordering::SeqCst)))
}

async fn content(State(state): State<FixtureState>, headers: HeaderMap) -> Response {
    let version = state.version.load(Ordering::SeqCst);
    let integrity_failure = state.integrity_failure.load(Ordering::SeqCst);
    let bytes = if integrity_failure == 2 {
        b"XXXXXXXX".as_slice()
    } else if version == 1 {
        PDF_1
    } else {
        PDF_2
    };
    let content_version = if version == 1 { VERSION_1 } else { VERSION_2 };
    let range = headers
        .get("range")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    state
        .ranges
        .lock()
        .unwrap()
        .push(range.clone().unwrap_or_default());
    if range.is_none() {
        state.full_requests.fetch_add(1, Ordering::SeqCst);
    }
    if range.is_some() && state.reject_ranges.load(Ordering::SeqCst) == 1 {
        return StatusCode::RANGE_NOT_SATISFIABLE.into_response();
    }
    if range.is_none() && state.truncate_body.load(Ordering::SeqCst) == 1 {
        let first = Bytes::copy_from_slice(&bytes[..5]);
        let body = futures_util::stream::once(async move { Ok::<_, std::io::Error>(first) }).chain(
            futures_util::stream::once(async {
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "truncated fixture body",
                ))
            }),
        );
        let mut response = Response::new(Body::from_stream(body));
        response
            .headers_mut()
            .insert("content-type", "application/pdf".parse().unwrap());
        response
            .headers_mut()
            .insert("content-length", bytes.len().into());
        response.headers_mut().insert(
            "x-catalyst-content-version",
            content_version.parse().unwrap(),
        );
        response.headers_mut().insert(
            "x-catalyst-content-sha256",
            hex::encode(Sha256::digest(bytes)).parse().unwrap(),
        );
        return response;
    }
    if range.as_deref() == Some("bytes=0-4") {
        pdf_response(
            StatusCode::PARTIAL_CONTENT,
            &bytes[..5],
            content_version,
            Some("bytes 0-4/8"),
        )
    } else {
        let mut response = pdf_response(StatusCode::OK, bytes, content_version, None);
        if integrity_failure == 1 {
            response
                .headers_mut()
                .insert("x-catalyst-content-sha256", "0".repeat(64).parse().unwrap());
        } else if integrity_failure == 2 {
            response.headers_mut().insert(
                "x-catalyst-content-sha256",
                hex::encode(Sha256::digest(bytes)).parse().unwrap(),
            );
        }
        response
    }
}

fn pdf_response(
    status: StatusCode,
    bytes: &'static [u8],
    content_version: &str,
    content_range: Option<&str>,
) -> Response {
    let mut response = Response::new(Body::from(bytes));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert("content-type", "application/pdf".parse().unwrap());
    headers.insert("content-length", bytes.len().into());
    headers.insert(
        "x-catalyst-content-version",
        content_version.parse().unwrap(),
    );
    headers.insert(
        "x-catalyst-content-sha256",
        hex::encode(Sha256::digest(if content_version == VERSION_1 {
            PDF_1
        } else {
            PDF_2
        }))
        .parse()
        .unwrap(),
    );
    if let Some(content_range) = content_range {
        headers.insert("content-range", content_range.parse().unwrap());
    }
    response.into_response()
}

fn metadata_page(version: usize) -> Value {
    json!({
        "data": [{
            "id": ID,
            "title": if version == 1 { "初始报告" } else { "新版报告" },
            "reportDate": "20260725",
            "institution": "示例券商",
            "author": "分析师",
            "reportType": "行业",
            "tsCode": "000001.SZ",
            "securityName": "示例公司",
            "industryName": "科技",
            "sizeBytes": 8,
            "contentType": "application/pdf",
            "contentVersion": if version == 1 { VERSION_1 } else { VERSION_2 }
        }],
        "nextPageCursor": null,
        "changeCursor": "change-1"
    })
}

async fn collect(mut stream: catalyst_broker_reports::BrokerReportByteStream) -> Vec<u8> {
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        bytes.extend_from_slice(&chunk.unwrap());
    }
    bytes
}

async fn try_collect(
    mut stream: catalyst_broker_reports::BrokerReportByteStream,
) -> Result<Vec<u8>, std::io::Error> {
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        bytes.extend_from_slice(&chunk?);
    }
    Ok(bytes)
}

fn pdf_files(root: &std::path::Path) -> usize {
    if !root.exists() {
        return 0;
    }
    walkdir(root)
}

fn walkdir(root: &std::path::Path) -> usize {
    std::fs::read_dir(root)
        .unwrap()
        .map(|entry| {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walkdir(&path)
            } else {
                usize::from(path.extension().and_then(|value| value.to_str()) == Some("pdf"))
            }
        })
        .sum()
}

fn staging_is_empty(root: &std::path::Path) -> bool {
    std::fs::read_dir(root.join("staging"))
        .unwrap()
        .next()
        .is_none()
}

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::{
    Json, Router,
    body::to_bytes,
    extract::{Request, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use catalyst_broker_reports::{
    ReportHubClient, ReportHubError, SessionToken, SessionTokenFuture, SessionTokenProvider,
};
use chrono::{Duration, SecondsFormat, Utc};
use reqwest::Url;
use serde_json::{Value, json};
use tokio::sync::Notify;
use zeroize::Zeroizing;

#[derive(Clone)]
struct FakeSessionProvider {
    calls: Arc<AtomicUsize>,
    token: &'static str,
    better_auth: bool,
}

impl FakeSessionProvider {
    fn new(token: &'static str) -> Self {
        Self {
            calls: Arc::new(AtomicUsize::new(0)),
            token,
            better_auth: false,
        }
    }

    fn new_better_auth(token: &'static str) -> Self {
        Self {
            calls: Arc::new(AtomicUsize::new(0)),
            token,
            better_auth: true,
        }
    }

    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

impl SessionTokenProvider for FakeSessionProvider {
    fn session_token(&self) -> SessionTokenFuture {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let token = self.token.to_owned();
        let better_auth = self.better_auth;
        Box::pin(async move {
            if better_auth {
                SessionToken::new_better_auth(Zeroizing::new(token))
            } else {
                SessionToken::new(Zeroizing::new(token))
            }
        })
    }
}

#[derive(Clone)]
struct BlockingSessionProvider {
    calls: Arc<AtomicUsize>,
    first_started: Arc<Notify>,
    release_first: Arc<Notify>,
}

impl BlockingSessionProvider {
    fn new() -> Self {
        Self {
            calls: Arc::new(AtomicUsize::new(0)),
            first_started: Arc::new(Notify::new()),
            release_first: Arc::new(Notify::new()),
        }
    }

    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

impl SessionTokenProvider for BlockingSessionProvider {
    fn session_token(&self) -> SessionTokenFuture {
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        let first_started = Arc::clone(&self.first_started);
        let release_first = Arc::clone(&self.release_first);
        Box::pin(async move {
            if call == 0 {
                first_started.notify_one();
                release_first.notified().await;
            }
            SessionToken::new(Zeroizing::new(format!("session-token-{call}")))
        })
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct RecordedRequest {
    method: String,
    path_and_query: String,
    authorization: String,
    auth_authority: String,
    content_type: String,
    body: String,
}

#[derive(Clone)]
struct FixtureState {
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
    token_calls: Arc<AtomicUsize>,
    hub_calls: Arc<AtomicUsize>,
    token_body: Arc<Mutex<Value>>,
    page_body: Arc<Mutex<Value>>,
    first_hub_unauthorized: bool,
    always_hub_unauthorized: bool,
}

impl FixtureState {
    fn new() -> Self {
        Self {
            requests: Arc::new(Mutex::new(Vec::new())),
            token_calls: Arc::new(AtomicUsize::new(0)),
            hub_calls: Arc::new(AtomicUsize::new(0)),
            token_body: Arc::new(Mutex::new(valid_token("2099-08-24T00:00:00.000Z"))),
            page_body: Arc::new(Mutex::new(valid_page())),
            first_hub_unauthorized: false,
            always_hub_unauthorized: false,
        }
    }
}

#[tokio::test]
async fn exchanges_the_existing_session_and_reuses_the_report_token() {
    let state = FixtureState::new();
    let requests = Arc::clone(&state.requests);
    let provider = Arc::new(FakeSessionProvider::new("existing-session-token"));
    let (origin, _task) = serve(state).await;
    let client = client(&origin, provider.clone());

    let first = client.latest(None, 50).await.unwrap();
    let second = client.latest(Some("page-one"), 25).await.unwrap();
    let search = client.search("芯片 & AI", None, 20).await.unwrap();
    let changes = client.changes("change-one", 10).await.unwrap();

    assert_eq!(first.data[0].id, report_id('a'));
    assert_eq!(first.data[0].read_at_ms, None);
    assert_eq!(first.data[0].last_read_at_ms, None);
    assert_eq!(first.change_cursor, "opaque-baseline");
    assert_eq!(second.next_page_cursor, None);
    assert_eq!(search.data.len(), 1);
    assert_eq!(changes.next_change_cursor, "change-two");
    assert_eq!(provider.calls(), 1);
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 5);
    assert_eq!(
        requests[0],
        RecordedRequest {
            method: "POST".to_owned(),
            path_and_query: "/auth/report-token".to_owned(),
            authorization: "Bearer existing-session-token".to_owned(),
            auth_authority: String::new(),
            content_type: "application/json".to_owned(),
            body: "{}".to_owned(),
        }
    );
    assert_eq!(requests[1].authorization, "Bearer report.jwt");
    assert_eq!(
        requests[1].path_and_query,
        "/v1/broker-reports?order=published&limit=50"
    );
    assert_eq!(
        requests[2].path_and_query,
        "/v1/broker-reports?order=published&limit=25&pageCursor=page-one"
    );
    assert_eq!(
        requests[3].path_and_query,
        "/v1/broker-reports?order=published&limit=20&q=%E8%8A%AF%E7%89%87+%26+AI"
    );
    assert_eq!(
        requests[4].path_and_query,
        "/v1/broker-reports/changes?order=changed&limit=10&changeCursor=change-one"
    );
}

#[tokio::test]
async fn marks_only_better_auth_report_token_exchanges() {
    let state = FixtureState::new();
    let requests = Arc::clone(&state.requests);
    let provider = Arc::new(FakeSessionProvider::new_better_auth("better-session-token"));
    let (origin, _task) = serve(state).await;
    let client = client(&origin, provider);

    client.latest(None, 1).await.unwrap();

    let requests = requests.lock().unwrap();
    assert_eq!(requests[0].authorization, "Bearer better-session-token");
    assert_eq!(requests[0].auth_authority, "better_auth");
    assert_eq!(requests[1].auth_authority, "");
}

#[tokio::test]
async fn refreshes_once_after_unauthorized_and_never_leaks_tokens() {
    let mut state = FixtureState::new();
    state.always_hub_unauthorized = true;
    let provider = Arc::new(FakeSessionProvider::new("existing-session-token"));
    let token_calls = Arc::clone(&state.token_calls);
    let hub_calls = Arc::clone(&state.hub_calls);
    let (origin, _task) = serve(state).await;
    let client = client(&origin, provider.clone());

    let error = client.latest(None, 50).await.unwrap_err();
    let debug = format!("{error:?}");
    let display = error.to_string();

    assert!(matches!(error, ReportHubError::AuthenticationRequired));
    assert_eq!(provider.calls(), 2);
    assert_eq!(token_calls.load(Ordering::SeqCst), 2);
    assert_eq!(hub_calls.load(Ordering::SeqCst), 2);
    assert!(!debug.contains("report.jwt"));
    assert!(!display.contains("existing-session-token"));
}

#[tokio::test]
async fn retries_one_unauthorized_request_with_a_fresh_token() {
    let mut state = FixtureState::new();
    state.first_hub_unauthorized = true;
    let provider = Arc::new(FakeSessionProvider::new("existing-session-token"));
    let token_calls = Arc::clone(&state.token_calls);
    let hub_calls = Arc::clone(&state.hub_calls);
    let (origin, _task) = serve(state).await;
    let client = client(&origin, provider.clone());

    let page = client.latest(None, 50).await.unwrap();

    assert_eq!(page.data.len(), 1);
    assert_eq!(provider.calls(), 2);
    assert_eq!(token_calls.load(Ordering::SeqCst), 2);
    assert_eq!(hub_calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn a_token_inside_the_refresh_window_is_not_reused() {
    let state = FixtureState::new();
    let near_expiry =
        (Utc::now() + Duration::seconds(30)).to_rfc3339_opts(SecondsFormat::Millis, true);
    *state.token_body.lock().unwrap() = valid_token(&near_expiry);
    let provider = Arc::new(FakeSessionProvider::new("existing-session-token"));
    let (origin, _task) = serve(state).await;
    let client = client(&origin, provider.clone());

    client.latest(None, 50).await.unwrap();
    client.latest(None, 50).await.unwrap();

    assert_eq!(provider.calls(), 2);
}

#[tokio::test]
async fn account_invalidation_rejects_the_in_flight_request_and_does_not_recache_its_token() {
    let state = FixtureState::new();
    let (origin, _task) = serve(state).await;
    let provider = Arc::new(BlockingSessionProvider::new());
    let client = ReportHubClient::new(
        origin.join("auth/report-token").unwrap(),
        origin,
        provider.clone(),
    )
    .unwrap();
    let first_client = client.clone();
    let first = tokio::spawn(async move { first_client.latest(None, 50).await });

    provider.first_started.notified().await;
    client.invalidate_account_session();
    provider.release_first.notify_one();
    assert!(matches!(
        first.await.unwrap(),
        Err(ReportHubError::AccountChanged)
    ));
    client.latest(None, 50).await.unwrap();

    assert_eq!(provider.calls(), 2);
}

#[tokio::test]
async fn maps_rate_limits_and_change_cursor_resets() {
    let state = FixtureState::new();
    let provider = Arc::new(FakeSessionProvider::new("existing-session-token"));
    let app = Router::new()
        .route(
            "/auth/report-token",
            post(|| async { Json(valid_token("2099-08-24T00:00:00.000Z")) }),
        )
        .route(
            "/v1/broker-reports",
            get(|| async { StatusCode::TOO_MANY_REQUESTS }),
        )
        .route(
            "/v1/broker-reports/changes",
            get(|| async {
                (
                    StatusCode::CONFLICT,
                    Json(json!({
                        "error": { "code": "change_cursor_reset_required" }
                    })),
                )
            }),
        );
    let (origin, _task) = serve_router(app).await;
    let client = client(&origin, provider);

    assert!(matches!(
        client.latest(None, 50).await.unwrap_err(),
        ReportHubError::RateLimited
    ));
    assert!(matches!(
        client.changes("change-one", 50).await.unwrap_err(),
        ReportHubError::CursorResetRequired
    ));
    drop(state);
}

#[tokio::test]
async fn rejects_invalid_token_responses() {
    let invalid = [
        json!({
            "ok": false,
            "access_token": "report.jwt",
            "token_type": "Bearer",
            "expires_at": "2099-08-24T00:00:00.000Z"
        }),
        json!({
            "ok": true,
            "access_token": "",
            "token_type": "Bearer",
            "expires_at": "2099-08-24T00:00:00.000Z"
        }),
        json!({
            "ok": true,
            "access_token": "report.jwt",
            "token_type": "Basic",
            "expires_at": "2099-08-24T00:00:00.000Z"
        }),
        json!({
            "ok": true,
            "access_token": "report.jwt",
            "token_type": "Bearer",
            "expires_at": "not-a-time"
        }),
        json!({
            "ok": true,
            "access_token": "report.jwt",
            "token_type": "Bearer",
            "expires_at": "2000-01-01T00:00:00.000Z"
        }),
        json!({
            "ok": true,
            "access_token": "report.jwt",
            "token_type": "Bearer",
            "expires_at": "2099-08-24T00:00:00.000Z",
            "secret": "must-be-rejected"
        }),
    ];

    for body in invalid {
        let state = FixtureState::new();
        *state.token_body.lock().unwrap() = body;
        let provider = Arc::new(FakeSessionProvider::new("existing-session-token"));
        let (origin, _task) = serve(state).await;
        let error = client(&origin, provider)
            .latest(None, 50)
            .await
            .unwrap_err();
        assert!(matches!(error, ReportHubError::InvalidTokenResponse));
    }
}

#[tokio::test]
async fn rejects_unknown_fields_and_invalid_public_report_identity() {
    let invalid = [
        {
            let mut value = valid_page();
            value["data"][0]["objectKey"] = json!("must-not-cross");
            value
        },
        {
            let mut value = valid_page();
            value["data"][0]["id"] = json!("not-public");
            value
        },
        {
            let mut value = valid_page();
            value["data"][0]["contentVersion"] = json!("not-public");
            value
        },
        {
            let mut value = valid_page();
            value["data"][0]["contentType"] = json!("text/plain");
            value
        },
    ];

    for body in invalid {
        let state = FixtureState::new();
        *state.page_body.lock().unwrap() = body;
        let provider = Arc::new(FakeSessionProvider::new("existing-session-token"));
        let (origin, _task) = serve(state).await;
        let error = client(&origin, provider)
            .latest(None, 50)
            .await
            .unwrap_err();
        assert!(matches!(error, ReportHubError::InvalidPage(_)));
    }
}

#[test]
fn accepts_https_and_loopback_http_only() {
    let provider = Arc::new(FakeSessionProvider::new("existing-session-token"));
    assert!(
        ReportHubClient::new(
            Url::parse("http://127.0.0.1:18793/auth/report-token").unwrap(),
            Url::parse("http://localhost:18794/").unwrap(),
            provider.clone(),
        )
        .is_ok()
    );
    assert!(
        ReportHubClient::new(
            Url::parse("http://example.com/auth/report-token").unwrap(),
            Url::parse("https://hz.wisetokenai.com/").unwrap(),
            provider.clone(),
        )
        .is_err()
    );
    assert!(
        ReportHubClient::new(
            Url::parse("https://easybacktest.cn/auth/report-token").unwrap(),
            Url::parse("http://example.com/").unwrap(),
            provider,
        )
        .is_err()
    );
}

#[test]
fn rejects_empty_session_tokens() {
    assert!(matches!(
        SessionToken::new(Zeroizing::new("  ".to_owned())),
        Err(ReportHubError::AuthenticationRequired)
    ));
}

fn client(origin: &Url, provider: Arc<FakeSessionProvider>) -> ReportHubClient {
    ReportHubClient::new(
        origin.join("auth/report-token").unwrap(),
        origin.clone(),
        provider,
    )
    .unwrap()
}

async fn serve(state: FixtureState) -> (Url, tokio::task::JoinHandle<()>) {
    let app = Router::new()
        .route("/auth/report-token", post(issue_token))
        .route("/v1/broker-reports", get(list_reports))
        .route("/v1/broker-reports/changes", get(list_reports))
        .with_state(state);
    serve_router(app).await
}

async fn serve_router(app: Router) -> (Url, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (Url::parse(&format!("http://{address}/")).unwrap(), task)
}

async fn issue_token(State(state): State<FixtureState>, request: Request) -> Response {
    state.token_calls.fetch_add(1, Ordering::SeqCst);
    record(&state, request).await;
    Json(state.token_body.lock().unwrap().clone()).into_response()
}

async fn list_reports(State(state): State<FixtureState>, request: Request) -> Response {
    let call = state.hub_calls.fetch_add(1, Ordering::SeqCst);
    let is_changes = request.uri().path().ends_with("/changes");
    record(&state, request).await;
    if state.always_hub_unauthorized || (state.first_hub_unauthorized && call == 0) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if is_changes {
        Json(valid_changes()).into_response()
    } else {
        Json(state.page_body.lock().unwrap().clone()).into_response()
    }
}

async fn record(state: &FixtureState, request: Request) {
    let method = request.method().to_string();
    let path_and_query = request
        .uri()
        .path_and_query()
        .map(ToString::to_string)
        .unwrap_or_default();
    let authorization = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let auth_authority = request
        .headers()
        .get("x-catalyst-auth-authority")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let content_type = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let body = to_bytes(request.into_body(), 1024).await.unwrap().to_vec();
    state.requests.lock().unwrap().push(RecordedRequest {
        method,
        path_and_query,
        authorization,
        auth_authority,
        content_type,
        body: String::from_utf8(body).unwrap(),
    });
}

fn valid_token(expires_at: &str) -> Value {
    json!({
        "ok": true,
        "access_token": "report.jwt",
        "token_type": "Bearer",
        "expires_at": expires_at
    })
}

fn valid_page() -> Value {
    json!({
        "data": [{
            "id": report_id('a'),
            "title": "示例研报",
            "reportDate": "20260725",
            "institution": "示例券商",
            "author": "分析师",
            "reportType": "行业",
            "tsCode": "000001.SZ",
            "securityName": "示例公司",
            "industryName": "科技",
            "sizeBytes": 100,
            "contentType": "application/pdf",
            "contentVersion": content_version('b')
        }],
        "nextPageCursor": null,
        "changeCursor": "opaque-baseline"
    })
}

fn valid_changes() -> Value {
    json!({
        "data": valid_page()["data"].clone(),
        "nextChangeCursor": "change-two"
    })
}

fn report_id(value: char) -> String {
    format!("rh_{}", value.to_string().repeat(64))
}

fn content_version(value: char) -> String {
    format!("cv_{}", value.to_string().repeat(64))
}

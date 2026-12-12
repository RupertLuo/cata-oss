use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::{
    Json, Router,
    extract::{Query, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use catalyst_broker_reports::{
    BrokerReportPageSource, BrokerReportService, ReportHubClient, ReportHubError, ServiceError,
    SessionToken, SessionTokenFuture, SessionTokenProvider,
};
use reqwest::Url;
use serde_json::{Value, json};
use zeroize::Zeroizing;

const ID_A: &str = "rh_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ACCOUNT: &str = "account-a";
const ID_B: &str = "rh_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const ID_C: &str = "rh_cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
const ID_D: &str = "rh_dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";

#[derive(Clone)]
struct FakeSessionProvider;

impl SessionTokenProvider for FakeSessionProvider {
    fn session_token(&self) -> SessionTokenFuture {
        Box::pin(async { SessionToken::new(Zeroizing::new("existing-session-token".to_owned())) })
    }
}

#[derive(Clone)]
struct FixtureState {
    latest: Arc<Mutex<Value>>,
    changes: Arc<Mutex<Value>>,
    requests: Arc<Mutex<Vec<String>>>,
    unauthorized: Arc<AtomicBool>,
    reset_cursor: Arc<AtomicBool>,
    token_calls: Arc<AtomicUsize>,
}

impl FixtureState {
    fn new() -> Self {
        Self {
            latest: Arc::new(Mutex::new(page(
                vec![report(ID_A, "初始报告")],
                None,
                "change-1",
            ))),
            changes: Arc::new(Mutex::new(changes(
                vec![report(ID_A, "已更新报告"), report(ID_B, "未见过的新报告")],
                "change-2",
            ))),
            requests: Arc::new(Mutex::new(Vec::new())),
            unauthorized: Arc::new(AtomicBool::new(false)),
            reset_cursor: Arc::new(AtomicBool::new(false)),
            token_calls: Arc::new(AtomicUsize::new(0)),
        }
    }
}

#[tokio::test]
async fn keeps_only_user_visible_reports_and_read_times() {
    let state = FixtureState::new();
    let latest = Arc::clone(&state.latest);
    let requests = Arc::clone(&state.requests);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();

    let baseline = service.refresh(ACCOUNT).await.unwrap();
    assert_eq!(baseline.acquired, 1);
    assert_eq!(baseline.source, BrokerReportPageSource::Cloud);
    assert_eq!(baseline.page.source, BrokerReportPageSource::Cloud);
    let first_read_started_at = chrono::Utc::now().timestamp_millis();
    let first_read = service.mark_read(ACCOUNT, ID_A).unwrap();
    let first_read_finished_at = chrono::Utc::now().timestamp_millis();
    let first_read_at_ms = first_read.read_at_ms.unwrap();
    assert!((first_read_started_at..=first_read_finished_at).contains(&first_read_at_ms));
    assert_eq!(first_read.last_read_at_ms, Some(first_read_at_ms));

    let reread_started_at = chrono::Utc::now().timestamp_millis();
    let reread = service.mark_read(ACCOUNT, ID_A).unwrap();
    let reread_finished_at = chrono::Utc::now().timestamp_millis();
    let last_read_at_ms = reread.last_read_at_ms.unwrap();
    assert_eq!(reread.read_at_ms, Some(first_read_at_ms));
    assert!((reread_started_at..=reread_finished_at).contains(&last_read_at_ms));
    *latest.lock().unwrap() = page(vec![report(ID_A, "已更新报告")], None, "change-2");

    let refreshed = service.refresh(ACCOUNT).await.unwrap();

    assert_eq!(refreshed.acquired, 1);
    assert_eq!(refreshed.source, BrokerReportPageSource::Cloud);
    let history = service.history(ACCOUNT, None, 100).unwrap();
    assert_eq!(history.data.len(), 1);
    assert_eq!(history.data[0].id, ID_A);
    assert_eq!(history.data[0].title, "已更新报告");
    assert_eq!(history.data[0].read_at_ms, Some(first_read_at_ms));
    assert_eq!(history.data[0].last_read_at_ms, Some(last_read_at_ms));
    assert!(!history.data.iter().any(|report| report.id == ID_B));
    assert_eq!(service.recent(ACCOUNT, None, 10).unwrap().data.len(), 1);
    let requests = requests.lock().unwrap();
    assert_eq!(
        requests
            .iter()
            .filter(|request| request.starts_with("/v1/broker-reports/changes?"))
            .count(),
        1
    );
}

#[tokio::test]
async fn cloud_search_and_load_more_become_local_history() {
    let state = FixtureState::new();
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();

    let search = service.search(ACCOUNT, "芯片", None, 50).await.unwrap();
    let more = service.load_more(ACCOUNT, "page-one", 50).await.unwrap();
    let history = service.history(ACCOUNT, None, 100).unwrap();

    assert_eq!(search.source, BrokerReportPageSource::Cloud);
    assert_eq!(search.data[0].id, ID_C);
    assert_eq!(more.data[0].id, ID_D);
    assert!(history.data.iter().any(|report| report.id == ID_C));
    assert!(history.data.iter().any(|report| report.id == ID_D));
}

#[tokio::test]
async fn switching_a_to_b_to_a_keeps_catalogs_and_read_state_isolated() {
    let state = FixtureState::new();
    let latest = Arc::clone(&state.latest);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();

    service.refresh("account-a").await.unwrap();
    let read_a = service.mark_read("account-a", ID_A).unwrap();

    *latest.lock().unwrap() = page(vec![report(ID_B, "账号 B 报告")], None, "change-b");
    service.refresh("account-b").await.unwrap();

    assert_eq!(
        service
            .history("account-b", None, 50)
            .unwrap()
            .data
            .iter()
            .map(|report| report.id.as_str())
            .collect::<Vec<_>>(),
        [ID_B]
    );
    assert!(matches!(
        service.mark_read("account-b", ID_A),
        Err(ServiceError::ReportNotFound)
    ));

    let history_a = service.history("account-a", None, 50).unwrap();
    assert_eq!(history_a.data.len(), 1);
    assert_eq!(history_a.data[0].id, ID_A);
    assert_eq!(history_a.data[0].read_at_ms, read_a.read_at_ms);
    assert_eq!(history_a.data[0].last_read_at_ms, read_a.last_read_at_ms);
}

#[tokio::test]
async fn network_failure_returns_explicit_local_history() {
    let state = FixtureState::new();
    let (origin, task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    task.abort();
    let _ = task.await;

    let search = service.search(ACCOUNT, "初始", None, 50).await.unwrap();
    let refresh = service.refresh(ACCOUNT).await.unwrap();

    assert_eq!(search.source, BrokerReportPageSource::LocalHistory);
    assert_eq!(search.data[0].id, ID_A);
    assert_eq!(refresh.source, BrokerReportPageSource::LocalHistory);
    assert_eq!(refresh.page.source, BrokerReportPageSource::LocalHistory);
    assert_eq!(refresh.acquired, 0);
}

#[tokio::test]
async fn authentication_failure_never_falls_back_to_local_history() {
    let state = FixtureState::new();
    let unauthorized = Arc::clone(&state.unauthorized);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    unauthorized.store(true, Ordering::SeqCst);

    let error = service.search(ACCOUNT, "初始", None, 50).await.unwrap_err();

    assert!(matches!(
        error,
        ServiceError::ReportHub(ReportHubError::AuthenticationRequired)
    ));
}

#[tokio::test]
async fn cursor_reset_rebuilds_the_baseline_without_losing_read_state() {
    let state = FixtureState::new();
    let latest = Arc::clone(&state.latest);
    let reset_cursor = Arc::clone(&state.reset_cursor);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    let read = service.mark_read(ACCOUNT, ID_A).unwrap();
    *latest.lock().unwrap() = page(vec![report(ID_A, "游标重建后的标题")], None, "change-reset");
    reset_cursor.store(true, Ordering::SeqCst);

    let refreshed = service.refresh(ACCOUNT).await.unwrap();

    assert_eq!(refreshed.acquired, 1);
    let stored = service.history(ACCOUNT, None, 50).unwrap().data.remove(0);
    assert_eq!(stored.title, "游标重建后的标题");
    assert_eq!(stored.read_at_ms, read.read_at_ms);
    assert_eq!(stored.last_read_at_ms, read.last_read_at_ms);
}

#[tokio::test]
async fn an_empty_change_page_may_keep_the_same_cursor() {
    let state = FixtureState::new();
    let changes = Arc::clone(&state.changes);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    *changes.lock().unwrap() = self::changes(Vec::new(), "change-1");

    let refreshed = service.refresh(ACCOUNT).await.unwrap();

    assert_eq!(refreshed.acquired, 0);
    assert_eq!(refreshed.source, BrokerReportPageSource::Cloud);
    assert_eq!(refreshed.page.data.len(), 1);
}

#[tokio::test]
async fn incremental_refresh_returns_the_latest_cloud_page_cursor() {
    let state = FixtureState::new();
    let latest = Arc::clone(&state.latest);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    *latest.lock().unwrap() = page(
        vec![report(ID_A, "已更新报告")],
        Some("cloud-next"),
        "change-2",
    );

    let refreshed = service.refresh(ACCOUNT).await.unwrap();

    assert_eq!(refreshed.source, BrokerReportPageSource::Cloud);
    assert_eq!(refreshed.page.source, BrokerReportPageSource::Cloud);
    assert_eq!(refreshed.page.next_cursor.as_deref(), Some("cloud-next"));
}

fn hub(origin: &Url) -> ReportHubClient {
    ReportHubClient::new(
        origin.join("auth/report-token").unwrap(),
        origin.clone(),
        Arc::new(FakeSessionProvider),
    )
    .unwrap()
}

#[test]
fn pre_release_v1_without_last_read_time_is_rebuilt() {
    let root = tempfile::tempdir().unwrap();
    let database = root.path().join("broker-reports.sqlite3");
    let connection = rusqlite::Connection::open(&database).unwrap();
    connection
        .execute_batch(
            r#"
            CREATE TABLE reports (
              id TEXT PRIMARY KEY,
              title TEXT NOT NULL,
              report_date TEXT,
              institution TEXT,
              author TEXT,
              report_type TEXT,
              ts_code TEXT,
              security_name TEXT,
              industry_name TEXT,
              size_bytes INTEGER NOT NULL,
              content_version TEXT NOT NULL,
              read_at_ms INTEGER,
              downloaded_content_version TEXT,
              downloaded_at_ms INTEGER,
              downloaded_size_bytes INTEGER,
              downloaded_sha256 TEXT
            );
            CREATE TABLE sync_state (
              singleton INTEGER PRIMARY KEY,
              change_cursor TEXT,
              last_synced_at_ms INTEGER
            );
            INSERT INTO reports (
              id, title, size_bytes, content_version, read_at_ms
            ) VALUES (
              'rh_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              '旧结构报告',
              100,
              'cv_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
              100
            );
            INSERT INTO sync_state VALUES (1, 'old-cursor', 100);
            PRAGMA user_version = 1;
            "#,
        )
        .unwrap();
    drop(connection);

    let service = BrokerReportService::open(
        root.path(),
        hub(&Url::parse("http://127.0.0.1:9/").unwrap()),
    )
    .unwrap();

    assert!(service.history(ACCOUNT, None, 50).unwrap().data.is_empty());
}

async fn serve(state: FixtureState) -> (Url, tokio::task::JoinHandle<()>) {
    let app = Router::new()
        .route("/auth/report-token", post(issue_token))
        .route("/v1/broker-reports", get(read_reports))
        .route("/v1/broker-reports/changes", get(read_reports))
        .with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (Url::parse(&format!("http://{address}/")).unwrap(), task)
}

async fn issue_token(State(state): State<FixtureState>) -> Json<Value> {
    state.token_calls.fetch_add(1, Ordering::SeqCst);
    Json(json!({
        "ok": true,
        "access_token": "report.jwt",
        "token_type": "Bearer",
        "expires_at": "2099-08-24T00:00:00.000Z"
    }))
}

async fn read_reports(
    State(state): State<FixtureState>,
    Query(query): Query<HashMap<String, String>>,
    request: Request,
) -> Response {
    let path_and_query = request
        .uri()
        .path_and_query()
        .map(ToString::to_string)
        .unwrap_or_default();
    state.requests.lock().unwrap().push(path_and_query);
    if state.unauthorized.load(Ordering::SeqCst) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if request.uri().path().ends_with("/changes") {
        if state.reset_cursor.load(Ordering::SeqCst) {
            return (
                StatusCode::CONFLICT,
                Json(json!({
                    "error": { "code": "change_cursor_reset_required" }
                })),
            )
                .into_response();
        }
        return Json(state.changes.lock().unwrap().clone()).into_response();
    }
    if query.contains_key("q") {
        return Json(page(
            vec![report(ID_C, "芯片搜索结果")],
            None,
            "search-baseline",
        ))
        .into_response();
    }
    if query.contains_key("pageCursor") {
        return Json(page(vec![report(ID_D, "翻页结果")], None, "more-baseline")).into_response();
    }
    Json(state.latest.lock().unwrap().clone()).into_response()
}

fn page(data: Vec<Value>, next_page_cursor: Option<&str>, change_cursor: &str) -> Value {
    json!({
        "data": data,
        "nextPageCursor": next_page_cursor,
        "changeCursor": change_cursor
    })
}

fn changes(data: Vec<Value>, next_change_cursor: &str) -> Value {
    json!({
        "data": data,
        "nextChangeCursor": next_change_cursor
    })
}

fn report(id: &str, title: &str) -> Value {
    json!({
        "id": id,
        "title": title,
        "reportDate": "20260725",
        "institution": "示例券商",
        "author": "分析师",
        "reportType": "行业",
        "tsCode": "000001.SZ",
        "securityName": "示例公司",
        "industryName": "科技",
        "sizeBytes": 100,
        "contentType": "application/pdf",
        "contentVersion":
            "cv_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
    })
}

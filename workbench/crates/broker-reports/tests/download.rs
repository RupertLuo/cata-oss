use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::{
    Json, Router,
    body::Body,
    extract::State,
    http::StatusCode,
    response::Response,
    routing::{get, post},
};
use catalyst_broker_reports::{
    BrokerReportDownload, BrokerReportService, ReportHubClient, SessionToken, SessionTokenFuture,
    SessionTokenProvider,
};
use reqwest::Url;
use rusqlite::Connection;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

const ACCOUNT: &str = "account-a";

const ID: &str = "rh_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ORPHAN_ID: &str = "rh_cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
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
    title_mode: Arc<AtomicUsize>,
    failure: Arc<AtomicUsize>,
    content_calls: Arc<AtomicUsize>,
}

impl FixtureState {
    fn new() -> Self {
        Self {
            version: Arc::new(AtomicUsize::new(1)),
            title_mode: Arc::new(AtomicUsize::new(0)),
            failure: Arc::new(AtomicUsize::new(0)),
            content_calls: Arc::new(AtomicUsize::new(0)),
        }
    }
}

#[tokio::test]
async fn download_reuses_or_repairs_every_download_state() {
    let state = FixtureState::new();
    let version = Arc::clone(&state.version);
    let content_calls = Arc::clone(&state.content_calls);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    let missing = service.download(ACCOUNT, ID).await.unwrap();
    assert_download(root.path(), "初始报告.pdf", PDF_1);
    assert_eq!(missing.content_version, VERSION_1);
    assert_eq!(content_calls.load(Ordering::SeqCst), 1);

    service.download(ACCOUNT, ID).await.unwrap();
    assert_download(root.path(), "初始报告.pdf", PDF_1);
    assert_eq!(content_calls.load(Ordering::SeqCst), 1);

    version.store(2, Ordering::SeqCst);
    service.search(ACCOUNT, "新版", None, 50).await.unwrap();
    assert!(matches!(
        service.history(ACCOUNT, None, 50).unwrap().data[0].download,
        BrokerReportDownload::Outdated { .. }
    ));
    let outdated = service.download(ACCOUNT, ID).await.unwrap();
    assert_download(root.path(), "新版报告.pdf", PDF_2);
    assert_eq!(outdated.content_version, VERSION_2);
    assert_eq!(content_calls.load(Ordering::SeqCst), 2);

    let outdated_path = root.path().join("downloads").join(ID).join("新版报告.pdf");
    std::fs::write(&outdated_path, b"%PDF-bad").unwrap();
    let error = service.download(ACCOUNT, ID).await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "broker_reports_download_integrity_failed:stored_pdf"
    );
    assert!(!outdated_path.exists());
    assert_eq!(content_calls.load(Ordering::SeqCst), 2);

    service.download(ACCOUNT, ID).await.unwrap();
    assert_download(root.path(), "新版报告.pdf", PDF_2);
    assert_eq!(content_calls.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn explicit_download_is_verified_promoted_and_recorded() {
    let state = FixtureState::new();
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();

    let downloaded = service.download(ACCOUNT, ID).await.unwrap();
    let path = root.path().join("downloads").join(ID).join("初始报告.pdf");

    assert_eq!(std::fs::read(path).unwrap(), PDF_1);
    assert!(matches!(
        downloaded.download,
        BrokerReportDownload::Current { size_bytes: 8, .. }
    ));
    assert!(staging_is_empty(root.path()));
}

#[tokio::test]
async fn readable_filename_is_cross_platform_safe_and_adds_pdf_once() {
    for (title_mode, expected_name) in [
        (3, "行业_公司_更新_跟踪__报告.pdf"),
        (4, "_CON.pdf"),
        (6, "AI 硬件.pdf"),
        (7, "研报.pdf"),
    ] {
        let state = FixtureState::new();
        state.title_mode.store(title_mode, Ordering::SeqCst);
        let (origin, _task) = serve(state).await;
        let root = tempfile::tempdir().unwrap();
        let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
        service.refresh(ACCOUNT).await.unwrap();

        service.download(ACCOUNT, ID).await.unwrap();

        assert!(
            root.path()
                .join("downloads")
                .join(ID)
                .join(expected_name)
                .is_file()
        );
    }
}

#[tokio::test]
async fn dot_prefixed_title_uses_an_ordinary_filename_and_reuses_the_download() {
    let state = FixtureState::new();
    state.title_mode.store(8, Ordering::SeqCst);
    let content_calls = Arc::clone(&state.content_calls);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();

    service.download(ACCOUNT, ID).await.unwrap();
    let calls_after_download = content_calls.load(Ordering::SeqCst);
    service.download(ACCOUNT, ID).await.unwrap();

    assert!(
        root.path()
            .join("downloads")
            .join(ID)
            .join("_.hidden.pdf")
            .is_file()
    );
    assert_eq!(content_calls.load(Ordering::SeqCst), calls_after_download);
}

#[tokio::test]
async fn readable_filename_truncates_utf8_within_the_platform_limit() {
    let state = FixtureState::new();
    state.title_mode.store(5, Ordering::SeqCst);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();

    service.download(ACCOUNT, ID).await.unwrap();

    let filename = std::fs::read_dir(root.path().join("downloads").join(ID))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .file_name()
        .into_string()
        .unwrap();
    assert!(filename.len() <= 255);
    assert!(filename.starts_with('研'));
    assert!(filename.ends_with(".pdf"));
    assert!(filename.is_char_boundary(filename.len()));
}

#[tokio::test]
async fn legacy_version_filename_is_migrated_without_a_network_request() {
    let state = FixtureState::new();
    let content_calls = Arc::clone(&state.content_calls);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    service.download(ACCOUNT, ID).await.unwrap();
    let titled = root.path().join("downloads").join(ID).join("初始报告.pdf");
    let legacy = root
        .path()
        .join("downloads")
        .join(ID)
        .join(format!("{VERSION_1}.pdf"));
    if titled.exists() {
        std::fs::rename(&titled, &legacy).unwrap();
    }
    assert!(legacy.exists());
    let calls_before_migration = content_calls.load(Ordering::SeqCst);

    service.download(ACCOUNT, ID).await.unwrap();

    assert_eq!(std::fs::read(&titled).ok().as_deref(), Some(PDF_1));
    assert!(!legacy.exists());
    assert_eq!(content_calls.load(Ordering::SeqCst), calls_before_migration);
}

#[tokio::test]
async fn corrupt_legacy_file_is_deleted_and_fails_without_download() {
    let state = FixtureState::new();
    let content_calls = Arc::clone(&state.content_calls);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    service.download(ACCOUNT, ID).await.unwrap();
    let titled = root.path().join("downloads").join(ID).join("初始报告.pdf");
    let legacy = root
        .path()
        .join("downloads")
        .join(ID)
        .join(format!("{VERSION_1}.pdf"));
    if titled.exists() {
        std::fs::rename(&titled, &legacy).unwrap();
    }
    assert!(legacy.exists());
    std::fs::write(&legacy, b"%PDF-bad").unwrap();
    let calls_before_repair = content_calls.load(Ordering::SeqCst);

    let error = service.download(ACCOUNT, ID).await.unwrap_err();

    assert_eq!(
        error.to_string(),
        "broker_reports_download_integrity_failed:stored_pdf"
    );
    assert!(!titled.exists());
    assert!(!legacy.exists());
    assert_eq!(content_calls.load(Ordering::SeqCst), calls_before_repair);

    service.download(ACCOUNT, ID).await.unwrap();

    assert_eq!(std::fs::read(&titled).ok().as_deref(), Some(PDF_1));
    assert_eq!(
        content_calls.load(Ordering::SeqCst),
        calls_before_repair + 1
    );
}

#[tokio::test]
async fn unexplained_multiple_ordinary_pdfs_are_preserved_and_rejected() {
    let state = FixtureState::new();
    let content_calls = Arc::clone(&state.content_calls);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    service.download(ACCOUNT, ID).await.unwrap();
    let directory = root.path().join("downloads").join(ID);
    let valid = directory.join("初始报告.pdf");
    let unexplained = directory.join("其他.pdf");
    std::fs::write(&unexplained, PDF_2).unwrap();
    let calls_before_resolution = content_calls.load(Ordering::SeqCst);

    assert!(service.download(ACCOUNT, ID).await.is_err());

    assert!(valid.exists());
    assert!(unexplained.exists());
    assert_eq!(
        content_calls.load(Ordering::SeqCst),
        calls_before_resolution
    );
}

#[tokio::test]
async fn title_only_metadata_changes_do_not_rename_a_valid_download() {
    let state = FixtureState::new();
    let title_mode = Arc::clone(&state.title_mode);
    let content_calls = Arc::clone(&state.content_calls);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    service.download(ACCOUNT, ID).await.unwrap();
    title_mode.store(1, Ordering::SeqCst);
    service.search(ACCOUNT, "修订", None, 50).await.unwrap();
    let calls_before_reuse = content_calls.load(Ordering::SeqCst);

    let report = service.download(ACCOUNT, ID).await.unwrap();

    assert_eq!(report.title, "修订后的标题");
    let titled = root.path().join("downloads").join(ID).join("初始报告.pdf");
    assert_eq!(std::fs::read(&titled).ok().as_deref(), Some(PDF_1));
    assert_eq!(content_calls.load(Ordering::SeqCst), calls_before_reuse);
}

#[tokio::test]
async fn failed_integrity_checks_leave_no_file_or_download_record() {
    for failure in 1..=3 {
        let state = FixtureState::new();
        state.failure.store(failure, Ordering::SeqCst);
        let (origin, _task) = serve(state).await;
        let root = tempfile::tempdir().unwrap();
        let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
        service.refresh(ACCOUNT).await.unwrap();

        assert!(service.download(ACCOUNT, ID).await.is_err());

        assert_eq!(
            service.history(ACCOUNT, None, 50).unwrap().data[0].download,
            BrokerReportDownload::NotDownloaded
        );
        assert_eq!(pdf_files(&root.path().join("downloads")), 0);
        assert!(staging_is_empty(root.path()));
    }
}

#[tokio::test]
async fn database_commit_failure_preserves_the_old_version() {
    let state = FixtureState::new();
    let version = Arc::clone(&state.version);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    service.download(ACCOUNT, ID).await.unwrap();
    let old_path = root.path().join("downloads").join(ID).join("初始报告.pdf");
    version.store(2, Ordering::SeqCst);
    service.search(ACCOUNT, "新版", None, 50).await.unwrap();
    let connection = Connection::open(root.path().join("broker-reports.sqlite3")).unwrap();
    connection
        .execute_batch(
            "CREATE TRIGGER fail_download_commit
             BEFORE UPDATE OF downloaded_content_version ON reports
             BEGIN
               SELECT RAISE(ABORT, 'forced download commit failure');
             END;",
        )
        .unwrap();
    drop(connection);

    assert!(service.download(ACCOUNT, ID).await.is_err());

    let new_path = root.path().join("downloads").join(ID).join("新版报告.pdf");
    assert!(old_path.exists());
    assert!(!new_path.exists());
    assert!(matches!(
        service.history(ACCOUNT, None, 50).unwrap().data[0].download,
        BrokerReportDownload::Outdated {
            ref content_version,
            ..
        } if content_version == VERSION_1
    ));
}

#[tokio::test]
async fn same_title_database_commit_failure_preserves_the_old_pdf() {
    let state = FixtureState::new();
    let version = Arc::clone(&state.version);
    let title_mode = Arc::clone(&state.title_mode);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    service.download(ACCOUNT, ID).await.unwrap();
    let ordinary = root.path().join("downloads").join(ID).join("初始报告.pdf");
    version.store(2, Ordering::SeqCst);
    title_mode.store(2, Ordering::SeqCst);
    service.search(ACCOUNT, "初始", None, 50).await.unwrap();
    let connection = Connection::open(root.path().join("broker-reports.sqlite3")).unwrap();
    connection
        .execute_batch(
            "CREATE TRIGGER fail_same_title_download_commit
             BEFORE UPDATE OF downloaded_content_version ON reports
             BEGIN
               SELECT RAISE(ABORT, 'forced download commit failure');
             END;",
        )
        .unwrap();
    drop(connection);

    assert!(service.download(ACCOUNT, ID).await.is_err());

    assert_eq!(std::fs::read(&ordinary).ok().as_deref(), Some(PDF_1));
    assert!(matches!(
        service.history(ACCOUNT, None, 50).unwrap().data[0].download,
        BrokerReportDownload::Outdated {
            ref content_version,
            ..
        } if content_version == VERSION_1
    ));
    assert!(
        std::fs::read_dir(ordinary.parent().unwrap())
            .unwrap()
            .all(|entry| !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".previous-"))
    );
}

#[tokio::test]
async fn database_commit_failure_preserves_an_unrecorded_matching_shared_pdf() {
    let state = FixtureState::new();
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    let ordinary = root.path().join("downloads").join(ID).join("初始报告.pdf");
    std::fs::create_dir_all(ordinary.parent().unwrap()).unwrap();
    std::fs::write(&ordinary, PDF_1).unwrap();
    let connection = Connection::open(root.path().join("broker-reports.sqlite3")).unwrap();
    connection
        .execute_batch(
            "CREATE TRIGGER fail_unrecorded_download_commit
             BEFORE UPDATE OF downloaded_content_version ON reports
             BEGIN
               SELECT RAISE(ABORT, 'forced download commit failure');
             END;",
        )
        .unwrap();
    drop(connection);

    assert!(service.download(ACCOUNT, ID).await.is_err());

    assert_eq!(std::fs::read(&ordinary).ok().as_deref(), Some(PDF_1));
    assert_eq!(
        service.history(ACCOUNT, None, 50).unwrap().data[0].download,
        BrokerReportDownload::NotDownloaded
    );
}

#[tokio::test]
async fn sqlite_old_and_only_matching_recovery_restores_old_pdf() {
    let state = FixtureState::new();
    let content_calls = Arc::clone(&state.content_calls);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    service.download(ACCOUNT, ID).await.unwrap();
    let directory = root.path().join("downloads").join(ID);
    let ordinary = directory.join("初始报告.pdf");
    let legacy = directory.join(format!("{VERSION_1}.pdf"));
    let recovery = directory.join(format!(".previous-{VERSION_1}.pdf"));
    let current = if ordinary.exists() {
        &ordinary
    } else {
        &legacy
    };
    std::fs::rename(current, &recovery).unwrap();
    let calls_before_recovery = content_calls.load(Ordering::SeqCst);

    service.download(ACCOUNT, ID).await.unwrap();

    assert_eq!(std::fs::read(&ordinary).ok().as_deref(), Some(PDF_1));
    assert!(!recovery.exists());
    assert_eq!(content_calls.load(Ordering::SeqCst), calls_before_recovery);
}

#[tokio::test]
async fn sqlite_old_discards_uncommitted_new_pdf_and_restores_recovery() {
    let state = FixtureState::new();
    let content_calls = Arc::clone(&state.content_calls);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    service.download(ACCOUNT, ID).await.unwrap();
    let directory = root.path().join("downloads").join(ID);
    let ordinary = directory.join("初始报告.pdf");
    let legacy = directory.join(format!("{VERSION_1}.pdf"));
    let recovery = directory.join(format!(".previous-{VERSION_1}.pdf"));
    let current = if ordinary.exists() {
        &ordinary
    } else {
        &legacy
    };
    std::fs::rename(current, &recovery).unwrap();
    std::fs::write(&ordinary, PDF_2).unwrap();
    let calls_before_recovery = content_calls.load(Ordering::SeqCst);

    service.download(ACCOUNT, ID).await.unwrap();

    assert_eq!(std::fs::read(&ordinary).ok().as_deref(), Some(PDF_1));
    assert!(!recovery.exists());
    assert_eq!(content_calls.load(Ordering::SeqCst), calls_before_recovery);
}

#[tokio::test]
async fn sqlite_new_keeps_matching_new_pdf_and_removes_old_recovery() {
    let state = FixtureState::new();
    let version = Arc::clone(&state.version);
    let content_calls = Arc::clone(&state.content_calls);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    service.download(ACCOUNT, ID).await.unwrap();
    version.store(2, Ordering::SeqCst);
    service.search(ACCOUNT, "新版", None, 50).await.unwrap();
    service.download(ACCOUNT, ID).await.unwrap();
    let directory = root.path().join("downloads").join(ID);
    let ordinary = directory.join("新版报告.pdf");
    let recovery = directory.join(format!(".previous-{VERSION_1}.pdf"));
    std::fs::write(&recovery, PDF_1).unwrap();
    let calls_before_recovery = content_calls.load(Ordering::SeqCst);

    service.download(ACCOUNT, ID).await.unwrap();

    assert_eq!(std::fs::read(&ordinary).ok().as_deref(), Some(PDF_2));
    assert!(!recovery.exists());
    assert_eq!(content_calls.load(Ordering::SeqCst), calls_before_recovery);
}

#[tokio::test]
async fn startup_removes_staging_but_preserves_unowned_and_recorded_pdfs() {
    let state = FixtureState::new();
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    service.download(ACCOUNT, ID).await.unwrap();
    drop(service);
    let recorded = root.path().join("downloads").join(ID).join("初始报告.pdf");
    let orphan = root
        .path()
        .join("downloads")
        .join(ORPHAN_ID)
        .join("孤立报告.pdf");
    std::fs::create_dir_all(orphan.parent().unwrap()).unwrap();
    std::fs::write(&orphan, PDF_2).unwrap();
    std::fs::write(root.path().join("staging/leftover.part"), b"partial").unwrap();

    let reopened = BrokerReportService::open(root.path(), hub(&origin)).unwrap();

    assert!(recorded.exists());
    assert!(orphan.exists());
    assert!(staging_is_empty(root.path()));
    assert!(matches!(
        reopened.history(ACCOUNT, None, 50).unwrap().data[0].download,
        BrokerReportDownload::Current { .. }
    ));
}

#[tokio::test]
async fn startup_keeps_session_cache_database_and_downloads() {
    let state = FixtureState::new();
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    service.download(ACCOUNT, ID).await.unwrap();
    drop(service);

    let downloaded = root.path().join("downloads").join(ID).join("初始报告.pdf");
    let cached = root
        .path()
        .join("session-cache")
        .join(ID)
        .join(format!("{VERSION_1}.pdf"));
    std::fs::create_dir_all(cached.parent().unwrap()).unwrap();
    std::fs::write(&cached, PDF_1).unwrap();

    let reopened = BrokerReportService::open(root.path(), hub(&origin)).unwrap();

    assert!(cached.exists());
    assert!(downloaded.exists());
    assert!(root.path().join("broker-reports.sqlite3").exists());
    assert!(matches!(
        reopened.history(ACCOUNT, None, 50).unwrap().data[0].download,
        BrokerReportDownload::Current { .. }
    ));
}

#[tokio::test]
async fn prepare_file_reuses_a_verified_download_without_another_content_request() {
    let state = FixtureState::new();
    let content_calls = Arc::clone(&state.content_calls);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();
    service.download(ACCOUNT, ID).await.unwrap();
    let calls_before = content_calls.load(Ordering::SeqCst);

    let first = service.prepare_file(ACCOUNT, ID).await.unwrap();
    let second = service.prepare_file(ACCOUNT, ID).await.unwrap();

    assert_eq!(first, second);
    assert!(first.is_absolute());
    assert!(first.is_file());
    assert_eq!(std::fs::read(first).unwrap(), PDF_1);
    assert_eq!(content_calls.load(Ordering::SeqCst), calls_before);
}

#[tokio::test]
async fn prepare_file_downloads_a_missing_report_and_returns_a_readable_pdf() {
    let state = FixtureState::new();
    let content_calls = Arc::clone(&state.content_calls);
    let (origin, _task) = serve(state).await;
    let root = tempfile::tempdir().unwrap();
    let service = BrokerReportService::open(root.path(), hub(&origin)).unwrap();
    service.refresh(ACCOUNT).await.unwrap();

    let path = service.prepare_file(ACCOUNT, ID).await.unwrap();

    assert!(path.is_absolute());
    assert!(path.is_file());
    assert_eq!(std::fs::read(path).unwrap(), PDF_1);
    assert_eq!(content_calls.load(Ordering::SeqCst), 1);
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
    Json(metadata_page(
        state.version.load(Ordering::SeqCst),
        state.title_mode.load(Ordering::SeqCst),
    ))
}

async fn content(State(state): State<FixtureState>) -> Response<Body> {
    state.content_calls.fetch_add(1, Ordering::SeqCst);
    let version = state.version.load(Ordering::SeqCst);
    let failure = state.failure.load(Ordering::SeqCst);
    let expected_bytes = if version == 1 { PDF_1 } else { PDF_2 };
    let bytes = if failure == 3 {
        b"XXXXXXXX".as_slice()
    } else {
        expected_bytes
    };
    let expected_version = if version == 1 { VERSION_1 } else { VERSION_2 };
    let response_version = if failure == 2 {
        VERSION_2
    } else {
        expected_version
    };
    let sha256 = if failure == 1 {
        "0".repeat(64)
    } else {
        hex::encode(Sha256::digest(bytes))
    };
    let mut response = Response::new(Body::from(bytes));
    *response.status_mut() = StatusCode::OK;
    let headers = response.headers_mut();
    headers.insert("content-type", "application/pdf".parse().unwrap());
    headers.insert("content-length", bytes.len().into());
    headers.insert(
        "x-catalyst-content-version",
        response_version.parse().unwrap(),
    );
    headers.insert("x-catalyst-content-sha256", sha256.parse().unwrap());
    response
}

fn assert_download(root: &std::path::Path, expected_name: &str, expected: &[u8]) {
    let path = root.join("downloads").join(ID).join(expected_name);
    assert!(path.is_absolute());
    assert!(path.is_file());
    assert_eq!(
        path.extension().and_then(|value| value.to_str()),
        Some("pdf")
    );
    assert_eq!(
        path.file_name().and_then(|value| value.to_str()),
        Some(expected_name)
    );
    let bytes = std::fs::read(path).unwrap();
    assert_eq!(bytes, expected);
    assert!(bytes.starts_with(b"%PDF-"));
    assert_eq!(
        hex::encode(Sha256::digest(&bytes)),
        hex::encode(Sha256::digest(expected))
    );
}

fn metadata_page(version: usize, title_mode: usize) -> Value {
    let title = match title_mode {
        1 => "修订后的标题".to_owned(),
        2 => "初始报告".to_owned(),
        3 => "行业/公司:更新\\跟踪?\n报告.PDF".to_owned(),
        4 => "CON".to_owned(),
        5 => "研".repeat(100),
        6 => "AI 硬件.PDF".to_owned(),
        7 => "...".to_owned(),
        8 => ".hidden".to_owned(),
        _ if version == 1 => "初始报告".to_owned(),
        _ => "新版报告".to_owned(),
    };
    json!({
        "data": [{
            "id": ID,
            "title": title,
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
        "changeCursor": format!("change-{version}-{title_mode}")
    })
}

fn staging_is_empty(root: &std::path::Path) -> bool {
    std::fs::read_dir(root.join("staging"))
        .unwrap()
        .next()
        .is_none()
}

fn pdf_files(root: &std::path::Path) -> usize {
    if !root.exists() {
        return 0;
    }
    std::fs::read_dir(root)
        .unwrap()
        .map(|entry| {
            let path = entry.unwrap().path();
            if path.is_dir() {
                pdf_files(&path)
            } else {
                usize::from(path.extension().and_then(|value| value.to_str()) == Some("pdf"))
            }
        })
        .sum()
}

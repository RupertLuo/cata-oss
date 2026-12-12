use std::collections::HashMap;

#[path = "support/followed_companies_update_fake.rs"]
#[allow(dead_code)]
mod update_fake;
use update_fake::*;

use catalyst_selected_channel::followed_companies::{
    CompanyModule, FollowedCompaniesServiceError, FollowedCompaniesStore, QccLoginState,
    QccOperationGate, UpdateErrorCode, UpdateRunState, UpdateStatus, UpdateStatusState,
    WorkflowError,
};
use rusqlite::{Connection, params};

const CODE_A: &str = "9144030071526726XG";

#[tokio::test]
async fn user_action_restarts_only_the_unfinished_table_module_in_the_same_run() {
    let fixture = Fixture::new();
    fixture
        .qcc
        .set_pages(CODE_A, CompanyModule::Shareholders, 2);
    fixture.qcc.fail_next_advance(
        CODE_A,
        CompanyModule::Shareholders,
        WorkflowError::HumanVerificationRequired,
    );

    let started = fixture.service.start_update().unwrap();
    let waiting = wait_for_waiting(&fixture.service).await;
    assert_eq!(waiting.run_id, started.run_id);
    assert_eq!(waiting.current_module, Some(CompanyModule::Shareholders));
    assert_eq!(
        waiting.error_code,
        Some(UpdateErrorCode::HumanVerificationRequired)
    );
    let occurred_at_ms = waiting
        .failure_occurred_at_ms
        .expect("waiting status retains the observed failure time");
    let stored_failure: String = Connection::open(&fixture.database_path)
        .unwrap()
        .query_row(
            "SELECT failure_json FROM followed_company_update_runs WHERE run_id=?1",
            [&waiting.run_id],
            |row| row.get(0),
        )
        .unwrap();
    let stored_failure: serde_json::Value = serde_json::from_str(&stored_failure).unwrap();
    assert_eq!(stored_failure["code"], "human_verification_required");
    assert_eq!(stored_failure["occurredAtMs"], occurred_at_ms);
    assert_eq!(
        staging_count(
            &fixture.database_path,
            &waiting.run_id,
            CompanyModule::Shareholders
        ),
        0
    );
    assert_eq!(
        fixture
            .service
            .resume_update("stale-run")
            .await
            .unwrap_err(),
        FollowedCompaniesServiceError::UpdateNotWaiting
    );

    fixture
        .service
        .resume_update(&waiting.run_id)
        .await
        .unwrap();
    let terminal = wait_for_terminal(&fixture.service).await;

    assert_eq!(terminal.state, UpdateStatusState::Succeeded);
    let retained_failure: Option<String> = Connection::open(&fixture.database_path)
        .unwrap()
        .query_row(
            "SELECT failure_json FROM followed_company_update_runs WHERE run_id=?1",
            [&waiting.run_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(retained_failure, None);
    let actions = fixture.qcc.action_order();
    assert_eq!(
        actions.iter().filter(|action| *action == "direct").count(),
        1
    );
    assert_eq!(actions.iter().filter(|action| *action == "open").count(), 2);
    assert_eq!(
        actions
            .iter()
            .filter(|action| *action == "read:shareholders")
            .count(),
        2
    );
}

#[tokio::test]
async fn failed_manual_check_stays_waiting_and_stop_cancels_the_same_run() {
    let fixture = Fixture::new();
    fixture.qcc.set_login(QccLoginState::Captcha);
    fixture.service.start_update().unwrap();
    let waiting = wait_for_waiting(&fixture.service).await;
    let original_failure_at_ms = waiting.failure_occurred_at_ms.unwrap();
    fixture.qcc.set_login(QccLoginState::LoggedOut);

    let still_waiting = fixture
        .service
        .resume_update(&waiting.run_id)
        .await
        .unwrap();
    assert_eq!(still_waiting.state, UpdateStatusState::WaitingForUser);
    assert_eq!(
        still_waiting.error_code,
        Some(UpdateErrorCode::LoginRequired)
    );
    let retried_failure_at_ms = still_waiting.failure_occurred_at_ms.unwrap();
    assert!(retried_failure_at_ms >= original_failure_at_ms);
    let stored_failure: String = Connection::open(&fixture.database_path)
        .unwrap()
        .query_row(
            "SELECT failure_json FROM followed_company_update_runs WHERE run_id=?1",
            [&waiting.run_id],
            |row| row.get(0),
        )
        .unwrap();
    let stored_failure: serde_json::Value = serde_json::from_str(&stored_failure).unwrap();
    assert_eq!(stored_failure["code"], "login_required");
    assert_eq!(stored_failure["occurredAtMs"], retried_failure_at_ms);

    fixture.service.stop_update().unwrap();
    assert_eq!(
        wait_for_terminal(&fixture.service).await.state,
        UpdateStatusState::Cancelled
    );
}

#[tokio::test]
async fn shutdown_while_waiting_is_persisted_as_interrupted() {
    let fixture = Fixture::new();
    fixture.qcc.set_login(QccLoginState::Captcha);
    fixture.service.start_update().unwrap();
    wait_for_waiting(&fixture.service).await;

    fixture.service.shutdown().await;

    assert_eq!(
        fixture.service.update_status().unwrap().state,
        UpdateStatusState::Interrupted
    );
    let state: String = Connection::open(&fixture.database_path)
        .unwrap()
        .query_row(
            "SELECT state FROM followed_company_update_runs ORDER BY started_at_ms DESC LIMIT 1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(state, "interrupted");
}

struct Fixture {
    _root: tempfile::TempDir,
    database_path: std::path::PathBuf,
    qcc: std::sync::Arc<FakeUpdateQcc>,
    service: catalyst_selected_channel::followed_companies::FollowedCompaniesService,
}

impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
        store
            .follow(company(CODE_A, "key-a", "企业甲"), 10)
            .unwrap();
        let database_path = store.database_path().to_owned();
        let runtime = std::sync::Arc::new(TestRuntime::default());
        let qcc = std::sync::Arc::new(FakeUpdateQcc::new(HashMap::from([(
            CODE_A.to_owned(),
            ("key-a".to_owned(), "企业甲".to_owned()),
        )])));
        let service = update_service(
            store,
            qcc.clone(),
            QccOperationGate::new(runtime.clone()),
            runtime,
        );
        Self {
            _root: root,
            database_path,
            qcc,
            service,
        }
    }
}

async fn wait_for_waiting(
    service: &catalyst_selected_channel::followed_companies::FollowedCompaniesService,
) -> UpdateStatus {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let status = service.update_status().unwrap();
            if status.state == UpdateStatusState::WaitingForUser {
                break status;
            }
            assert_eq!(status.state, UpdateRunState::Running);
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("update must wait for user action")
}

fn staging_count(path: &std::path::Path, run_id: &str, module: CompanyModule) -> i64 {
    Connection::open(path)
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM followed_company_staging_rows
             WHERE run_id=?1 AND unified_social_credit_code=?2 AND module=?3",
            params![run_id, CODE_A, module.as_str()],
            |row| row.get(0),
        )
        .unwrap()
}

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

#[path = "support/followed_companies_update_fake.rs"]
mod update_fake;
use update_fake::*;

use catalyst_selected_channel::followed_companies::{
    CompanyModule, FollowedCompaniesStore, QccDirectModuleState, QccLoginState, QccOperationGate,
    QccWorkflow, UpdateRunState,
};
use rusqlite::Connection;

const CODE_A: &str = "9144030071526726XG";
const CODE_B: &str = "911103026605015136";
const UPDATE_MODULES: [CompanyModule; 11] = [
    CompanyModule::Overview,
    CompanyModule::Registration,
    CompanyModule::RiskOverview,
    CompanyModule::ActualController,
    CompanyModule::Shareholders,
    CompanyModule::KeyPersonnel,
    CompanyModule::OutwardInvestments,
    CompanyModule::ControlledCompanies,
    CompanyModule::ChangeRecords,
    CompanyModule::Branches,
    CompanyModule::PeerAnalysis,
];

#[tokio::test(flavor = "current_thread")]
async fn stop_before_the_worker_first_runs_dispatches_zero_browser_commands() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    store
        .follow(company(CODE_A, "key-a", "企业甲"), 10)
        .unwrap();
    let runtime = Arc::new(TestRuntime::default());
    let browser = Arc::new(CommandBoundaryPort::default());
    let service = update_service(
        store,
        Arc::new(QccWorkflow::new(browser.clone())),
        QccOperationGate::new(runtime.clone()),
        runtime,
    );

    service.start_update().unwrap();
    service.stop_update().unwrap();
    assert_eq!(
        wait_for_terminal(&service).await.state,
        UpdateRunState::Cancelled
    );
    assert_eq!(browser.command_count(), 0);
}

#[tokio::test(flavor = "current_thread")]
async fn an_empty_update_is_successful_even_if_stop_wins_scheduling() {
    assert_empty_update_stop_is_successful().await;
}

#[tokio::test]
async fn stop_during_a_real_browser_command_prevents_every_followup_command() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    store
        .follow(company(CODE_A, "key-a", "企业甲"), 10)
        .unwrap();
    let runtime = Arc::new(TestRuntime::default());
    let browser = Arc::new(CommandBoundaryPort::default());
    let service = update_service(
        store,
        Arc::new(QccWorkflow::new(browser.clone())),
        QccOperationGate::new(runtime.clone()),
        runtime,
    );

    service.start_update().unwrap();
    browser.wait_until_second_started().await;
    service.stop_update().unwrap();
    browser.release_second();
    assert_eq!(
        wait_for_terminal(&service).await.state,
        UpdateRunState::Cancelled
    );
    assert_eq!(browser.command_count(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_between_guard_check_and_first_poll_prevents_the_request() {
    assert_stop_before_first_poll_prevents_request().await;
}

#[test]
fn identity_gate_commits_overview_and_registration_in_one_transaction() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    store
        .follow(company(CODE_A, "key-a", "企业甲"), 10)
        .unwrap();
    store
        .begin_followed_update_run(
            "run-identity",
            &[CompanyModule::Overview, CompanyModule::Registration],
            20,
        )
        .unwrap();
    for module in [CompanyModule::Overview, CompanyModule::Registration] {
        store
            .begin_update_module("run-identity", CODE_A, module, 21)
            .unwrap();
        store
            .stage_rows("run-identity", CODE_A, module, 0, &[direct_row(module)])
            .unwrap();
        store
            .finalize_staging("run-identity", CODE_A, module, 1, "direct:complete")
            .unwrap();
    }
    let connection = Connection::open(store.database_path()).unwrap();
    connection
        .execute_batch(
            "CREATE TRIGGER reject_registration_identity
             BEFORE INSERT ON followed_company_snapshots
             WHEN NEW.module='registration'
             BEGIN SELECT RAISE(ABORT, 'synthetic identity failure'); END;",
        )
        .unwrap();
    drop(connection);

    assert!(
        store
            .commit_identity_modules("run-identity", CODE_A, 1, 30)
            .is_err()
    );

    let connection = Connection::open(store.database_path()).unwrap();
    let current_count: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM followed_company_snapshots
             WHERE unified_social_credit_code=?1
               AND module IN ('overview','registration')",
            [CODE_A],
            |row| row.get(0),
        )
        .unwrap();
    let states = connection
        .prepare(
            "SELECT module,state FROM followed_company_update_run_modules
             WHERE run_id='run-identity' ORDER BY module",
        )
        .unwrap()
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(current_count, 0);
    assert_eq!(
        states,
        [
            ("overview".to_owned(), "running".to_owned()),
            ("registration".to_owned(), "running".to_owned()),
        ]
    );
}

#[test]
fn lifecycle_rejects_missing_modules_and_terminal_resurrection() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    store
        .follow(company(CODE_A, "key-a", "企业甲"), 10)
        .unwrap();
    store
        .begin_followed_update_run("missing-module", &[CompanyModule::Overview], 20)
        .unwrap();
    assert!(
        store
            .begin_update_module("missing-module", CODE_A, CompanyModule::Registration, 21)
            .is_err()
    );

    store
        .begin_followed_update_run("terminal-run", &UPDATE_MODULES, 30)
        .unwrap();
    let connection = Connection::open(store.database_path()).unwrap();
    connection
        .execute(
            "UPDATE followed_company_update_runs SET state='succeeded',finished_at_ms=31
             WHERE run_id='terminal-run'",
            [],
        )
        .unwrap();
    connection
        .execute(
            "UPDATE followed_company_update_run_companies
             SET state='succeeded',finished_at_ms=31 WHERE run_id='terminal-run'",
            [],
        )
        .unwrap();
    drop(connection);
    assert!(
        store
            .begin_update_module("terminal-run", CODE_A, CompanyModule::Overview, 32)
            .is_err()
    );
}

#[test]
fn lifecycle_rejects_company_and_run_terminal_states_that_disagree_with_children() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    store
        .follow(company(CODE_A, "key-a", "企业甲"), 10)
        .unwrap();

    for (run_id, company_state) in [
        ("partial-without-failure", UpdateRunState::Partial),
        ("success-with-failure", UpdateRunState::Succeeded),
    ] {
        store
            .begin_followed_update_run(run_id, &UPDATE_MODULES, 20)
            .unwrap();
        let connection = Connection::open(store.database_path()).unwrap();
        connection
            .execute(
                "UPDATE followed_company_update_run_modules
                 SET state='succeeded',result_kind='ready',complete=1,finished_at_ms=21
                 WHERE run_id=?1",
                [run_id],
            )
            .unwrap();
        if company_state == UpdateRunState::Succeeded {
            connection
                .execute(
                    "UPDATE followed_company_update_run_modules
                     SET state='failed',result_kind='unavailable',error_code='module_unavailable'
                     WHERE run_id=?1 AND module='shareholders'",
                    [run_id],
                )
                .unwrap();
        }
        drop(connection);
        assert!(
            store
                .finish_update_company(run_id, CODE_A, company_state, None, 22)
                .is_err()
        );
    }

    store
        .begin_followed_update_run("run-mismatch", &UPDATE_MODULES, 30)
        .unwrap();
    let connection = Connection::open(store.database_path()).unwrap();
    connection
        .execute(
            "UPDATE followed_company_update_run_modules
             SET state='cancelled',error_code='module_failed',finished_at_ms=31
             WHERE run_id='run-mismatch'",
            [],
        )
        .unwrap();
    connection
        .execute(
            "UPDATE followed_company_update_run_companies
             SET state='failed',error_code='module_failed',finished_at_ms=31
             WHERE run_id='run-mismatch'",
            [],
        )
        .unwrap();
    connection
        .execute(
            "UPDATE followed_company_update_runs SET completed_companies=1
             WHERE run_id='run-mismatch'",
            [],
        )
        .unwrap();
    drop(connection);
    assert!(
        store
            .finish_update_run("run-mismatch", UpdateRunState::Succeeded, None, 32)
            .is_err()
    );
}

#[test]
fn cancellation_requires_active_children_and_cannot_replace_success() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    store
        .follow(company(CODE_A, "key-a", "企业甲"), 10)
        .unwrap();
    store
        .begin_followed_update_run("completed-run", &UPDATE_MODULES, 20)
        .unwrap();
    let connection = Connection::open(store.database_path()).unwrap();
    connection
        .execute(
            "UPDATE followed_company_update_run_modules
             SET state='succeeded',result_kind='ready',complete=1,finished_at_ms=21
             WHERE run_id='completed-run'",
            [],
        )
        .unwrap();
    drop(connection);

    assert!(
        store
            .finish_update_company(
                "completed-run",
                CODE_A,
                UpdateRunState::Cancelled,
                Some("user_cancelled"),
                22,
            )
            .is_err()
    );
    store
        .finish_update_company("completed-run", CODE_A, UpdateRunState::Succeeded, None, 22)
        .unwrap();
    assert!(
        store
            .finish_update_company("completed-run", CODE_A, UpdateRunState::Succeeded, None, 23,)
            .is_err()
    );
    assert!(
        store
            .finish_update_run(
                "completed-run",
                UpdateRunState::Cancelled,
                Some("user_cancelled"),
                24,
            )
            .is_err()
    );
    store
        .finish_update_run("completed-run", UpdateRunState::Succeeded, None, 24)
        .unwrap();
    assert!(
        store
            .finish_update_run("completed-run", UpdateRunState::Succeeded, None, 25)
            .is_err()
    );

    store.begin_update_run("empty-run", &[], 30).unwrap();
    assert!(
        store
            .finish_update_run(
                "empty-run",
                UpdateRunState::Cancelled,
                Some("user_cancelled"),
                31,
            )
            .is_err()
    );
    store
        .finish_update_run("empty-run", UpdateRunState::Succeeded, None, 31)
        .unwrap();
}

#[tokio::test]
async fn update_uses_a_fixed_serial_queue_and_reads_seventy_five_pages() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    store
        .follow(company(CODE_B, "key-b", "企业乙"), 10)
        .unwrap();
    store
        .follow(company(CODE_A, "key-a", "企业甲"), 20)
        .unwrap();
    let runtime = Arc::new(TestRuntime::default());
    let qcc = Arc::new(FakeUpdateQcc::new(HashMap::from([
        (CODE_A.to_owned(), ("key-a".to_owned(), "企业甲".to_owned())),
        (CODE_B.to_owned(), ("key-b".to_owned(), "企业乙".to_owned())),
    ])));
    qcc.block_first_company();
    qcc.set_pages(CODE_A, CompanyModule::ChangeRecords, 75);
    let service = update_service(
        store,
        qcc.clone(),
        QccOperationGate::new(runtime.clone()),
        runtime,
    );

    assert_eq!(
        service.start_update().unwrap().state,
        UpdateRunState::Running
    );
    qcc.wait_until_first_company_started().await;
    service.unfollow(CODE_B).unwrap();
    qcc.release_first_company();
    let terminal = wait_for_terminal(&service).await;

    assert_eq!(terminal.state, UpdateRunState::Succeeded);
    assert_eq!(qcc.company_order(), [CODE_A, CODE_B]);
    assert_eq!(qcc.page_reads(CODE_A, CompanyModule::ChangeRecords), 75);
    let empty_snapshots: i64 = Connection::open(root.path().join("followed-companies-v1.sqlite3"))
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM followed_company_snapshots
             WHERE unified_social_credit_code=?1
               AND module IN ('risk_overview','branches') AND result_kind='empty'",
            [CODE_A],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(empty_snapshots, 2);
}

#[tokio::test]
async fn observer_publishes_the_complete_module_order_and_terminal_snapshot() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    store
        .follow(company(CODE_A, "key-a", "企业甲"), 10)
        .unwrap();
    let runtime = Arc::new(TestRuntime::default());
    let qcc = Arc::new(FakeUpdateQcc::new(HashMap::from([(
        CODE_A.to_owned(),
        ("key-a".to_owned(), "企业甲".to_owned()),
    )])));
    let observed = Arc::new(Mutex::new(Vec::new()));
    let observer: Arc<dyn catalyst_selected_channel::followed_companies::UpdateObserver> = {
        let observed = observed.clone();
        Arc::new(move |status| observed.lock().unwrap().push(status))
    };
    let service = update_service_with_observer(
        store,
        qcc,
        QccOperationGate::new(runtime.clone()),
        runtime,
        observer,
    );

    service.start_update().unwrap();
    wait_for_terminal(&service).await;
    let snapshots = observed.lock().unwrap();
    let module_order = snapshots
        .iter()
        .filter_map(|status| status.current_module)
        .fold(Vec::new(), |mut modules, module| {
            if modules.last() != Some(&module) {
                modules.push(module);
            }
            modules
        });

    assert_eq!(module_order, UPDATE_MODULES);
    assert_eq!(snapshots.first().unwrap().state, UpdateRunState::Running);
    assert_eq!(snapshots.last().unwrap().state, UpdateRunState::Succeeded);
    assert!(snapshots.last().unwrap().current_company_name.is_none());
    assert!(!format!("{snapshots:?}").contains("key-a"));
}

#[tokio::test]
async fn stop_waits_for_the_current_browser_command_then_dispatches_nothing_else() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    store
        .follow(company(CODE_B, "key-b", "企业乙"), 10)
        .unwrap();
    store
        .follow(company(CODE_A, "key-a", "企业甲"), 20)
        .unwrap();
    let runtime = Arc::new(TestRuntime::default());
    let gate = QccOperationGate::new(runtime.clone());
    let qcc = Arc::new(FakeUpdateQcc::new(HashMap::from([
        (CODE_A.to_owned(), ("key-a".to_owned(), "企业甲".to_owned())),
        (CODE_B.to_owned(), ("key-b".to_owned(), "企业乙".to_owned())),
    ])));
    qcc.set_pages(CODE_A, CompanyModule::ChangeRecords, 3);
    qcc.block_advance(CODE_A, CompanyModule::ChangeRecords);
    let service = update_service(store, qcc.clone(), gate.clone(), runtime);

    service.start_update().unwrap();
    qcc.wait_until_advance_started().await;
    assert_eq!(
        service.start_update().unwrap_err(),
        catalyst_selected_channel::followed_companies::FollowedCompaniesServiceError::QccSessionInUse
    );
    assert!(service.stop_update().unwrap().stop_requested);
    qcc.release_advance();
    let terminal = wait_for_terminal(&service).await;

    assert_eq!(terminal.state, UpdateRunState::Cancelled);
    assert_eq!(terminal.completed_companies, 0);
    assert_eq!(qcc.page_reads(CODE_A, CompanyModule::ChangeRecords), 2);
    assert_eq!(qcc.company_order(), [CODE_A]);
    assert!(
        gate.acquire_search().is_ok(),
        "terminal cancellation releases the lease"
    );
    let connection = Connection::open(root.path().join("followed-companies-v1.sqlite3")).unwrap();
    let staging: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM followed_company_staging_rows",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(staging, 0);
}

#[tokio::test]
async fn local_failures_continue_but_a_global_browser_failure_stops_the_batch() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    store
        .follow(company(CODE_B, "key-b", "企业乙"), 10)
        .unwrap();
    store
        .follow(company(CODE_A, "key-a", "企业甲"), 20)
        .unwrap();
    let runtime = Arc::new(TestRuntime::default());
    let gate = QccOperationGate::new(runtime.clone());
    let qcc = Arc::new(FakeUpdateQcc::new(HashMap::from([
        (CODE_A.to_owned(), ("key-a".to_owned(), "企业甲".to_owned())),
        (CODE_B.to_owned(), ("key-b".to_owned(), "企业乙".to_owned())),
    ])));
    let service = update_service(store, qcc.clone(), gate.clone(), runtime);

    qcc.set_direct_state(
        CODE_A,
        CompanyModule::RiskOverview,
        QccDirectModuleState::Unavailable,
    );
    service.start_update().unwrap();
    let first = wait_for_terminal(&service).await;
    assert_eq!(first.state, UpdateRunState::Partial);
    assert_eq!(qcc.company_order(), [CODE_A, CODE_B]);
    let unavailable: (String, String) =
        Connection::open(root.path().join("followed-companies-v1.sqlite3"))
            .unwrap()
            .query_row(
                "SELECT state,result_kind FROM followed_company_update_run_modules
         WHERE run_id=?1 AND unified_social_credit_code=?2 AND module='risk_overview'",
                [&first.run_id, CODE_A],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
    assert_eq!(unavailable, ("failed".to_owned(), "unavailable".to_owned()));

    qcc.set_direct_state(
        CODE_A,
        CompanyModule::RiskOverview,
        QccDirectModuleState::Empty,
    );
    qcc.set_identity(CODE_A, identity(CODE_A, "wrong-key", "错误企业"));
    service.start_update().unwrap();
    assert_eq!(
        wait_for_terminal(&service).await.state,
        UpdateRunState::Partial
    );
    assert_eq!(&qcc.company_order()[2..], [CODE_A, CODE_B]);

    qcc.set_identity(CODE_A, identity(CODE_A, "key-a", "企业甲"));
    qcc.fail_table(
        CODE_A,
        CompanyModule::Shareholders,
        catalyst_selected_channel::followed_companies::WorkflowError::ModuleUnavailable,
    );
    service.start_update().unwrap();
    assert_eq!(
        wait_for_terminal(&service).await.state,
        UpdateRunState::Partial
    );
    assert_eq!(&qcc.company_order()[4..], [CODE_A, CODE_B]);

    qcc.fail_table(
        CODE_A,
        CompanyModule::Shareholders,
        catalyst_selected_channel::followed_companies::WorkflowError::BrowserCommandFailed,
    );
    service.start_update().unwrap();
    let terminal = wait_for_terminal(&service).await;
    assert_eq!(terminal.state, UpdateRunState::Failed);
    let persisted_completed: i64 =
        Connection::open(root.path().join("followed-companies-v1.sqlite3"))
            .unwrap()
            .query_row(
                "SELECT completed_companies FROM followed_company_update_runs WHERE run_id=?1",
                [&terminal.run_id],
                |row| row.get(0),
            )
            .unwrap();
    assert_eq!((terminal.completed_companies, persisted_completed), (1, 1));
    assert_eq!(&qcc.company_order()[6..], [CODE_A]);
    assert!(gate.acquire_search().is_ok());
}

#[tokio::test]
async fn duplicate_marker_and_total_faults_never_replace_the_last_complete_snapshot() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    store
        .follow(company(CODE_A, "key-a", "企业甲"), 10)
        .unwrap();
    let runtime = Arc::new(TestRuntime::default());
    let qcc = Arc::new(FakeUpdateQcc::new(HashMap::from([(
        CODE_A.to_owned(),
        ("key-a".to_owned(), "企业甲".to_owned()),
    )])));
    qcc.set_pages(CODE_A, CompanyModule::ChangeRecords, 3);
    let service = update_service(
        store,
        qcc.clone(),
        QccOperationGate::new(runtime.clone()),
        runtime,
    );
    service.start_update().unwrap();
    assert_eq!(
        wait_for_terminal(&service).await.state,
        UpdateRunState::Succeeded
    );

    let mut duplicate = qcc.page(CODE_A, CompanyModule::ChangeRecords, 1);
    duplicate.page_marker = "2/3".to_owned();
    qcc.override_page(CODE_A, CompanyModule::ChangeRecords, 2, duplicate);
    service.start_update().unwrap();
    assert_eq!(
        wait_for_terminal(&service).await.state,
        UpdateRunState::Partial
    );

    let mut skipped = qcc.page(CODE_A, CompanyModule::ChangeRecords, 2);
    skipped.page_marker = "3/3".to_owned();
    qcc.override_page(CODE_A, CompanyModule::ChangeRecords, 2, skipped);
    service.start_update().unwrap();
    assert_eq!(
        wait_for_terminal(&service).await.state,
        UpdateRunState::Partial
    );

    let mut conflicting_total = qcc.page(CODE_A, CompanyModule::ChangeRecords, 2);
    conflicting_total.public_total = 4;
    qcc.override_page(CODE_A, CompanyModule::ChangeRecords, 2, conflicting_total);
    service.start_update().unwrap();
    assert_eq!(
        wait_for_terminal(&service).await.state,
        UpdateRunState::Partial
    );

    let mut wrong_title = qcc.page(CODE_A, CompanyModule::ChangeRecords, 2);
    wrong_title.module_title = "股东信息".to_owned();
    wrong_title.public_total = 3;
    wrong_title.page_marker = "2/3".to_owned();
    wrong_title.rows = vec![vec!["2026-01-02".to_owned(), "项目2".to_owned()]];
    qcc.override_page(CODE_A, CompanyModule::ChangeRecords, 2, wrong_title);
    service.start_update().unwrap();
    assert_eq!(
        wait_for_terminal(&service).await.state,
        UpdateRunState::Partial
    );

    let connection = Connection::open(root.path().join("followed-companies-v1.sqlite3")).unwrap();
    let (current, staging): (i64, i64) = connection
        .query_row(
            "SELECT
               (SELECT COUNT(*) FROM followed_company_rows
                WHERE unified_social_credit_code=?1 AND module='change_records'),
               (SELECT COUNT(*) FROM followed_company_staging_rows)",
            [CODE_A],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!((current, staging), (3, 0));
}

#[tokio::test]
async fn an_abnormal_worker_is_terminal_and_releases_the_update_lease() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    store
        .follow(company(CODE_A, "key-a", "企业甲"), 10)
        .unwrap();
    let runtime = Arc::new(TestRuntime::default());
    let gate = QccOperationGate::new(runtime.clone());
    let qcc = Arc::new(FakeUpdateQcc::new(HashMap::from([(
        CODE_A.to_owned(),
        ("key-a".to_owned(), "企业甲".to_owned()),
    )])));
    qcc.panic_on_open();
    let service = update_service(store, qcc, gate.clone(), runtime);

    service.start_update().unwrap();
    let terminal = wait_for_terminal(&service).await;

    assert_eq!(terminal.state, UpdateRunState::Failed);
    assert_eq!(
        terminal.error_code,
        Some(catalyst_selected_channel::followed_companies::UpdateErrorCode::TaskFailed)
    );
    assert!(gate.acquire_search().is_ok());
}

#[tokio::test]
async fn a_panic_on_the_second_company_preserves_the_completed_company_count() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    store
        .follow(company(CODE_B, "key-b", "企业乙"), 10)
        .unwrap();
    store
        .follow(company(CODE_A, "key-a", "企业甲"), 20)
        .unwrap();
    let runtime = Arc::new(TestRuntime::default());
    let gate = QccOperationGate::new(runtime.clone());
    let qcc = Arc::new(FakeUpdateQcc::new(HashMap::from([
        (CODE_A.to_owned(), ("key-a".to_owned(), "企业甲".to_owned())),
        (CODE_B.to_owned(), ("key-b".to_owned(), "企业乙".to_owned())),
    ])));
    qcc.panic_on_company(CODE_B);
    let service = update_service(store, qcc, gate.clone(), runtime);

    service.start_update().unwrap();
    let terminal = wait_for_terminal(&service).await;

    assert_eq!(terminal.state, UpdateRunState::Failed);
    assert_eq!(terminal.completed_companies, 1);
    assert_eq!(
        terminal.error_code,
        Some(catalyst_selected_channel::followed_companies::UpdateErrorCode::TaskFailed)
    );
    let persisted: (i64, i64) = Connection::open(root.path().join("followed-companies-v1.sqlite3"))
        .unwrap()
        .query_row(
            "SELECT completed_companies,
                        (SELECT COUNT(*) FROM followed_company_update_run_companies
                         WHERE run_id=?1 AND state='succeeded')
                 FROM followed_company_update_runs WHERE run_id=?1",
            [&terminal.run_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(persisted, (1, 1));
    assert!(gate.acquire_search().is_ok());
}

#[tokio::test]
async fn all_company_failures_fail_the_run_while_mixed_outcomes_are_partial() {
    for (fail_b, expected) in [
        (true, UpdateRunState::Failed),
        (false, UpdateRunState::Partial),
    ] {
        let root = tempfile::tempdir().unwrap();
        let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
        store
            .follow(company(CODE_B, "key-b", "企业乙"), 10)
            .unwrap();
        store
            .follow(company(CODE_A, "key-a", "企业甲"), 20)
            .unwrap();
        let runtime = Arc::new(TestRuntime::default());
        let qcc = Arc::new(FakeUpdateQcc::new(HashMap::from([
            (CODE_A.to_owned(), ("key-a".to_owned(), "企业甲".to_owned())),
            (CODE_B.to_owned(), ("key-b".to_owned(), "企业乙".to_owned())),
        ])));
        qcc.set_identity(CODE_A, identity(CODE_A, "wrong-a", "错误企业甲"));
        if fail_b {
            qcc.set_identity(CODE_B, identity(CODE_B, "wrong-b", "错误企业乙"));
        }
        let service = update_service(store, qcc, QccOperationGate::new(runtime.clone()), runtime);

        service.start_update().unwrap();
        let terminal = wait_for_terminal(&service).await;
        assert_eq!(terminal.state, expected);
        assert_eq!(terminal.completed_companies, 2);
        assert_eq!(
            terminal.error_code,
            Some(catalyst_selected_channel::followed_companies::UpdateErrorCode::CompanyIdentityMismatch)
        );
        assert_eq!(terminal.failure_occurred_at_ms, terminal.finished_at_ms);
        let (error_code, failure_json): (String, String) = Connection::open(
            root.path().join("followed-companies-v1.sqlite3"),
        )
        .unwrap()
        .query_row(
            "SELECT error_code,failure_json FROM followed_company_update_runs WHERE run_id=?1",
            [&terminal.run_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
        let failure: serde_json::Value = serde_json::from_str(&failure_json).unwrap();
        assert_eq!(error_code, "company_identity_mismatch");
        assert_eq!(failure["code"], error_code);
        assert_eq!(failure["occurredAtMs"], terminal.finished_at_ms.unwrap());
    }
}

#[tokio::test]
async fn base_failures_keep_identity_and_module_error_codes_distinct() {
    for (identity_failure, expected) in [
        (
            false,
            catalyst_selected_channel::followed_companies::UpdateErrorCode::ModuleFailed,
        ),
        (
            true,
            catalyst_selected_channel::followed_companies::UpdateErrorCode::CompanyIdentityMismatch,
        ),
    ] {
        let root = tempfile::tempdir().unwrap();
        let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
        store
            .follow(company(CODE_A, "key-a", "企业甲"), 10)
            .unwrap();
        let runtime = Arc::new(TestRuntime::default());
        let qcc = Arc::new(FakeUpdateQcc::new(HashMap::from([(
            CODE_A.to_owned(),
            ("key-a".to_owned(), "企业甲".to_owned()),
        )])));
        if identity_failure {
            qcc.set_identity(CODE_A, identity(CODE_A, "wrong-key", "错误企业"));
        } else {
            qcc.fail_direct(
                CODE_A,
                catalyst_selected_channel::followed_companies::WorkflowError::InvalidBrowserResponse,
            );
        }
        let service = update_service(store, qcc, QccOperationGate::new(runtime.clone()), runtime);

        service.start_update().unwrap();
        let terminal = wait_for_terminal(&service).await;
        let error_code: String =
            Connection::open(root.path().join("followed-companies-v1.sqlite3"))
                .unwrap()
                .query_row(
                    "SELECT error_code FROM followed_company_update_run_companies
                     WHERE run_id=?1 AND unified_social_credit_code=?2",
                    [&terminal.run_id, CODE_A],
                    |row| row.get(0),
                )
                .unwrap();
        assert_eq!(error_code, expected.as_str());
    }
}

#[tokio::test]
async fn runtime_clock_failure_is_not_reported_as_storage_failure() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    store
        .follow(company(CODE_A, "key-a", "企业甲"), 10)
        .unwrap();
    let runtime = Arc::new(TestRuntime::default());
    let qcc = Arc::new(FakeUpdateQcc::new(HashMap::from([(
        CODE_A.to_owned(),
        ("key-a".to_owned(), "企业甲".to_owned()),
    )])));
    qcc.block_first_company();
    let service = update_service(
        store,
        qcc.clone(),
        QccOperationGate::new(runtime.clone()),
        runtime.clone(),
    );

    service.start_update().unwrap();
    qcc.wait_until_first_company_started().await;
    runtime.fail_time();
    qcc.release_first_company();
    let terminal = wait_for_terminal(&service).await;

    assert_eq!(terminal.state, UpdateRunState::Failed);
    assert_eq!(
        terminal.error_code,
        Some(catalyst_selected_channel::followed_companies::UpdateErrorCode::RuntimeUnavailable)
    );
}

#[tokio::test]
async fn fatal_optional_module_begin_persists_one_authoritative_completed_company() {
    assert_fatal_optional_module_begin_is_consistent().await;
}

#[tokio::test]
async fn login_captcha_rate_limit_and_unknown_state_wait_on_the_first_company() {
    for (login, expected) in [
        (
            QccLoginState::LoggedOut,
            catalyst_selected_channel::followed_companies::UpdateErrorCode::LoginRequired,
        ),
        (
            QccLoginState::Captcha,
            catalyst_selected_channel::followed_companies::UpdateErrorCode::HumanVerificationRequired,
        ),
        (
            QccLoginState::RateLimited,
            catalyst_selected_channel::followed_companies::UpdateErrorCode::RateLimited,
        ),
        (
            QccLoginState::Unknown,
            catalyst_selected_channel::followed_companies::UpdateErrorCode::BrowserStateUnknown,
        ),
    ] {
        let root = tempfile::tempdir().unwrap();
        let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
        store
            .follow(company(CODE_A, "key-a", "企业甲"), 10)
            .unwrap();
        let runtime = Arc::new(TestRuntime::default());
        let gate = QccOperationGate::new(runtime.clone());
        let qcc = Arc::new(FakeUpdateQcc::new(HashMap::from([(
            CODE_A.to_owned(),
            ("key-a".to_owned(), "企业甲".to_owned()),
        )])));
        qcc.set_login(login);
        let service = update_service(store, qcc.clone(), gate.clone(), runtime);
        service.start_update().unwrap();
        let waiting = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                let status = service.update_status().unwrap();
                if status.state
                    == catalyst_selected_channel::followed_companies::UpdateStatusState::WaitingForUser
                {
                    break status;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            (waiting.state, waiting.error_code),
            (
                catalyst_selected_channel::followed_companies::UpdateStatusState::WaitingForUser,
                Some(expected)
            )
        );
        assert!(qcc.company_order().is_empty());
        assert!(gate.acquire_search().is_err());
        service.stop_update().unwrap();
        assert_eq!(
            wait_for_terminal(&service).await.state,
            catalyst_selected_channel::followed_companies::UpdateStatusState::Cancelled
        );
        assert!(gate.acquire_search().is_ok());
    }
}

#[test]
fn reopening_interrupts_pending_and_running_scopes_but_preserves_successes() {
    let root = tempfile::tempdir().unwrap();
    let mut store = FollowedCompaniesStore::open(root.path()).unwrap();
    store
        .follow(company(CODE_B, "key-b", "企业乙"), 10)
        .unwrap();
    store
        .follow(company(CODE_A, "key-a", "企业甲"), 20)
        .unwrap();
    store
        .begin_followed_update_run(
            "old-run",
            &[CompanyModule::Overview, CompanyModule::Registration],
            30,
        )
        .unwrap();
    store
        .begin_update_module("old-run", CODE_A, CompanyModule::Overview, 31)
        .unwrap();
    let connection = Connection::open(store.database_path()).unwrap();
    connection
        .execute(
            "UPDATE followed_company_update_run_modules
             SET state='succeeded',result_kind='ready',complete=1,finished_at_ms=32
             WHERE run_id='old-run' AND unified_social_credit_code=?1 AND module='overview'",
            [CODE_A],
        )
        .unwrap();
    drop(connection);
    store
        .begin_update_module("old-run", CODE_A, CompanyModule::Registration, 33)
        .unwrap();
    store
        .stage_rows(
            "old-run",
            CODE_A,
            CompanyModule::Registration,
            0,
            &[direct_row(CompanyModule::Registration)],
        )
        .unwrap();
    drop(store);

    let mut reopened = FollowedCompaniesStore::open(root.path()).unwrap();
    assert_eq!(
        reopened
            .begin_followed_update_run("new-run", &[CompanyModule::Branches], 40)
            .unwrap()
            .len(),
        2
    );
    let connection = Connection::open(reopened.database_path()).unwrap();
    let states: (String, i64, i64, i64, i64) = connection
        .query_row(
            "SELECT
               (SELECT state FROM followed_company_update_runs WHERE run_id='old-run'),
               (SELECT COUNT(*) FROM followed_company_update_run_modules
                WHERE run_id='old-run' AND state='succeeded'),
               (SELECT COUNT(*) FROM followed_company_update_run_modules
                WHERE run_id='old-run' AND state='interrupted'),
               (SELECT COUNT(*) FROM followed_company_update_run_companies
                WHERE run_id='old-run' AND state='interrupted'),
               (SELECT COUNT(*) FROM followed_company_staging_rows)",
            [],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(states, ("interrupted".to_owned(), 1, 3, 2, 0));
}

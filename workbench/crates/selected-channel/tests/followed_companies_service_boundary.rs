mod support;

use std::sync::Arc;

use catalyst_selected_channel::followed_companies::{
    CompanyModule, EventQuery, FollowedCompaniesService, FollowedCompaniesServiceError,
    FollowedCompaniesStore, PageQuery, QccLoginState, QccOperationGate, UpdateStatusState,
};

use support::followed_companies_search_fake::{FakeQcc, FixedRuntime, NoopBrowser};

#[test]
fn production_constructor_and_read_methods_keep_sqlite_behind_the_service() {
    let root = tempfile::tempdir().unwrap();
    let service = FollowedCompaniesService::open(root.path(), Arc::new(NoopBrowser)).unwrap();

    let overview = service.overview().unwrap();
    assert_eq!(overview.followed_company_count, 0);
    assert!(
        service
            .list_events(EventQuery::default())
            .unwrap()
            .data
            .is_empty()
    );
    assert!(
        service
            .list_module_rows(
                "91310000677833266F",
                CompanyModule::Shareholders,
                PageQuery::default(),
            )
            .unwrap()
            .data
            .is_empty()
    );
    for module in [
        CompanyModule::Overview,
        CompanyModule::Registration,
        CompanyModule::RiskOverview,
        CompanyModule::ActualController,
        CompanyModule::PeerAnalysis,
    ] {
        assert_eq!(
            service
                .list_module_rows("91310000677833266F", module, PageQuery::default(),)
                .unwrap_err(),
            FollowedCompaniesServiceError::InvalidInput
        );
    }
    assert_eq!(
        service.company_detail("91310000677833266F").unwrap_err(),
        FollowedCompaniesServiceError::NotFound
    );
    assert!(root.path().join("followed-companies-v1.sqlite3").is_file());
}

#[tokio::test]
async fn service_shutdown_waits_until_its_spawned_update_task_is_terminal() {
    let root = tempfile::tempdir().unwrap();
    let service = FollowedCompaniesService::open(root.path(), Arc::new(NoopBrowser)).unwrap();
    assert_eq!(
        service.start_update().unwrap().state,
        catalyst_selected_channel::followed_companies::UpdateRunState::Running
    );

    service.shutdown().await;

    assert_ne!(
        service.update_status().unwrap().state,
        catalyst_selected_channel::followed_companies::UpdateRunState::Running
    );
}

#[tokio::test]
async fn checked_update_with_no_companies_finishes_without_opening_qcc_and_releases_the_gate() {
    let root = tempfile::tempdir().unwrap();
    let runtime = Arc::new(FixedRuntime::new(1_000));
    let browser = FakeQcc::with_searches([]);
    browser.set_login_state(QccLoginState::LoggedOut);
    let gate = QccOperationGate::new(runtime.clone());
    let browser = Arc::new(browser);
    let service = FollowedCompaniesService::new(
        FollowedCompaniesStore::open(root.path()).unwrap(),
        browser.clone(),
        gate.clone(),
        runtime,
    );

    assert_eq!(
        service.start_update_checked().await.unwrap().state,
        UpdateStatusState::Running
    );
    let terminal = tokio::time::timeout(std::time::Duration::from_secs(1), async {
        loop {
            let status = service.update_status().unwrap();
            if status.state != UpdateStatusState::Running {
                break status;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("empty update must finish");
    assert_eq!(terminal.state, UpdateStatusState::Succeeded);
    assert_eq!(browser.login_calls(), 0);
    assert!(gate.acquire_search().is_ok());
}

mod support;

use std::sync::Arc;

use catalyst_selected_channel::followed_companies::{
    CandidateSelection, FollowRequest, FollowedCompaniesService, FollowedCompaniesServiceError,
    FollowedCompaniesStore, GateError, QccLoginState, QccOperationGate, QccOperationKind,
    WorkflowError,
};

use support::followed_companies_search_fake::{FakeQcc, FixedRuntime, candidate};

#[test]
fn qcc_operation_gate_excludes_all_operations_and_expires_login_lease() {
    let runtime = Arc::new(FixedRuntime::new(1_000));
    let gate = QccOperationGate::new(runtime.clone());
    let status = gate.acquire_login_status().unwrap();
    assert_eq!(status.kind(), QccOperationKind::LoginStatus);
    assert!(matches!(
        gate.acquire_interactive_login(),
        Err(GateError::InUse)
    ));
    assert!(matches!(gate.acquire_search(), Err(GateError::InUse)));
    assert!(matches!(gate.acquire_confirmation(), Err(GateError::InUse)));
    assert!(matches!(gate.acquire_update(), Err(GateError::InUse)));
    drop(status);

    let login = gate.acquire_interactive_login().unwrap();
    assert_eq!(login.kind(), QccOperationKind::InteractiveLogin);
    assert!(matches!(gate.acquire_search(), Err(GateError::InUse)));
    assert!(matches!(gate.acquire_confirmation(), Err(GateError::InUse)));
    assert!(matches!(gate.acquire_update(), Err(GateError::InUse)));
    login.release();
    login.release();

    let update = gate.acquire_update().unwrap();
    assert!(matches!(
        gate.acquire_interactive_login(),
        Err(GateError::InUse)
    ));
    drop(update);
    let search = gate.acquire_search().unwrap();
    assert!(matches!(gate.acquire_confirmation(), Err(GateError::InUse)));
    assert!(matches!(gate.acquire_update(), Err(GateError::InUse)));
    drop(search);

    let confirmation = gate.acquire_confirmation().unwrap();
    assert_eq!(confirmation.kind(), QccOperationKind::Confirmation);
    assert!(matches!(gate.acquire_search(), Err(GateError::InUse)));
    assert!(matches!(gate.acquire_update(), Err(GateError::InUse)));
    drop(confirmation);

    let expired_login = gate.acquire_interactive_login().unwrap();
    runtime.advance(15 * 60 * 1_000);
    assert!(!expired_login.is_active());
    assert!(gate.acquire_update().is_ok());
}

#[tokio::test]
async fn busy_login_status_returns_the_last_confirmed_state_without_driving_qcc() {
    let root = tempfile::tempdir().unwrap();
    let runtime = Arc::new(FixedRuntime::new(1_000));
    let browser = FakeQcc::with_searches([]);
    let gate = QccOperationGate::new(runtime.clone());
    let service = FollowedCompaniesService::new(
        FollowedCompaniesStore::open(root.path()).unwrap(),
        Arc::new(browser.clone()),
        gate.clone(),
        runtime,
    );

    assert_eq!(
        service.login_status().await.unwrap(),
        QccLoginState::LoggedIn
    );
    let calls = browser.login_calls();
    let update = gate.acquire_update().unwrap();
    assert_eq!(
        service.login_status().await.unwrap(),
        QccLoginState::LoggedIn
    );
    assert_eq!(browser.login_calls(), calls);
    drop(update);
}

#[tokio::test]
async fn login_and_failure_paths_release_the_shared_operation_gate() {
    let root = tempfile::tempdir().unwrap();
    let runtime = Arc::new(FixedRuntime::new(1_000));
    let browser = FakeQcc::with_search(
        "腾讯",
        vec![candidate(
            "key-1",
            "腾讯科技（深圳）有限公司",
            "9144030071526726XG",
        )],
    );
    let gate = QccOperationGate::new(runtime.clone());
    let service = FollowedCompaniesService::new(
        FollowedCompaniesStore::open(root.path()).unwrap(),
        Arc::new(browser.clone()),
        gate.clone(),
        runtime.clone(),
    );

    assert_eq!(
        service.prepare_login().await.unwrap(),
        QccLoginState::LoggedIn
    );
    assert_eq!(
        service.search(vec!["腾讯".into()]).await.unwrap_err(),
        FollowedCompaniesServiceError::QccSessionInUse
    );
    assert_eq!(
        service.check_login().await.unwrap(),
        QccLoginState::LoggedIn
    );
    let update = gate.acquire_update().unwrap();
    assert_eq!(
        service.search(vec!["腾讯".into()]).await.unwrap_err(),
        FollowedCompaniesServiceError::QccSessionInUse
    );
    assert_eq!(
        service.prepare_login().await.unwrap_err(),
        FollowedCompaniesServiceError::QccSessionInUse
    );
    drop(update);

    service.finish_login().await.unwrap();
    service.finish_login().await.unwrap();
    browser.fail_search_once(WorkflowError::BrowserCommandFailed);
    assert_eq!(
        service.search(vec!["腾讯".into()]).await.unwrap_err(),
        FollowedCompaniesServiceError::BrowserUnavailable
    );
    assert!(gate.acquire_update().is_ok());

    browser.fail_prepare_once(WorkflowError::BrowserCommandFailed);
    assert_eq!(
        service.prepare_login().await.unwrap_err(),
        FollowedCompaniesServiceError::BrowserUnavailable
    );
    let after_prepare_failure = gate.acquire_update().unwrap();
    drop(after_prepare_failure);

    service.prepare_login().await.unwrap();
    runtime.advance(15 * 60 * 1_000);
    assert_eq!(
        service.check_login().await.unwrap_err(),
        FollowedCompaniesServiceError::LoginNotPrepared
    );
    assert!(gate.acquire_search().is_ok());
}

#[tokio::test]
async fn finish_login_is_idempotent_expires_safely_and_releases_on_qcc_error() {
    let root = tempfile::tempdir().unwrap();
    let runtime = Arc::new(FixedRuntime::new(1_000));
    let browser = FakeQcc::with_searches([]);
    let gate = QccOperationGate::new(runtime.clone());
    let service = FollowedCompaniesService::new(
        FollowedCompaniesStore::open(root.path()).unwrap(),
        Arc::new(browser.clone()),
        gate.clone(),
        runtime.clone(),
    );

    assert_eq!(
        service.prepare_login().await.unwrap(),
        QccLoginState::LoggedIn
    );
    let calls_after_prepare = browser.login_calls();
    assert_eq!(
        service.finish_login().await.unwrap(),
        QccLoginState::LoggedIn
    );
    assert_eq!(browser.login_calls(), calls_after_prepare + 1);
    assert!(gate.acquire_search().is_ok());

    let calls_after_finish = browser.login_calls();
    assert_eq!(
        service.finish_login().await.unwrap(),
        QccLoginState::LoggedIn
    );
    assert_eq!(browser.login_calls(), calls_after_finish);

    service.prepare_login().await.unwrap();
    runtime.advance(15 * 60 * 1_000);
    let calls_before_expired_finish = browser.login_calls();
    assert_eq!(
        service.finish_login().await.unwrap(),
        QccLoginState::LoggedIn
    );
    assert_eq!(browser.login_calls(), calls_before_expired_finish);
    assert!(gate.acquire_update().is_ok());

    service.prepare_login().await.unwrap();
    browser.fail_login_once(WorkflowError::BrowserCommandFailed);
    assert_eq!(
        service.finish_login().await.unwrap_err(),
        FollowedCompaniesServiceError::BrowserUnavailable
    );
    assert!(gate.acquire_search().is_ok());
}

#[tokio::test]
async fn observed_login_loss_invalidates_existing_candidate_sessions() {
    let root = tempfile::tempdir().unwrap();
    let runtime = Arc::new(FixedRuntime::new(1_000));
    let browser = FakeQcc::with_search(
        "腾讯",
        vec![candidate(
            "key-1",
            "腾讯科技（深圳）有限公司",
            "9144030071526726XG",
        )],
    );
    let service = FollowedCompaniesService::new(
        FollowedCompaniesStore::open(root.path()).unwrap(),
        Arc::new(browser.clone()),
        QccOperationGate::new(runtime.clone()),
        runtime,
    );
    let result = service.search(vec!["腾讯".into()]).await.unwrap();
    browser.set_login_state(QccLoginState::LoggedOut);

    assert_eq!(
        service.search(vec!["腾讯".into()]).await.unwrap_err(),
        FollowedCompaniesServiceError::LoginRequired
    );
    browser.set_login_state(QccLoginState::LoggedIn);
    assert_eq!(
        service
            .confirm(FollowRequest {
                search_session_id: result.search_session_id,
                selections: vec![CandidateSelection {
                    query_id: result.groups[0].query_id.clone(),
                    candidate_id: result.groups[0].candidates[0].candidate_id.clone(),
                }],
            })
            .await
            .unwrap_err(),
        FollowedCompaniesServiceError::CandidateExpired
    );
}

#[tokio::test]
async fn login_loss_during_a_search_invalidates_existing_candidate_sessions() {
    let root = tempfile::tempdir().unwrap();
    let runtime = Arc::new(FixedRuntime::new(1_000));
    let browser = FakeQcc::with_search(
        "腾讯",
        vec![candidate(
            "key-1",
            "腾讯科技（深圳）有限公司",
            "9144030071526726XG",
        )],
    );
    let service = FollowedCompaniesService::new(
        FollowedCompaniesStore::open(root.path()).unwrap(),
        Arc::new(browser.clone()),
        QccOperationGate::new(runtime.clone()),
        runtime,
    );
    let result = service.search(vec!["腾讯".into()]).await.unwrap();
    browser.fail_search_once(WorkflowError::LoginRequired);

    assert_eq!(
        service.search(vec!["腾讯".into()]).await.unwrap_err(),
        FollowedCompaniesServiceError::LoginRequired
    );
    assert_eq!(
        service
            .confirm(FollowRequest {
                search_session_id: result.search_session_id,
                selections: vec![CandidateSelection {
                    query_id: result.groups[0].query_id.clone(),
                    candidate_id: result.groups[0].candidates[0].candidate_id.clone(),
                }],
            })
            .await
            .unwrap_err(),
        FollowedCompaniesServiceError::CandidateExpired
    );
}

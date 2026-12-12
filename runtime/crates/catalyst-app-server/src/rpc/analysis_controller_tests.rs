use super::*;
use crate::application::account::{
    ports::{AccountSnapshotFuture, AccountStatusApi, AccountStatusFuture},
    test_support::StatusOnlyAccountApi,
};
use catalyst_auth_client::VerifiedAccountStatus;
use catalyst_auth_protocol::{AccessState, AccountRole, UserSummary};
use catalyst_runtime::model_tasks::background_usage::{
    BackgroundUsageDraft, BackgroundUsageRecordError, BackgroundUsageRecorder,
};
use codex_app_server::{AppServerRpcContext, AppServerRpcTransportContext};
use codex_client::{HttpTransportHandle, Response};
use serde_json::json;
use std::sync::atomic::{AtomicUsize, Ordering};
struct Account(VerifiedAccountStatus);
impl AccountStatusApi for Account {
    fn verify(&self) -> AccountStatusFuture<'_> {
        panic!("new login must not call legacy verify")
    }
    fn account_status(&self) -> AccountSnapshotFuture<'_> {
        Box::pin(async { Ok(self.0.clone()) })
    }
}
#[derive(Debug)]
struct Usage;
impl BackgroundUsageRecorder for Usage {
    fn record(&self, _: BackgroundUsageDraft) -> Result<(), BackgroundUsageRecordError> {
        Ok(())
    }
}
fn fixture() -> (AnalysisController, Arc<AtomicUsize>) {
    fixture_with_barrier(None)
}
fn fixture_with_barrier(
    barrier: Option<Arc<tokio::sync::Barrier>>,
) -> (AnalysisController, Arc<AtomicUsize>) {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let transport = HttpTransportHandle::new(
        move |_| {
            counter.fetch_add(1, Ordering::SeqCst);
            let barrier = barrier.clone();
            async move {
                if let Some(barrier) = barrier {
                    barrier.wait().await;
                }
                Ok(Response{status:http::StatusCode::OK,headers:http::HeaderMap::new(),body:json!({"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"{\"groups\":[[0]]}"}]}]}).to_string().into()})
            }
        },
        |_| async { panic!("non-streaming analysis") },
    );
    let account = StatusOnlyAccountApi::new(Arc::new(Account(VerifiedAccountStatus {
        user: UserSummary {
            id: "alice".into(),
            email: "test@example.com".into(),
            name: "Test".into(),
            role: AccountRole::User,
            status: "active".into(),
        },
        device_id: None,
        access: AccessState::Active,
        capabilities: Default::default(),
    })));
    (
        AnalysisController::new(
            Some(CatalystStructuredAnalyzer::new(transport, Arc::new(Usage))),
            Arc::new(account),
        ),
        calls,
    )
}
async fn call(
    handler: &AnalysisController,
    account: &str,
) -> Result<serde_json::Value, codex_app_server_protocol::JSONRPCErrorError> {
    handler.handle(&AppServerRpcContext::new(AppServerRpcTransportContext::Stdio),MODEL_ANALYSIS_METHOD,Some(json!({"expectedAccountId":account,"model":"deepseek/deepseek-flash","input":"synthetic articles","schema":{"type":"object","properties":{}}}))).await
}
#[tokio::test]
async fn uses_current_login_authority_and_rejects_another_account_before_inference() {
    let (handler, calls) = fixture();
    assert_eq!(
        call(&handler, "alice").await.unwrap()["output"],
        json!({"groups":[[0]]})
    );
    assert!(call(&handler, "bob").await.is_err());
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}
#[tokio::test]
async fn account_transition_lock_blocks_background_inference() {
    let (handler, calls) = fixture();
    let _guard = handler.operation_lock.lock().await;
    assert!(call(&handler, "alice").await.is_err());
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}
#[tokio::test]
async fn two_batches_reach_transport_concurrently_under_the_same_account_lease() {
    let (handler, calls) = fixture_with_barrier(Some(Arc::new(tokio::sync::Barrier::new(2))));
    let (a, b) = tokio::time::timeout(std::time::Duration::from_secs(1), async {
        tokio::join!(call(&handler, "alice"), call(&handler, "alice"))
    })
    .await
    .expect("both requests must reach transport without serializing");
    assert!(a.is_ok() && b.is_ok());
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert!(handler.operation_lock.try_lock().is_ok());
}
#[tokio::test]
async fn shared_lease_blocks_account_switch_until_every_batch_releases_it() {
    let (handler, _) = fixture();
    let first = handler.authorize("alice").await.unwrap();
    let second = handler.authorize("alice").await.unwrap();
    assert!(handler.authorize("bob").await.is_err());
    drop(first);
    assert!(handler.operation_lock.try_lock().is_err());
    drop(second);
    assert!(handler.operation_lock.try_lock().is_ok());
}

#[tokio::test]
async fn account_status_preempts_stalled_batches_and_releases_authority_before_reply() {
    use super::super::account_controller::AccountController;
    use catalyst_app_server_protocol::ACCOUNT_STATUS_METHOD;
    // Neither model request can complete: the third barrier participant never arrives.
    let (handler, calls) = fixture_with_barrier(Some(Arc::new(tokio::sync::Barrier::new(3))));
    let account = AccountController::new_with_operation_lock(
        handler.account.clone(),
        handler.operation_lock.clone(),
    );
    let operation_lock = handler.operation_lock.clone();
    let handler = Arc::new(handler);
    let first = tokio::spawn({
        let handler = handler.clone();
        async move { call(&handler, "alice").await }
    });
    let second = tokio::spawn({
        let handler = handler.clone();
        async move { call(&handler, "alice").await }
    });
    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        while calls.load(Ordering::SeqCst) < 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let context = AppServerRpcContext::new(AppServerRpcTransportContext::Stdio);
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        account.handle(&context, ACCOUNT_STATUS_METHOD, None),
    )
    .await
    .expect("account status must not wait for the 50-second model deadline")
    .unwrap();
    assert_eq!(result["user"]["id"], "alice");
    assert!(first.await.unwrap().is_err());
    assert!(second.await.unwrap().is_err());
    assert!(operation_lock.try_lock().is_ok());
    // Interruption is per request: a later analysis uses fresh authority and still works.
    let (next, _) = fixture();
    assert!(
        call(&next.with_operation_lock(operation_lock), "alice")
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn waiting_foreground_operation_rejects_new_lease_joiners_and_cancellation_recovers() {
    let (handler, _) = fixture();
    let lease = handler.authorize("alice").await.unwrap();
    let mut waiting = Box::pin(handler.operation_lock.lock());
    // Poll the lock once while the analysis lease owns it; do not rely on sleeps.
    std::future::poll_fn(|cx| {
        assert!(waiting.as_mut().poll(cx).is_pending());
        std::task::Poll::Ready(())
    })
    .await;
    assert!(handler.authorize("alice").await.is_err());
    drop(waiting);
    assert!(!handler.operation_lock.foreground_waiting());
    drop(lease);
    assert!(call(&handler, "alice").await.is_ok());
}

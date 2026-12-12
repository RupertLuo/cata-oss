use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

#[path = "support/followed_companies_update_fake.rs"]
#[allow(dead_code)]
mod update_fake;
use update_fake::*;

use catalyst_selected_channel::followed_companies::{
    CancellationFlag, CompanyModule, FollowedCompaniesService, FollowedCompaniesStore, PacingError,
    PacingFuture, QccOperationGate, UpdatePacer, UpdateRunState,
};
use tokio::sync::Semaphore;

const CODE_A: &str = "9144030071526726XG";

#[tokio::test]
async fn pacing_is_immediate_once_then_applies_to_every_high_level_qcc_action() {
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
    qcc.set_pages(CODE_A, CompanyModule::Shareholders, 2);
    let pacer = Arc::new(ScriptedPacer::new([2_000, 5_000, 3_500, 2_001]));
    let service = FollowedCompaniesService::new_with_observer_and_pacer(
        store,
        qcc.clone(),
        QccOperationGate::new(runtime.clone()),
        runtime,
        Arc::new(|_| {}),
        pacer.clone(),
    );

    service.start_update().unwrap();
    let terminal = wait_for_terminal(&service).await;

    assert_eq!(terminal.state, UpdateRunState::Failed);
    assert_eq!(pacer.recorded_delays(), [2_000, 5_000, 3_500, 2_001]);
    assert_eq!(
        qcc.action_order(),
        [
            "login",
            "open",
            "direct",
            "read:shareholders",
            "advance:shareholders"
        ]
    );
}

#[tokio::test]
async fn stopping_during_pacing_dispatches_no_later_qcc_action() {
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
    let pacer = Arc::new(BlockingPacer::default());
    let service = FollowedCompaniesService::new_with_observer_and_pacer(
        store,
        qcc.clone(),
        QccOperationGate::new(runtime.clone()),
        runtime,
        Arc::new(|_| {}),
        pacer.clone(),
    );

    service.start_update().unwrap();
    pacer.wait_until_started().await;
    service.stop_update().unwrap();

    assert_eq!(
        wait_for_terminal(&service).await.state,
        UpdateRunState::Cancelled
    );
    assert_eq!(qcc.action_order(), ["login"]);
}

struct ScriptedPacer {
    delays: Mutex<VecDeque<u64>>,
    recorded: Mutex<Vec<u64>>,
}

impl ScriptedPacer {
    fn new(delays: impl IntoIterator<Item = u64>) -> Self {
        Self {
            delays: Mutex::new(delays.into_iter().collect()),
            recorded: Mutex::new(Vec::new()),
        }
    }

    fn recorded_delays(&self) -> Vec<u64> {
        self.recorded.lock().unwrap().clone()
    }
}

impl UpdatePacer for ScriptedPacer {
    fn wait(&self, _cancellation: CancellationFlag) -> PacingFuture {
        let delay = self.delays.lock().unwrap().pop_front();
        if let Some(delay) = delay {
            self.recorded.lock().unwrap().push(delay);
        }
        Box::pin(async move { delay.map_or(Err(PacingError::RandomUnavailable), |_| Ok(())) })
    }
}

struct BlockingPacer {
    started: Arc<Semaphore>,
}

impl Default for BlockingPacer {
    fn default() -> Self {
        Self {
            started: Arc::new(Semaphore::new(0)),
        }
    }
}

impl BlockingPacer {
    async fn wait_until_started(&self) {
        self.started.acquire().await.unwrap().forget();
    }
}

impl UpdatePacer for BlockingPacer {
    fn wait(&self, cancellation: CancellationFlag) -> PacingFuture {
        self.started.add_permits(1);
        Box::pin(async move {
            loop {
                if cancellation.cancelled() {
                    return Err(PacingError::Cancelled);
                }
                tokio::task::yield_now().await;
            }
        })
    }
}

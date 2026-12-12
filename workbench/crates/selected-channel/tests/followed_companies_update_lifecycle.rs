use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

#[path = "support/followed_companies_update_fake.rs"]
#[allow(dead_code)]
mod update_fake;
use update_fake::*;

use catalyst_selected_channel::followed_companies::{
    FollowedCompaniesService, FollowedCompaniesServiceError, FollowedCompaniesStore,
    QccOperationGate, UpdateObserver, UpdateRunState,
};
use tokio::sync::Semaphore;

const CODE_A: &str = "9144030071526726XG";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn terminal_events_hold_the_lease_until_the_observer_returns() {
    let fixture = LifecycleFixture::new();

    let first = fixture.service.start_update().unwrap();
    fixture.observer.wait_until_first_terminal().await;

    let competing_update = fixture.service.start_update();
    let competing_search = fixture
        .service
        .search(vec!["不会执行的搜索".to_owned()])
        .await;
    fixture.observer.release_first_terminal();
    assert_eq!(
        competing_update.unwrap_err(),
        FollowedCompaniesServiceError::QccSessionInUse
    );
    assert_eq!(
        competing_search.unwrap_err(),
        FollowedCompaniesServiceError::QccSessionInUse
    );
    let second = start_when_lease_is_released(&fixture.service).await;
    assert_ne!(first.run_id, second.run_id);
    let terminal = wait_for_run_terminal(&fixture.service, &second.run_id).await;
    assert_eq!(terminal.state, UpdateRunState::Succeeded);

    tokio::task::yield_now().await;
    assert_eq!(
        fixture.service.update_status().unwrap().run_id,
        second.run_id,
        "the exited first worker must not overwrite the newer run"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shutdown_waits_for_final_events_and_the_real_worker_exit() {
    let fixture = LifecycleFixture::new();
    fixture.service.start_update().unwrap();
    fixture.observer.wait_until_first_terminal().await;

    let service = Arc::clone(&fixture.service);
    let mut shutdown = tokio::spawn(async move { service.shutdown().await });
    let premature = tokio::time::timeout(Duration::from_millis(50), &mut shutdown).await;
    fixture.observer.release_first_terminal();
    assert!(
        premature.is_err(),
        "terminal coordinator state alone must not complete shutdown"
    );
    tokio::time::timeout(Duration::from_secs(5), shutdown)
        .await
        .expect("shutdown must finish after the observer returns")
        .unwrap();

    assert_eq!(fixture.observer.completed_terminals(), 1);
    assert!(
        fixture.gate.acquire_search().is_ok(),
        "shutdown returns only after the update lease is released"
    );
    tokio::time::timeout(Duration::from_millis(50), fixture.service.shutdown())
        .await
        .expect("there must be no worker left after shutdown");
}

struct LifecycleFixture {
    _root: tempfile::TempDir,
    service: Arc<FollowedCompaniesService>,
    gate: QccOperationGate,
    observer: BlockingTerminalObserver,
}

impl LifecycleFixture {
    fn new() -> Self {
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
        let observer = BlockingTerminalObserver::new();
        let service = Arc::new(update_service_with_observer(
            store,
            qcc,
            gate.clone(),
            runtime,
            Arc::new(observer.clone()),
        ));
        Self {
            _root: root,
            service,
            gate,
            observer,
        }
    }
}

#[derive(Clone)]
struct BlockingTerminalObserver {
    first_terminal_started: Arc<Semaphore>,
    first_terminal_release: Arc<(Mutex<bool>, Condvar)>,
    terminal_calls: Arc<AtomicUsize>,
    completed_terminals: Arc<AtomicUsize>,
}

impl BlockingTerminalObserver {
    fn new() -> Self {
        Self {
            first_terminal_started: Arc::new(Semaphore::new(0)),
            first_terminal_release: Arc::new((Mutex::new(false), Condvar::new())),
            terminal_calls: Arc::new(AtomicUsize::new(0)),
            completed_terminals: Arc::new(AtomicUsize::new(0)),
        }
    }

    async fn wait_until_first_terminal(&self) {
        self.first_terminal_started
            .acquire()
            .await
            .unwrap()
            .forget();
    }

    fn release_first_terminal(&self) {
        let (released, wake) = &*self.first_terminal_release;
        *released.lock().unwrap() = true;
        wake.notify_all();
    }

    fn completed_terminals(&self) -> usize {
        self.completed_terminals.load(Ordering::Acquire)
    }
}

impl UpdateObserver for BlockingTerminalObserver {
    fn publish(&self, status: catalyst_selected_channel::followed_companies::UpdateStatus) {
        if status.state == UpdateRunState::Running {
            return;
        }
        if self.terminal_calls.fetch_add(1, Ordering::AcqRel) == 0 {
            self.first_terminal_started.add_permits(1);
            let (released, wake) = &*self.first_terminal_release;
            let mut released = released.lock().unwrap();
            while !*released {
                released = wake.wait(released).unwrap();
            }
        }
        self.completed_terminals.fetch_add(1, Ordering::AcqRel);
    }
}

async fn start_when_lease_is_released(
    service: &FollowedCompaniesService,
) -> catalyst_selected_channel::followed_companies::UpdateStatus {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match service.start_update() {
                Ok(status) => break status,
                Err(FollowedCompaniesServiceError::QccSessionInUse) => {
                    tokio::task::yield_now().await;
                }
                Err(error) => panic!("unexpected update error: {error:?}"),
            }
        }
    })
    .await
    .expect("a new update must start after final publication")
}

async fn wait_for_run_terminal(
    service: &FollowedCompaniesService,
    run_id: &str,
) -> catalyst_selected_channel::followed_companies::UpdateStatus {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let status = service.update_status().unwrap();
            if status.run_id == run_id && status.state != UpdateRunState::Running {
                break status;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the selected update must become terminal")
}

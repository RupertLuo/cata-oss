use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};

use catalyst_selected_channel::followed_companies::{
    BrowserCommand, BrowserCommandGuard, BrowserCommandPort, BrowserCommandResult, BrowserFuture,
    CompanyModule, ConfirmedCompany, FollowedCompaniesRuntime, FollowedCompaniesRuntimeError,
    FollowedCompaniesService, ModuleRow, PacingFuture, QCC_BROWSER_SESSION, QCC_BROWSER_SURFACE,
    QCC_BROWSER_WINDOW_MODE, QccCompanyIdentity, QccCompanySearchPort, QccDirectModule,
    QccDirectModuleState, QccDirectModules, QccLoginState, QccOperationGate, QccSearchCandidate,
    QccServiceFuture, QccTablePage, StructuredField, UpdateObserver, UpdatePacer, UpdateRunState,
    UpdateStatusState,
};
use rusqlite::Connection;
use serde_json::json;
use tokio::sync::Semaphore;

use super::CODE_A;

type PageKey = (String, CompanyModule, usize);

pub(super) fn update_service(
    store: catalyst_selected_channel::followed_companies::FollowedCompaniesStore,
    qcc: Arc<dyn QccCompanySearchPort>,
    gate: QccOperationGate,
    runtime: Arc<dyn FollowedCompaniesRuntime>,
) -> FollowedCompaniesService {
    update_service_with_observer(store, qcc, gate, runtime, Arc::new(|_| {}))
}

pub(super) fn update_service_with_observer(
    store: catalyst_selected_channel::followed_companies::FollowedCompaniesStore,
    qcc: Arc<dyn QccCompanySearchPort>,
    gate: QccOperationGate,
    runtime: Arc<dyn FollowedCompaniesRuntime>,
    observer: Arc<dyn UpdateObserver>,
) -> FollowedCompaniesService {
    FollowedCompaniesService::new_with_observer_and_pacer(
        store,
        qcc,
        gate,
        runtime,
        observer,
        Arc::new(ImmediatePacer),
    )
}

struct ImmediatePacer;

impl UpdatePacer for ImmediatePacer {
    fn wait(
        &self,
        _cancellation: catalyst_selected_channel::followed_companies::CancellationFlag,
    ) -> PacingFuture {
        Box::pin(async { Ok(()) })
    }
}

#[derive(Clone)]
pub(super) struct CommandBoundaryPort {
    commands: Arc<Mutex<Vec<BrowserCommand>>>,
    second_started: Arc<Semaphore>,
    second_release: Arc<Semaphore>,
}

impl Default for CommandBoundaryPort {
    fn default() -> Self {
        Self {
            commands: Arc::new(Mutex::new(Vec::new())),
            second_started: Arc::new(Semaphore::new(0)),
            second_release: Arc::new(Semaphore::new(0)),
        }
    }
}

impl CommandBoundaryPort {
    pub(super) async fn wait_until_second_started(&self) {
        self.second_started.acquire().await.unwrap().forget();
    }

    pub(super) fn release_second(&self) {
        self.second_release.add_permits(1);
    }

    pub(super) fn command_count(&self) -> usize {
        self.commands.lock().unwrap().len()
    }
}

impl BrowserCommandPort for CommandBoundaryPort {
    fn execute(&self, command: BrowserCommand) -> BrowserFuture<BrowserCommandResult> {
        let index = {
            let mut commands = self.commands.lock().unwrap();
            let index = commands.len();
            commands.push(command.clone());
            index
        };
        let started = self.second_started.clone();
        let release = self.second_release.clone();
        Box::pin(async move {
            if index == 1 {
                started.add_permits(1);
                release.acquire().await.unwrap().forget();
            }
            let data = if index == 0 {
                json!({
                    "title": "企查查",
                    "url": "https://www.qcc.com/",
                    "timedOut": false
                })
            } else {
                json!({
                    "origin": "https://www.qcc.com",
                    "path": "/",
                    "value": {
                        "origin": "https://www.qcc.com",
                        "state": "logged_in"
                    }
                })
            };
            Ok(BrowserCommandResult {
                id: command.id,
                page: Some("page-1".to_owned()),
                session: QCC_BROWSER_SESSION.to_owned(),
                surface: QCC_BROWSER_SURFACE.to_owned(),
                window_mode: Some(QCC_BROWSER_WINDOW_MODE.to_owned()),
                data,
            })
        })
    }
}

#[derive(Clone)]
pub(super) struct FirstPollBoundaryPort {
    created: Arc<Semaphore>,
    release: Arc<(Mutex<bool>, Condvar)>,
    requests: Arc<AtomicUsize>,
}

impl Default for FirstPollBoundaryPort {
    fn default() -> Self {
        Self {
            created: Arc::new(Semaphore::new(0)),
            release: Arc::new((Mutex::new(false), Condvar::new())),
            requests: Arc::new(AtomicUsize::new(0)),
        }
    }
}

impl FirstPollBoundaryPort {
    pub(super) async fn wait_until_future_created(&self) {
        self.created.acquire().await.unwrap().forget();
    }

    pub(super) fn release_future(&self) {
        let (released, wake) = &*self.release;
        *released.lock().unwrap() = true;
        wake.notify_all();
    }

    pub(super) fn request_count(&self) -> usize {
        self.requests.load(Ordering::Acquire)
    }
}

impl BrowserCommandPort for FirstPollBoundaryPort {
    fn execute(&self, command: BrowserCommand) -> BrowserFuture<BrowserCommandResult> {
        self.created.add_permits(1);
        let (released, wake) = &*self.release;
        let mut released = released.lock().unwrap();
        while !*released {
            released = wake.wait(released).unwrap();
        }
        let requests = self.requests.clone();
        Box::pin(async move {
            requests.fetch_add(1, Ordering::AcqRel);
            Ok(BrowserCommandResult {
                id: command.id,
                page: Some("page-1".to_owned()),
                session: QCC_BROWSER_SESSION.to_owned(),
                surface: QCC_BROWSER_SURFACE.to_owned(),
                window_mode: Some(QCC_BROWSER_WINDOW_MODE.to_owned()),
                data: json!({
                    "origin": "https://www.qcc.com",
                    "path": "/",
                    "value": {
                        "origin": "https://www.qcc.com",
                        "state": "logged_in"
                    }
                }),
            })
        })
    }
}

pub(super) fn company(code: &str, key_no: &str, name: &str) -> ConfirmedCompany {
    ConfirmedCompany {
        unified_social_credit_code: code.to_owned(),
        name: name.to_owned(),
        qcc_key_no: key_no.to_owned(),
        status: Some("存续".to_owned()),
    }
}

pub(super) fn identity(code: &str, key_no: &str, name: &str) -> QccCompanyIdentity {
    QccCompanyIdentity {
        origin: "https://www.qcc.com".to_owned(),
        company_name: name.to_owned(),
        unified_social_credit_code: code.to_owned(),
        qcc_key_no: key_no.to_owned(),
        module_titles: Vec::new(),
    }
}

pub(super) fn direct_row(module: CompanyModule) -> ModuleRow {
    ModuleRow {
        row_id: format!("staged:{}", module.as_str()),
        fields: vec![StructuredField {
            key: "unifiedSocialCreditCode".to_owned(),
            label: "统一社会信用代码".to_owned(),
            value: CODE_A.to_owned(),
        }],
    }
}

pub(super) async fn wait_for_terminal(
    service: &FollowedCompaniesService,
) -> catalyst_selected_channel::followed_companies::UpdateStatus {
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let status = service.update_status().unwrap();
            if !matches!(
                status.state,
                UpdateStatusState::Running | UpdateStatusState::WaitingForUser
            ) {
                break status;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("update must reach a terminal state")
}

#[derive(Default)]
pub(super) struct TestRuntime {
    next_id: AtomicU64,
    fail_time: AtomicBool,
    time_calls: AtomicU64,
    fail_time_on_call: AtomicU64,
}

impl FollowedCompaniesRuntime for TestRuntime {
    fn now_ms(&self) -> Result<i64, FollowedCompaniesRuntimeError> {
        let call = self.time_calls.fetch_add(1, Ordering::AcqRel) + 1;
        if self.fail_time.load(Ordering::Acquire)
            || self.fail_time_on_call.load(Ordering::Acquire) == call
        {
            return Err(FollowedCompaniesRuntimeError);
        }
        Ok(1_000 + i64::try_from(self.next_id.load(Ordering::Acquire)).unwrap())
    }

    fn next_id(&self, prefix: &str) -> Result<String, FollowedCompaniesRuntimeError> {
        let id = self.next_id.fetch_add(1, Ordering::AcqRel) + 1;
        Ok(format!("{prefix}-{id}"))
    }
}

impl TestRuntime {
    pub(super) fn fail_time(&self) {
        self.fail_time.store(true, Ordering::Release);
    }

    pub(super) fn fail_time_on_call(&self, call: u64) {
        self.fail_time_on_call.store(call, Ordering::Release);
    }
}

pub(super) async fn assert_fatal_optional_module_begin_is_consistent() {
    for runtime_fault in [true, false] {
        let root = tempfile::tempdir().unwrap();
        let mut store =
            catalyst_selected_channel::followed_companies::FollowedCompaniesStore::open(
                root.path(),
            )
            .unwrap();
        store
            .follow(company(CODE_A, "key-a", "企业甲"), 10)
            .unwrap();
        if !runtime_fault {
            Connection::open(store.database_path())
                .unwrap()
                .execute_batch(
                    "CREATE TRIGGER fail_risk_begin
                     BEFORE UPDATE OF state ON followed_company_update_run_modules
                     WHEN NEW.module='risk_overview' AND NEW.state='running'
                     BEGIN SELECT RAISE(ABORT, 'synthetic begin failure'); END;",
                )
                .unwrap();
        }
        let runtime = Arc::new(TestRuntime::default());
        if runtime_fault {
            runtime.fail_time_on_call(6);
        }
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
            catalyst_selected_channel::followed_companies::QccOperationGate::new(runtime.clone()),
            runtime,
            observer,
        );

        service.start_update().unwrap();
        let terminal = wait_for_terminal(&service).await;
        let expected_error = if runtime_fault {
            catalyst_selected_channel::followed_companies::UpdateErrorCode::RuntimeUnavailable
        } else {
            catalyst_selected_channel::followed_companies::UpdateErrorCode::Storage
        };
        assert_eq!(
            (
                terminal.state,
                terminal.completed_companies,
                terminal.error_code
            ),
            (UpdateStatusState::Failed, 1, Some(expected_error))
        );
        assert_eq!(
            observed.lock().unwrap().last().unwrap().completed_companies,
            1
        );

        let connection =
            Connection::open(root.path().join("followed-companies-v1.sqlite3")).unwrap();
        let persisted: (
            String,
            i64,
            String,
            String,
            String,
            String,
            String,
            i64,
            i64,
            i64,
        ) = connection
            .query_row(
                "SELECT r.state,r.completed_companies,r.error_code,
                        c.state,c.error_code,m.state,m.error_code,
                        (SELECT COUNT(*) FROM followed_company_update_run_modules
                         WHERE run_id=r.run_id AND state='cancelled'),
                        (SELECT COUNT(*) FROM followed_company_snapshots
                         WHERE unified_social_credit_code=?2
                           AND module IN ('overview','registration')),
                        (SELECT COUNT(*) FROM followed_company_staging_rows)
                 FROM followed_company_update_runs r
                 JOIN followed_company_update_run_companies c ON c.run_id=r.run_id
                 JOIN followed_company_update_run_modules m
                   ON m.run_id=r.run_id
                  AND m.unified_social_credit_code=c.unified_social_credit_code
                  AND m.module='risk_overview'
                 WHERE r.run_id=?1",
                [&terminal.run_id, CODE_A],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                        row.get(8)?,
                        row.get(9)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(
            persisted,
            (
                "failed".to_owned(),
                1,
                expected_error.as_str().to_owned(),
                "partial".to_owned(),
                expected_error.as_str().to_owned(),
                "failed".to_owned(),
                expected_error.as_str().to_owned(),
                8,
                2,
                0,
            )
        );
    }
}

pub(super) async fn assert_stop_before_first_poll_prevents_request() {
    let root = tempfile::tempdir().unwrap();
    let mut store =
        catalyst_selected_channel::followed_companies::FollowedCompaniesStore::open(root.path())
            .unwrap();
    store
        .follow(company(CODE_A, "key-a", "企业甲"), 10)
        .unwrap();
    let runtime = Arc::new(TestRuntime::default());
    let browser = Arc::new(FirstPollBoundaryPort::default());
    let service = update_service(
        store,
        Arc::new(catalyst_selected_channel::followed_companies::QccWorkflow::new(browser.clone())),
        catalyst_selected_channel::followed_companies::QccOperationGate::new(runtime.clone()),
        runtime,
    );

    service.start_update().unwrap();
    browser.wait_until_future_created().await;
    service.stop_update().unwrap();
    assert_eq!(browser.request_count(), 0);
    browser.release_future();
    assert_eq!(
        wait_for_terminal(&service).await.state,
        UpdateRunState::Cancelled
    );
    assert_eq!(browser.request_count(), 0);
}

pub(super) async fn assert_empty_update_stop_is_successful() {
    let root = tempfile::tempdir().unwrap();
    let store =
        catalyst_selected_channel::followed_companies::FollowedCompaniesStore::open(root.path())
            .unwrap();
    let runtime = Arc::new(TestRuntime::default());
    let browser = Arc::new(CommandBoundaryPort::default());
    let service = update_service(
        store,
        Arc::new(catalyst_selected_channel::followed_companies::QccWorkflow::new(browser.clone())),
        catalyst_selected_channel::followed_companies::QccOperationGate::new(runtime.clone()),
        runtime,
    );
    service.start_update().unwrap();
    service.stop_update().unwrap();
    assert_eq!(
        wait_for_terminal(&service).await.state,
        UpdateRunState::Succeeded
    );
    assert_eq!(browser.command_count(), 0);
}

#[derive(Clone)]
pub(super) struct FakeUpdateQcc {
    companies: Arc<HashMap<String, (String, String)>>,
    company_order: Arc<Mutex<Vec<String>>>,
    action_order: Arc<Mutex<Vec<String>>>,
    page_counts: Arc<Mutex<HashMap<(String, CompanyModule), usize>>>,
    page_reads: Arc<Mutex<HashMap<(String, CompanyModule), usize>>>,
    first_started: Arc<Semaphore>,
    first_release: Arc<Semaphore>,
    first_open: Arc<AtomicBool>,
    identity_overrides: Arc<Mutex<HashMap<String, QccCompanyIdentity>>>,
    direct_errors:
        Arc<Mutex<HashMap<String, catalyst_selected_channel::followed_companies::WorkflowError>>>,
    direct_states: Arc<Mutex<HashMap<(String, CompanyModule), QccDirectModuleState>>>,
    page_overrides: Arc<Mutex<HashMap<PageKey, QccTablePage>>>,
    table_errors: Arc<
        Mutex<
            HashMap<
                (String, CompanyModule),
                catalyst_selected_channel::followed_companies::WorkflowError,
            >,
        >,
    >,
    advance_errors: Arc<
        Mutex<
            HashMap<
                (String, CompanyModule),
                catalyst_selected_channel::followed_companies::WorkflowError,
            >,
        >,
    >,
    blocked_advance: Arc<Mutex<Option<(String, CompanyModule)>>>,
    advance_started: Arc<Semaphore>,
    advance_release: Arc<Semaphore>,
    panic_open: Arc<AtomicBool>,
    panic_company: Arc<Mutex<Option<String>>>,
    login_state: Arc<Mutex<QccLoginState>>,
}

impl FakeUpdateQcc {
    pub(super) fn new(companies: HashMap<String, (String, String)>) -> Self {
        Self {
            companies: Arc::new(companies),
            company_order: Arc::new(Mutex::new(Vec::new())),
            action_order: Arc::new(Mutex::new(Vec::new())),
            page_counts: Arc::new(Mutex::new(HashMap::new())),
            page_reads: Arc::new(Mutex::new(HashMap::new())),
            first_started: Arc::new(Semaphore::new(0)),
            first_release: Arc::new(Semaphore::new(0)),
            first_open: Arc::new(AtomicBool::new(false)),
            identity_overrides: Arc::new(Mutex::new(HashMap::new())),
            direct_errors: Arc::new(Mutex::new(HashMap::new())),
            direct_states: Arc::new(Mutex::new(HashMap::new())),
            page_overrides: Arc::new(Mutex::new(HashMap::new())),
            table_errors: Arc::new(Mutex::new(HashMap::new())),
            advance_errors: Arc::new(Mutex::new(HashMap::new())),
            blocked_advance: Arc::new(Mutex::new(None)),
            advance_started: Arc::new(Semaphore::new(0)),
            advance_release: Arc::new(Semaphore::new(0)),
            panic_open: Arc::new(AtomicBool::new(false)),
            panic_company: Arc::new(Mutex::new(None)),
            login_state: Arc::new(Mutex::new(QccLoginState::LoggedIn)),
        }
    }

    pub(super) fn block_first_company(&self) {
        self.first_open.store(true, Ordering::Release);
    }

    pub(super) fn set_pages(&self, code: &str, module: CompanyModule, pages: usize) {
        self.page_counts
            .lock()
            .unwrap()
            .insert((code.to_owned(), module), pages);
    }

    pub(super) async fn wait_until_first_company_started(&self) {
        self.first_started.acquire().await.unwrap().forget();
    }

    pub(super) fn release_first_company(&self) {
        self.first_release.add_permits(1);
    }

    pub(super) fn set_identity(&self, code: &str, identity: QccCompanyIdentity) {
        self.identity_overrides
            .lock()
            .unwrap()
            .insert(code.to_owned(), identity);
    }

    pub(super) fn set_direct_state(
        &self,
        code: &str,
        module: CompanyModule,
        state: QccDirectModuleState,
    ) {
        self.direct_states
            .lock()
            .unwrap()
            .insert((code.to_owned(), module), state);
    }

    pub(super) fn fail_direct(
        &self,
        code: &str,
        error: catalyst_selected_channel::followed_companies::WorkflowError,
    ) {
        self.direct_errors
            .lock()
            .unwrap()
            .insert(code.to_owned(), error);
    }

    pub(super) fn override_page(
        &self,
        code: &str,
        module: CompanyModule,
        page: usize,
        value: QccTablePage,
    ) {
        self.page_overrides
            .lock()
            .unwrap()
            .insert((code.to_owned(), module, page), value);
    }

    pub(super) fn fail_table(
        &self,
        code: &str,
        module: CompanyModule,
        error: catalyst_selected_channel::followed_companies::WorkflowError,
    ) {
        self.table_errors
            .lock()
            .unwrap()
            .insert((code.to_owned(), module), error);
    }

    #[allow(dead_code)]
    pub(super) fn fail_next_advance(
        &self,
        code: &str,
        module: CompanyModule,
        error: catalyst_selected_channel::followed_companies::WorkflowError,
    ) {
        self.advance_errors
            .lock()
            .unwrap()
            .insert((code.to_owned(), module), error);
    }

    pub(super) fn block_advance(&self, code: &str, module: CompanyModule) {
        *self.blocked_advance.lock().unwrap() = Some((code.to_owned(), module));
    }

    pub(super) async fn wait_until_advance_started(&self) {
        self.advance_started.acquire().await.unwrap().forget();
    }

    pub(super) fn release_advance(&self) {
        self.advance_release.add_permits(1);
    }

    pub(super) fn panic_on_open(&self) {
        self.panic_open.store(true, Ordering::Release);
    }

    pub(super) fn panic_on_company(&self, code: &str) {
        *self.panic_company.lock().unwrap() = Some(code.to_owned());
    }

    pub(super) fn set_login(&self, state: QccLoginState) {
        *self.login_state.lock().unwrap() = state;
    }

    pub(super) fn company_order(&self) -> Vec<String> {
        self.company_order.lock().unwrap().clone()
    }

    #[allow(dead_code)]
    pub(super) fn action_order(&self) -> Vec<String> {
        self.action_order.lock().unwrap().clone()
    }

    pub(super) fn page_reads(&self, code: &str, module: CompanyModule) -> usize {
        self.page_reads
            .lock()
            .unwrap()
            .get(&(code.to_owned(), module))
            .copied()
            .unwrap_or(0)
    }

    pub(super) fn identity(&self, code: &str) -> QccCompanyIdentity {
        if let Some(identity) = self.identity_overrides.lock().unwrap().get(code) {
            return identity.clone();
        }
        let (key_no, name) = self.companies.get(code).unwrap();
        QccCompanyIdentity {
            origin: "https://www.qcc.com".to_owned(),
            company_name: name.clone(),
            unified_social_credit_code: code.to_owned(),
            qcc_key_no: key_no.clone(),
            module_titles: Vec::new(),
        }
    }

    pub(super) fn page(&self, code: &str, module: CompanyModule, page: usize) -> QccTablePage {
        *self
            .page_reads
            .lock()
            .unwrap()
            .entry((code.to_owned(), module))
            .or_default() += 1;
        let total_pages = self
            .page_counts
            .lock()
            .unwrap()
            .get(&(code.to_owned(), module))
            .copied()
            .unwrap_or(1);
        if let Some(value) =
            self.page_overrides
                .lock()
                .unwrap()
                .get(&(code.to_owned(), module, page))
        {
            return value.clone();
        }
        if total_pages == 1 {
            return QccTablePage {
                module: module.as_str().to_owned(),
                module_title: module_title(module).to_owned(),
                headers: vec!["企业名称".to_owned()],
                rows: Vec::new(),
                public_total: 0,
                page_marker: "1/1".to_owned(),
                has_next: false,
                next_disabled: true,
            };
        }
        QccTablePage {
            module: module.as_str().to_owned(),
            module_title: module_title(module).to_owned(),
            headers: vec!["变更日期".to_owned(), "变更项目".to_owned()],
            rows: vec![vec![format!("2026-01-{page:02}"), format!("项目{page}")]],
            public_total: total_pages,
            page_marker: format!("{page}/{total_pages}"),
            has_next: page < total_pages,
            next_disabled: page == total_pages,
        }
    }
}

impl QccCompanySearchPort for FakeUpdateQcc {
    fn check_login(self: Arc<Self>) -> QccServiceFuture<QccLoginState> {
        self.action_order.lock().unwrap().push("login".to_owned());
        let state = *self.login_state.lock().unwrap();
        Box::pin(async move { Ok(state) })
    }

    fn prepare_login(self: Arc<Self>) -> QccServiceFuture<QccLoginState> {
        self.check_login()
    }

    fn search(self: Arc<Self>, _query: String) -> QccServiceFuture<Vec<QccSearchCandidate>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn open_company(
        self: Arc<Self>,
        candidate: QccSearchCandidate,
    ) -> QccServiceFuture<QccCompanyIdentity> {
        self.action_order.lock().unwrap().push("open".to_owned());
        let key_no = candidate
            .qcc_url
            .trim_start_matches("https://www.qcc.com/firm/")
            .trim_end_matches(".html")
            .to_owned();
        let code = self
            .companies
            .iter()
            .find(|(_, (key, _))| key == &key_no)
            .map(|(code, _)| code.clone())
            .unwrap();
        self.company_order.lock().unwrap().push(code.clone());
        let identity = self.identity(&code);
        let should_block = self.first_open.swap(false, Ordering::AcqRel);
        let should_panic = self.panic_open.swap(false, Ordering::AcqRel)
            || self.panic_company.lock().unwrap().as_deref() == Some(&code);
        let started = self.first_started.clone();
        let release = self.first_release.clone();
        Box::pin(async move {
            assert!(!should_panic, "synthetic updater task panic");
            if should_block {
                started.add_permits(1);
                release.acquire().await.unwrap().forget();
            }
            Ok(identity)
        })
    }

    fn read_direct_modules(
        self: Arc<Self>,
        company: QccCompanyIdentity,
        guard: BrowserCommandGuard,
    ) -> QccServiceFuture<QccDirectModules> {
        self.action_order.lock().unwrap().push("direct".to_owned());
        let code = company.unified_social_credit_code;
        if let Some(error) = self.direct_errors.lock().unwrap().get(&code).copied() {
            return Box::pin(async move { Err(error) });
        }
        let fields = vec![StructuredField {
            key: "unifiedSocialCreditCode".to_owned(),
            label: "统一社会信用代码".to_owned(),
            value: code.clone(),
        }];
        let states = self.direct_states.lock().unwrap().clone();
        Box::pin(async move {
            if guard.cancelled() {
                return Err(
                    catalyst_selected_channel::followed_companies::WorkflowError::Cancelled,
                );
            }
            let mut modules = QccDirectModules {
                overview: ready_direct("企业概况", fields.clone()),
                registration: ready_direct("工商信息", fields),
                risk_overview: empty_direct("风险概览"),
                actual_controller: empty_direct("实际控制人"),
                peer_analysis: empty_direct("同业分析"),
            };
            for module in [
                CompanyModule::RiskOverview,
                CompanyModule::ActualController,
                CompanyModule::PeerAnalysis,
            ] {
                if let Some(state) = states.get(&(code.clone(), module)) {
                    *direct_for_module(&mut modules, module) = direct_with_state(module, *state);
                }
            }
            Ok(modules)
        })
    }

    fn read_table_page(
        self: Arc<Self>,
        company: QccCompanyIdentity,
        module: CompanyModule,
        guard: BrowserCommandGuard,
    ) -> QccServiceFuture<QccTablePage> {
        self.action_order
            .lock()
            .unwrap()
            .push(format!("read:{}", module.as_str()));
        if let Some(error) = self
            .table_errors
            .lock()
            .unwrap()
            .get(&(company.unified_social_credit_code.clone(), module))
            .copied()
        {
            return Box::pin(async move { Err(error) });
        }
        if guard.cancelled() {
            return Box::pin(async {
                Err(catalyst_selected_channel::followed_companies::WorkflowError::Cancelled)
            });
        }
        let page = self.page(&company.unified_social_credit_code, module, 1);
        Box::pin(async move { Ok(page) })
    }

    fn advance_table_page(
        self: Arc<Self>,
        company: QccCompanyIdentity,
        module: CompanyModule,
        current_page_marker: String,
        guard: BrowserCommandGuard,
    ) -> QccServiceFuture<QccTablePage> {
        self.action_order
            .lock()
            .unwrap()
            .push(format!("advance:{}", module.as_str()));
        if let Some(error) = self
            .advance_errors
            .lock()
            .unwrap()
            .remove(&(company.unified_social_credit_code.clone(), module))
        {
            return Box::pin(async move { Err(error) });
        }
        let current = current_page_marker
            .split('/')
            .next()
            .unwrap()
            .parse::<usize>()
            .unwrap();
        let page = self.page(&company.unified_social_credit_code, module, current + 1);
        let should_block = self.blocked_advance.lock().unwrap().as_ref()
            == Some(&(company.unified_social_credit_code, module));
        let started = self.advance_started.clone();
        let release = self.advance_release.clone();
        Box::pin(async move {
            if should_block {
                started.add_permits(1);
                release.acquire().await.unwrap().forget();
            }
            if guard.cancelled() {
                Err(catalyst_selected_channel::followed_companies::WorkflowError::Cancelled)
            } else {
                Ok(page)
            }
        })
    }
}

fn ready_direct(title: &str, fields: Vec<StructuredField>) -> QccDirectModule {
    QccDirectModule {
        module_title: Some(title.to_owned()),
        state: QccDirectModuleState::Ready,
        fields,
    }
}

fn empty_direct(title: &str) -> QccDirectModule {
    QccDirectModule {
        module_title: Some(title.to_owned()),
        state: QccDirectModuleState::Empty,
        fields: Vec::new(),
    }
}

fn module_title(module: CompanyModule) -> &'static str {
    match module {
        CompanyModule::Shareholders => "股东信息",
        CompanyModule::KeyPersonnel => "主要人员",
        CompanyModule::OutwardInvestments => "对外投资",
        CompanyModule::ControlledCompanies => "控制企业",
        CompanyModule::ChangeRecords => "变更记录",
        CompanyModule::Branches => "分支机构",
        _ => panic!("not a table module"),
    }
}

fn direct_for_module(
    modules: &mut QccDirectModules,
    module: CompanyModule,
) -> &mut QccDirectModule {
    match module {
        CompanyModule::RiskOverview => &mut modules.risk_overview,
        CompanyModule::ActualController => &mut modules.actual_controller,
        CompanyModule::PeerAnalysis => &mut modules.peer_analysis,
        _ => panic!("not an optional direct module"),
    }
}

fn direct_with_state(module: CompanyModule, state: QccDirectModuleState) -> QccDirectModule {
    let title = match module {
        CompanyModule::RiskOverview => "风险概览",
        CompanyModule::ActualController => "实际控制人",
        CompanyModule::PeerAnalysis => "同业分析",
        _ => panic!("not an optional direct module"),
    };
    match state {
        QccDirectModuleState::Ready => ready_direct(
            title,
            vec![StructuredField {
                key: "name".to_owned(),
                label: "名称".to_owned(),
                value: "测试值".to_owned(),
            }],
        ),
        QccDirectModuleState::Empty => empty_direct(title),
        QccDirectModuleState::Unavailable | QccDirectModuleState::Failed => QccDirectModule {
            module_title: Some(title.to_owned()),
            state,
            fields: Vec::new(),
        },
    }
}

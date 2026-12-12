use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use thiserror::Error;

use super::candidate_cache::{CANDIDATE_TTL_MS, CacheError, CandidateCache};
use super::module_collectors::UPDATE_MODULES;
use super::updater::{
    BatchContext, CancellationFlag, UpdateCoordinator, UpdateObserver, UpdateStatus, spawn_update,
};
use super::{
    BrowserCommandGuard, BrowserCommandPort, CompanyCandidate, CompanyEvent, CompanyModule,
    CompanyQuery, CompanySearchGroup, CompanySearchResult, ConfirmedCompany, EventQuery,
    FollowRequest, FollowedCompaniesError, FollowedCompaniesOverview, FollowedCompaniesRuntime,
    FollowedCompaniesRuntimeError, FollowedCompaniesStore, FollowedCompanyDetail, GateError,
    ModuleRow, Page, PageQuery, QccCompanyIdentity, QccDirectModules, QccLoginState,
    QccOperationGate, QccOperationLease, QccSearchCandidate, QccTablePage, QccWorkflow,
    ResumeError, SystemUpdatePacer, UpdateErrorCode, UpdatePacer, UpdateStatusState, WorkflowError,
};

pub type QccServiceFuture<T> =
    Pin<Box<dyn Future<Output = Result<T, WorkflowError>> + Send + 'static>>;

pub trait QccCompanySearchPort: Send + Sync + 'static {
    fn check_login(self: Arc<Self>) -> QccServiceFuture<QccLoginState>;
    fn check_login_for_update(
        self: Arc<Self>,
        guard: BrowserCommandGuard,
    ) -> QccServiceFuture<QccLoginState> {
        Box::pin(async move {
            if guard.cancelled() {
                return Err(WorkflowError::Cancelled);
            }
            let result = self.check_login().await;
            if guard.cancelled() {
                Err(WorkflowError::Cancelled)
            } else {
                result
            }
        })
    }
    fn prepare_login(self: Arc<Self>) -> QccServiceFuture<QccLoginState>;
    fn search(self: Arc<Self>, query: String) -> QccServiceFuture<Vec<QccSearchCandidate>>;
    fn open_company(
        self: Arc<Self>,
        candidate: QccSearchCandidate,
    ) -> QccServiceFuture<QccCompanyIdentity>;
    fn open_company_for_update(
        self: Arc<Self>,
        candidate: QccSearchCandidate,
        guard: BrowserCommandGuard,
    ) -> QccServiceFuture<QccCompanyIdentity> {
        Box::pin(async move {
            if guard.cancelled() {
                return Err(WorkflowError::Cancelled);
            }
            let result = self.open_company(candidate).await;
            if guard.cancelled() {
                Err(WorkflowError::Cancelled)
            } else {
                result
            }
        })
    }
    fn read_direct_modules(
        self: Arc<Self>,
        _company: QccCompanyIdentity,
        guard: BrowserCommandGuard,
    ) -> QccServiceFuture<QccDirectModules> {
        Box::pin(async move {
            if guard.cancelled() {
                Err(WorkflowError::Cancelled)
            } else {
                Err(WorkflowError::BrowserCommandFailed)
            }
        })
    }
    fn read_table_page(
        self: Arc<Self>,
        _company: QccCompanyIdentity,
        _module: CompanyModule,
        guard: BrowserCommandGuard,
    ) -> QccServiceFuture<QccTablePage> {
        Box::pin(async move {
            if guard.cancelled() {
                Err(WorkflowError::Cancelled)
            } else {
                Err(WorkflowError::BrowserCommandFailed)
            }
        })
    }
    fn advance_table_page(
        self: Arc<Self>,
        _company: QccCompanyIdentity,
        _module: CompanyModule,
        _current_page_marker: String,
        guard: BrowserCommandGuard,
    ) -> QccServiceFuture<QccTablePage> {
        Box::pin(async move {
            if guard.cancelled() {
                Err(WorkflowError::Cancelled)
            } else {
                Err(WorkflowError::BrowserCommandFailed)
            }
        })
    }
}

impl QccCompanySearchPort for QccWorkflow {
    fn check_login(self: Arc<Self>) -> QccServiceFuture<QccLoginState> {
        Box::pin(async move { QccWorkflow::check_login(&self).await })
    }

    fn check_login_for_update(
        self: Arc<Self>,
        guard: BrowserCommandGuard,
    ) -> QccServiceFuture<QccLoginState> {
        Box::pin(async move { QccWorkflow::check_login_guarded(&self, &guard).await })
    }

    fn prepare_login(self: Arc<Self>) -> QccServiceFuture<QccLoginState> {
        Box::pin(async move { QccWorkflow::prepare_login(&self).await })
    }

    fn search(self: Arc<Self>, query: String) -> QccServiceFuture<Vec<QccSearchCandidate>> {
        Box::pin(async move { QccWorkflow::search(&self, &query).await })
    }

    fn open_company(
        self: Arc<Self>,
        candidate: QccSearchCandidate,
    ) -> QccServiceFuture<QccCompanyIdentity> {
        Box::pin(async move { QccWorkflow::open_company(&self, &candidate).await })
    }

    fn open_company_for_update(
        self: Arc<Self>,
        candidate: QccSearchCandidate,
        guard: BrowserCommandGuard,
    ) -> QccServiceFuture<QccCompanyIdentity> {
        Box::pin(async move { QccWorkflow::open_company_guarded(&self, &candidate, &guard).await })
    }

    fn read_direct_modules(
        self: Arc<Self>,
        company: QccCompanyIdentity,
        guard: BrowserCommandGuard,
    ) -> QccServiceFuture<QccDirectModules> {
        Box::pin(
            async move { QccWorkflow::read_direct_modules_guarded(&self, &company, &guard).await },
        )
    }

    fn read_table_page(
        self: Arc<Self>,
        company: QccCompanyIdentity,
        module: CompanyModule,
        guard: BrowserCommandGuard,
    ) -> QccServiceFuture<QccTablePage> {
        Box::pin(async move {
            QccWorkflow::read_table_page_guarded(&self, &company, module, &guard).await
        })
    }

    fn advance_table_page(
        self: Arc<Self>,
        company: QccCompanyIdentity,
        module: CompanyModule,
        current_page_marker: String,
        guard: BrowserCommandGuard,
    ) -> QccServiceFuture<QccTablePage> {
        Box::pin(async move {
            QccWorkflow::advance_table_page_guarded(
                &self,
                &company,
                module,
                &current_page_marker,
                &guard,
            )
            .await
        })
    }
}

pub struct FollowedCompaniesService {
    store: Arc<Mutex<FollowedCompaniesStore>>,
    qcc: Arc<dyn QccCompanySearchPort>,
    gate: QccOperationGate,
    runtime: Arc<dyn FollowedCompaniesRuntime>,
    pacer: Arc<dyn UpdatePacer>,
    candidates: Mutex<CandidateCache>,
    login_lease: tokio::sync::Mutex<Option<QccOperationLease>>,
    cached_login_state: Mutex<QccLoginState>,
    updates: UpdateCoordinator,
}

impl FollowedCompaniesService {
    pub fn open(
        root: &Path,
        browser: Arc<dyn BrowserCommandPort>,
    ) -> Result<Self, FollowedCompaniesServiceError> {
        Self::open_with_observer(root, browser, Arc::new(|_: UpdateStatus| {}))
    }

    pub fn open_with_observer(
        root: &Path,
        browser: Arc<dyn BrowserCommandPort>,
        observer: Arc<dyn UpdateObserver>,
    ) -> Result<Self, FollowedCompaniesServiceError> {
        let store = FollowedCompaniesStore::open(root)?;
        let runtime: Arc<dyn FollowedCompaniesRuntime> = Arc::new(SystemFollowedCompaniesRuntime);
        let qcc: Arc<dyn QccCompanySearchPort> = Arc::new(QccWorkflow::new(browser));
        Ok(Self::new_with_observer(
            store,
            qcc,
            QccOperationGate::new(Arc::clone(&runtime)),
            runtime,
            observer,
        ))
    }

    pub fn open_for_account_with_observer(
        root: &Path,
        product_account_id: &str,
        browser: Arc<dyn BrowserCommandPort>,
        observer: Arc<dyn UpdateObserver>,
    ) -> Result<Self, FollowedCompaniesServiceError> {
        let store = FollowedCompaniesStore::open_for_account(root, product_account_id)?;
        let runtime: Arc<dyn FollowedCompaniesRuntime> = Arc::new(SystemFollowedCompaniesRuntime);
        let qcc: Arc<dyn QccCompanySearchPort> = Arc::new(QccWorkflow::new(browser));
        Ok(Self::new_with_observer(
            store,
            qcc,
            QccOperationGate::new(Arc::clone(&runtime)),
            runtime,
            observer,
        ))
    }

    pub fn new(
        store: FollowedCompaniesStore,
        qcc: Arc<dyn QccCompanySearchPort>,
        gate: QccOperationGate,
        runtime: Arc<dyn FollowedCompaniesRuntime>,
    ) -> Self {
        Self::new_with_observer(store, qcc, gate, runtime, Arc::new(|_: UpdateStatus| {}))
    }

    pub fn new_with_observer(
        store: FollowedCompaniesStore,
        qcc: Arc<dyn QccCompanySearchPort>,
        gate: QccOperationGate,
        runtime: Arc<dyn FollowedCompaniesRuntime>,
        observer: Arc<dyn UpdateObserver>,
    ) -> Self {
        Self::new_with_observer_and_pacer(
            store,
            qcc,
            gate,
            runtime,
            observer,
            Arc::new(SystemUpdatePacer),
        )
    }

    pub fn new_with_observer_and_pacer(
        store: FollowedCompaniesStore,
        qcc: Arc<dyn QccCompanySearchPort>,
        gate: QccOperationGate,
        runtime: Arc<dyn FollowedCompaniesRuntime>,
        observer: Arc<dyn UpdateObserver>,
        pacer: Arc<dyn UpdatePacer>,
    ) -> Self {
        Self {
            store: Arc::new(Mutex::new(store)),
            qcc,
            gate,
            runtime,
            pacer,
            candidates: Mutex::new(CandidateCache::new()),
            login_lease: tokio::sync::Mutex::new(None),
            cached_login_state: Mutex::new(QccLoginState::Unknown),
            updates: UpdateCoordinator::new(observer),
        }
    }

    pub async fn search(
        &self,
        lines: Vec<String>,
    ) -> Result<CompanySearchResult, FollowedCompaniesServiceError> {
        let queries = normalize_queries(lines)?;
        let _lease = self.gate.acquire_search().map_err(map_gate_error)?;
        let login_state = match Arc::clone(&self.qcc).check_login().await {
            Ok(state) => state,
            Err(error) => {
                self.clear_candidates()?;
                return Err(error.into());
            }
        };
        if login_state != QccLoginState::LoggedIn {
            self.clear_candidates()?;
        }
        require_logged_in(login_state)?;

        let search_session_id = self.next_id("search")?;
        let mut unique_groups = HashMap::<String, Vec<CompanyCandidate>>::new();
        let mut cached = HashMap::<String, HashMap<String, QccSearchCandidate>>::new();
        for query in unique_queries(&queries) {
            let found = match Arc::clone(&self.qcc).search(query.original.clone()).await {
                Ok(found) => found,
                Err(error) => {
                    self.clear_candidates()?;
                    return Err(error.into());
                }
            };
            let mut public_candidates = Vec::new();
            let mut internal_candidates = HashMap::new();
            for candidate in found.into_iter().take(10) {
                let candidate_id = self.next_id("candidate")?;
                public_candidates.push(CompanyCandidate {
                    candidate_id: candidate_id.clone(),
                    name: candidate.name.clone(),
                    unified_social_credit_code: candidate.unified_social_credit_code.clone(),
                    status: candidate.status.clone(),
                    legal_representative: candidate.legal_representative.clone(),
                    region: candidate.region.clone(),
                    registered_capital: candidate.registered_capital.clone(),
                    established_on: candidate.established_on.clone(),
                });
                internal_candidates.insert(candidate_id, candidate);
            }
            unique_groups.insert(query.query_id.clone(), public_candidates);
            cached.insert(query.query_id.clone(), internal_candidates);
        }

        let groups = queries
            .into_iter()
            .map(|query| CompanySearchGroup {
                candidates: unique_groups
                    .get(&query.query_id)
                    .cloned()
                    .unwrap_or_default(),
                query_id: query.query_id,
                original_query: query.original,
            })
            .collect();
        let now_ms = self.now_ms()?;
        let expires_at_ms = now_ms
            .checked_add(CANDIDATE_TTL_MS)
            .ok_or(FollowedCompaniesServiceError::RuntimeUnavailable)?;
        self.candidates
            .lock()
            .map_err(|_| FollowedCompaniesServiceError::Unavailable)?
            .insert(search_session_id.clone(), now_ms, expires_at_ms, cached);
        Ok(CompanySearchResult {
            search_session_id,
            groups,
        })
    }

    pub async fn confirm(
        &self,
        request: FollowRequest,
    ) -> Result<Vec<FollowedCompanyConfirmation>, FollowedCompaniesServiceError> {
        let _lease = self.gate.acquire_confirmation().map_err(map_gate_error)?;
        let now_ms = self.now_ms()?;
        let selected = {
            self.candidates
                .lock()
                .map_err(|_| FollowedCompaniesServiceError::Unavailable)?
                .resolve(&request, now_ms)
                .map_err(map_cache_error)?
        };
        let mut selected_codes = HashSet::new();
        let mut companies = Vec::new();
        for candidate in selected {
            let search_credit_code = candidate.unified_social_credit_code.clone();
            let status = non_empty(candidate.status.clone());
            let identity = Arc::clone(&self.qcc).open_company(candidate).await?;
            if !valid_confirmed_identity(&identity)
                || search_credit_code
                    .as_deref()
                    .is_some_and(|code| code != identity.unified_social_credit_code)
            {
                return Err(WorkflowError::CompanyIdentityMismatch.into());
            }
            if selected_codes.insert(identity.unified_social_credit_code.clone()) {
                companies.push(ConfirmedCompany {
                    unified_social_credit_code: identity.unified_social_credit_code,
                    name: identity.company_name,
                    qcc_key_no: identity.qcc_key_no,
                    status,
                });
            }
        }
        self.store
            .lock()
            .map_err(|_| FollowedCompaniesServiceError::Unavailable)?
            .follow_many(&companies, now_ms)?;
        self.candidates
            .lock()
            .map_err(|_| FollowedCompaniesServiceError::Unavailable)?
            .consume(&request.search_session_id);
        Ok(companies
            .into_iter()
            .map(|company| FollowedCompanyConfirmation {
                unified_social_credit_code: company.unified_social_credit_code,
                name: company.name,
                status: company.status,
                update_state: CompanyUpdateState::NotUpdated,
            })
            .collect())
    }

    pub fn unfollow(
        &self,
        unified_social_credit_code: &str,
    ) -> Result<super::FollowedCompany, FollowedCompaniesServiceError> {
        let now_ms = self.now_ms()?;
        Ok(self
            .store
            .lock()
            .map_err(|_| FollowedCompaniesServiceError::Unavailable)?
            .unfollow(unified_social_credit_code, now_ms)?)
    }

    pub fn list_companies(
        &self,
        query: CompanyQuery,
    ) -> Result<Page<super::FollowedCompany>, FollowedCompaniesServiceError> {
        Ok(self
            .store
            .lock()
            .map_err(|_| FollowedCompaniesServiceError::Unavailable)?
            .list_companies(query)?)
    }

    pub fn overview(&self) -> Result<FollowedCompaniesOverview, FollowedCompaniesServiceError> {
        Ok(self
            .store
            .lock()
            .map_err(|_| FollowedCompaniesServiceError::Unavailable)?
            .overview()?)
    }

    pub fn company_detail(
        &self,
        unified_social_credit_code: &str,
    ) -> Result<FollowedCompanyDetail, FollowedCompaniesServiceError> {
        Ok(self
            .store
            .lock()
            .map_err(|_| FollowedCompaniesServiceError::Unavailable)?
            .company_detail(unified_social_credit_code)?)
    }

    pub fn conversation_sql(
        &self,
        unified_social_credit_code: &str,
    ) -> Result<super::CompanyConversationSql, FollowedCompaniesServiceError> {
        if !super::conversation_sql::valid_credit_code(unified_social_credit_code) {
            return Err(FollowedCompaniesServiceError::InvalidInput);
        }
        let store = self
            .store
            .lock()
            .map_err(|_| FollowedCompaniesServiceError::Unavailable)?;
        let detail = store.company_detail(unified_social_credit_code)?;
        let database_path = std::fs::canonicalize(store.database_path())
            .map_err(|_| FollowedCompaniesServiceError::Storage)?;
        super::conversation_sql::company_conversation_sql(detail, database_path)
    }

    pub fn list_module_rows(
        &self,
        unified_social_credit_code: &str,
        module: CompanyModule,
        query: PageQuery,
    ) -> Result<Page<ModuleRow>, FollowedCompaniesServiceError> {
        if !module.is_table() {
            return Err(FollowedCompaniesServiceError::InvalidInput);
        }
        Ok(self
            .store
            .lock()
            .map_err(|_| FollowedCompaniesServiceError::Unavailable)?
            .list_module_rows(unified_social_credit_code, module, query)?)
    }

    pub fn list_events(
        &self,
        query: EventQuery,
    ) -> Result<Page<CompanyEvent>, FollowedCompaniesServiceError> {
        Ok(self
            .store
            .lock()
            .map_err(|_| FollowedCompaniesServiceError::Unavailable)?
            .list_events(query)?)
    }

    pub fn export_for_home(
        &self,
    ) -> Result<super::FollowedCompaniesHomeExport, FollowedCompaniesServiceError> {
        let store = self
            .store
            .lock()
            .map_err(|_| FollowedCompaniesServiceError::Unavailable)?;
        let mut companies = Vec::new();
        let mut offset = 0;
        loop {
            let page = store.list_companies(CompanyQuery {
                followed: Some(true),
                offset,
                limit: 200,
            })?;
            companies.extend(page.data);
            let Some(next_offset) = page.next_offset else {
                break;
            };
            offset = next_offset;
        }
        let mut details = Vec::new();
        for company in &companies {
            let detail = store.company_detail(&company.unified_social_credit_code)?;
            details.extend(super::HomeCompanyDetail::from_detail(&detail));
        }
        let followed_codes = companies
            .iter()
            .map(|company| company.unified_social_credit_code.as_str())
            .collect::<HashSet<_>>();
        let mut events = Vec::new();
        let mut offset = 0;
        loop {
            let page = store.list_events(EventQuery {
                unified_social_credit_code: None,
                module: None,
                offset,
                limit: 200,
            })?;
            events.extend(page.data.into_iter().filter(|event| {
                followed_codes.contains(event.unified_social_credit_code.as_str())
            }));
            let Some(next_offset) = page.next_offset else {
                break;
            };
            offset = next_offset;
        }
        Ok(super::FollowedCompaniesHomeExport {
            companies: companies.iter().map(Into::into).collect(),
            details,
            events: events.iter().map(Into::into).collect(),
        })
    }

    pub async fn login_status(&self) -> Result<QccLoginState, FollowedCompaniesServiceError> {
        let _lease = match self.gate.acquire_login_status() {
            Ok(lease) => lease,
            Err(GateError::InUse) => return self.cached_login_state(),
            Err(error) => return Err(map_gate_error(error)),
        };
        let state = Arc::clone(&self.qcc).check_login().await?;
        self.remember_login_state(state)?;
        if state != QccLoginState::LoggedIn {
            self.clear_candidates()?;
        }
        Ok(state)
    }

    pub async fn prepare_login(&self) -> Result<QccLoginState, FollowedCompaniesServiceError> {
        let mut login_lease = self.login_lease.lock().await;
        let lease = self
            .gate
            .acquire_interactive_login()
            .map_err(map_gate_error)?;
        self.candidates
            .lock()
            .map_err(|_| FollowedCompaniesServiceError::Unavailable)?
            .clear();
        let state = Arc::clone(&self.qcc).prepare_login().await?;
        self.remember_login_state(state)?;
        *login_lease = Some(lease);
        Ok(state)
    }

    pub async fn check_login(&self) -> Result<QccLoginState, FollowedCompaniesServiceError> {
        let mut lease = self.login_lease.lock().await;
        if lease.as_ref().is_none_or(|lease| !lease.is_active()) {
            lease.take();
            return Err(FollowedCompaniesServiceError::LoginNotPrepared);
        }
        let state = Arc::clone(&self.qcc).check_login().await?;
        self.remember_login_state(state)?;
        if state == QccLoginState::LoggedIn {
            lease.take();
        }
        Ok(state)
    }

    pub async fn finish_login(&self) -> Result<QccLoginState, FollowedCompaniesServiceError> {
        let mut lease = self.login_lease.lock().await;
        if lease.as_ref().is_none_or(|lease| !lease.is_active()) {
            lease.take();
            return self.cached_login_state();
        }
        let result = Arc::clone(&self.qcc).check_login().await;
        lease.take();
        let state = result?;
        self.remember_login_state(state)?;
        if state != QccLoginState::LoggedIn {
            self.clear_candidates()?;
        }
        Ok(state)
    }

    pub fn operation_gate(&self) -> QccOperationGate {
        self.gate.clone()
    }

    pub fn start_update(&self) -> Result<UpdateStatus, FollowedCompaniesServiceError> {
        let lease = self.gate.acquire_update().map_err(map_gate_error)?;
        self.start_update_with_lease(lease)
    }

    pub async fn start_update_checked(
        &self,
    ) -> Result<UpdateStatus, FollowedCompaniesServiceError> {
        let lease = self.gate.acquire_update().map_err(map_gate_error)?;
        self.start_update_with_lease(lease)
    }

    fn start_update_with_lease(
        &self,
        lease: QccOperationLease,
    ) -> Result<UpdateStatus, FollowedCompaniesServiceError> {
        let run_id = self.next_id("update")?;
        let started_at_ms = self.now_ms()?;
        let companies = self
            .store
            .lock()
            .map_err(|_| FollowedCompaniesServiceError::Unavailable)?
            .begin_followed_update_run(&run_id, &UPDATE_MODULES, started_at_ms)?;
        let status = UpdateStatus {
            run_id: run_id.clone(),
            state: UpdateStatusState::Running,
            total_companies: companies.len(),
            completed_companies: 0,
            current_company_name: None,
            current_module: None,
            stop_requested: false,
            error_code: None,
            failure_occurred_at_ms: None,
            started_at_ms,
            finished_at_ms: None,
        };
        let cancellation = CancellationFlag::default();
        self.updates.begin(status.clone(), cancellation.clone());
        spawn_update(
            BatchContext {
                store: Arc::clone(&self.store),
                qcc: Arc::clone(&self.qcc),
                runtime: Arc::clone(&self.runtime),
                pacer: Arc::clone(&self.pacer),
                first_qcc_action: Arc::new(AtomicBool::new(true)),
                coordinator: self.updates.clone(),
                cancellation,
                run_id,
                companies,
                started_at_ms,
            },
            lease,
        );
        Ok(status)
    }

    pub fn stop_update(&self) -> Result<UpdateStatus, FollowedCompaniesServiceError> {
        self.updates
            .request_stop()
            .ok_or(FollowedCompaniesServiceError::UpdateNotRunning)
    }

    pub fn update_status(&self) -> Option<UpdateStatus> {
        self.updates.snapshot()
    }

    pub async fn resume_update(
        &self,
        run_id: &str,
    ) -> Result<UpdateStatus, FollowedCompaniesServiceError> {
        self.updates
            .begin_resume_check(run_id)
            .map_err(map_resume_error)?;
        let guard = match self.updates.command_guard(run_id) {
            Ok(guard) => guard,
            Err(error) => {
                let _ = self.updates.finish_resume_check(run_id);
                return Err(map_resume_error(error));
            }
        };
        match Arc::clone(&self.qcc).check_login_for_update(guard).await {
            Ok(QccLoginState::LoggedIn) => self.updates.resume(run_id).map_err(map_resume_error),
            Ok(state) => self.keep_update_waiting(run_id, update_error_for_login_state(state)),
            Err(error) if user_action_error(error).is_some() => self.keep_update_waiting(
                run_id,
                user_action_error(error).expect("page-state error was checked"),
            ),
            Err(error) => {
                let _ = self.updates.finish_resume_check(run_id);
                Err(error.into())
            }
        }
    }

    fn keep_update_waiting(
        &self,
        run_id: &str,
        error: UpdateErrorCode,
    ) -> Result<UpdateStatus, FollowedCompaniesServiceError> {
        let occurred_at_ms = self.now_ms()?;
        self.store
            .lock()
            .map_err(|_| FollowedCompaniesServiceError::Unavailable)?
            .record_update_waiting_failure(run_id, error.as_str(), occurred_at_ms)?;
        self.updates
            .keep_waiting(run_id, error, occurred_at_ms)
            .map_err(map_resume_error)
    }

    pub async fn shutdown(&self) {
        if self.updates.snapshot().is_some_and(|status| {
            matches!(
                status.state,
                UpdateStatusState::Running | UpdateStatusState::WaitingForUser
            )
        }) {
            let _ = self.updates.request_shutdown();
        }
        self.updates.wait_for_idle().await;
    }

    fn now_ms(&self) -> Result<i64, FollowedCompaniesServiceError> {
        self.runtime
            .now_ms()
            .ok()
            .filter(|value| *value >= 0)
            .ok_or(FollowedCompaniesServiceError::RuntimeUnavailable)
    }

    fn next_id(&self, prefix: &str) -> Result<String, FollowedCompaniesServiceError> {
        self.runtime
            .next_id(prefix)
            .map_err(|_| FollowedCompaniesServiceError::RuntimeUnavailable)
    }

    fn clear_candidates(&self) -> Result<(), FollowedCompaniesServiceError> {
        self.candidates
            .lock()
            .map_err(|_| FollowedCompaniesServiceError::Unavailable)?
            .clear();
        Ok(())
    }

    fn remember_login_state(
        &self,
        state: QccLoginState,
    ) -> Result<(), FollowedCompaniesServiceError> {
        *self
            .cached_login_state
            .lock()
            .map_err(|_| FollowedCompaniesServiceError::Unavailable)? = state;
        Ok(())
    }

    fn cached_login_state(&self) -> Result<QccLoginState, FollowedCompaniesServiceError> {
        self.cached_login_state
            .lock()
            .map(|state| *state)
            .map_err(|_| FollowedCompaniesServiceError::Unavailable)
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SearchQueryItem {
    pub query_id: String,
    pub original: String,
    normalized: String,
}

pub fn normalize_queries(
    lines: Vec<String>,
) -> Result<Vec<SearchQueryItem>, FollowedCompaniesServiceError> {
    let mut unique = HashMap::<String, String>::new();
    let mut output = Vec::new();
    for (index, raw) in lines.into_iter().enumerate() {
        let query = raw.trim();
        if query.is_empty() {
            continue;
        }
        if query.chars().count() > 100 || query.contains('\0') {
            return Err(FollowedCompaniesServiceError::InvalidInput);
        }
        let normalized = query.to_lowercase();
        let query_id = unique
            .entry(normalized.clone())
            .or_insert_with(|| format!("query-{index}"))
            .clone();
        output.push(SearchQueryItem {
            query_id,
            original: query.to_owned(),
            normalized,
        });
        if output.len() > 200 {
            return Err(FollowedCompaniesServiceError::InvalidInput);
        }
    }
    if output.is_empty() {
        return Err(FollowedCompaniesServiceError::InvalidInput);
    }
    Ok(output)
}

fn unique_queries(queries: &[SearchQueryItem]) -> Vec<&SearchQueryItem> {
    let mut seen = std::collections::HashSet::new();
    queries
        .iter()
        .filter(|query| seen.insert(query.normalized.as_str()))
        .collect()
}

fn require_logged_in(state: QccLoginState) -> Result<(), FollowedCompaniesServiceError> {
    match state {
        QccLoginState::LoggedIn => Ok(()),
        QccLoginState::LoggedOut => Err(FollowedCompaniesServiceError::LoginRequired),
        QccLoginState::Captcha => Err(FollowedCompaniesServiceError::HumanVerificationRequired),
        QccLoginState::RateLimited => Err(FollowedCompaniesServiceError::RateLimited),
        QccLoginState::Unknown => Err(FollowedCompaniesServiceError::BrowserUnavailable),
    }
}

fn update_error_for_login_state(state: QccLoginState) -> UpdateErrorCode {
    match state {
        QccLoginState::LoggedOut => UpdateErrorCode::LoginRequired,
        QccLoginState::Captcha => UpdateErrorCode::HumanVerificationRequired,
        QccLoginState::RateLimited => UpdateErrorCode::RateLimited,
        QccLoginState::Unknown => UpdateErrorCode::BrowserStateUnknown,
        QccLoginState::LoggedIn => unreachable!("logged-in state resumes directly"),
    }
}

pub(crate) fn user_action_error(error: WorkflowError) -> Option<UpdateErrorCode> {
    match error {
        WorkflowError::LoginRequired => Some(UpdateErrorCode::LoginRequired),
        WorkflowError::HumanVerificationRequired => {
            Some(UpdateErrorCode::HumanVerificationRequired)
        }
        WorkflowError::RateLimited => Some(UpdateErrorCode::RateLimited),
        WorkflowError::BrowserStateUnknown | WorkflowError::UnexpectedPage => {
            Some(UpdateErrorCode::BrowserStateUnknown)
        }
        _ => None,
    }
}

fn map_resume_error(error: ResumeError) -> FollowedCompaniesServiceError {
    match error {
        ResumeError::StaleRun | ResumeError::NotWaiting => {
            FollowedCompaniesServiceError::UpdateNotWaiting
        }
        ResumeError::CheckInFlight => FollowedCompaniesServiceError::QccSessionInUse,
        ResumeError::Unavailable => FollowedCompaniesServiceError::Unavailable,
    }
}

fn non_empty(value: String) -> Option<String> {
    (!value.trim().is_empty()).then_some(value)
}

fn valid_confirmed_identity(identity: &QccCompanyIdentity) -> bool {
    !identity.company_name.trim().is_empty()
        && identity.company_name.chars().count() <= 200
        && identity.unified_social_credit_code.len() == 18
        && identity
            .unified_social_credit_code
            .bytes()
            .all(|byte| b"0123456789ABCDEFGHJKLMNPQRTUWXY".contains(&byte))
        && !identity.qcc_key_no.is_empty()
        && identity.qcc_key_no.len() <= 128
        && identity
            .qcc_key_no
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn map_gate_error(error: GateError) -> FollowedCompaniesServiceError {
    match error {
        GateError::InUse => FollowedCompaniesServiceError::QccSessionInUse,
        GateError::Clock => FollowedCompaniesServiceError::RuntimeUnavailable,
        GateError::Unavailable => FollowedCompaniesServiceError::Unavailable,
    }
}

fn map_cache_error(error: CacheError) -> FollowedCompaniesServiceError {
    match error {
        CacheError::ExpiredOrUnknown => FollowedCompaniesServiceError::CandidateExpired,
        CacheError::InvalidSelection => FollowedCompaniesServiceError::InvalidCandidateSelection,
    }
}

impl From<WorkflowError> for FollowedCompaniesServiceError {
    fn from(value: WorkflowError) -> Self {
        match value {
            WorkflowError::Cancelled => Self::BrowserUnavailable,
            WorkflowError::LoginRequired => Self::LoginRequired,
            WorkflowError::HumanVerificationRequired => Self::HumanVerificationRequired,
            WorkflowError::RateLimited => Self::RateLimited,
            WorkflowError::InvalidInput => Self::InvalidInput,
            WorkflowError::InvalidBrowserResponse
            | WorkflowError::BrowserCommandFailed
            | WorkflowError::BrowserProtocolFailed
            | WorkflowError::BrowserExecutionFailed
            | WorkflowError::ModuleUnavailable
            | WorkflowError::InvalidOrigin
            | WorkflowError::UnexpectedPage
            | WorkflowError::CompanyIdentityMismatch
            | WorkflowError::PageIdentityMismatch
            | WorkflowError::NoNextPage
            | WorkflowError::PageAdvanceFailed
            | WorkflowError::BrowserStateUnknown => Self::BrowserUnavailable,
        }
    }
}

impl From<FollowedCompaniesError> for FollowedCompaniesServiceError {
    fn from(value: FollowedCompaniesError) -> Self {
        match value {
            FollowedCompaniesError::NotFound => Self::NotFound,
            FollowedCompaniesError::InvalidQuery
            | FollowedCompaniesError::InvalidMutation
            | FollowedCompaniesError::InvalidProductAccountId => Self::InvalidInput,
            FollowedCompaniesError::Migration(_)
            | FollowedCompaniesError::Database(_)
            | FollowedCompaniesError::Io(_)
            | FollowedCompaniesError::SchemaTooNew(_)
            | FollowedCompaniesError::InvalidTimestamp
            | FollowedCompaniesError::InvalidStoredValue => Self::Storage,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CompanyUpdateState {
    NotUpdated,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FollowedCompanyConfirmation {
    pub unified_social_credit_code: String,
    pub name: String,
    pub status: Option<String>,
    pub update_state: CompanyUpdateState,
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum FollowedCompaniesServiceError {
    #[error("followed companies input is invalid")]
    InvalidInput,
    #[error("followed companies resource was not found")]
    NotFound,
    #[error("qcc session is in use")]
    QccSessionInUse,
    #[error("qcc login was not prepared")]
    LoginNotPrepared,
    #[error("qcc login is required")]
    LoginRequired,
    #[error("qcc human verification is required")]
    HumanVerificationRequired,
    #[error("qcc rate limit was detected")]
    RateLimited,
    #[error("qcc browser is unavailable")]
    BrowserUnavailable,
    #[error("company candidates expired")]
    CandidateExpired,
    #[error("company candidate selection is invalid")]
    InvalidCandidateSelection,
    #[error("followed companies storage failed")]
    Storage,
    #[error("followed companies runtime is unavailable")]
    RuntimeUnavailable,
    #[error("followed companies service is unavailable")]
    Unavailable,
    #[error("followed companies update is not running")]
    UpdateNotRunning,
    #[error("followed companies update is not waiting for user action")]
    UpdateNotWaiting,
}

pub struct SystemFollowedCompaniesRuntime;

impl FollowedCompaniesRuntime for SystemFollowedCompaniesRuntime {
    fn now_ms(&self) -> Result<i64, FollowedCompaniesRuntimeError> {
        let duration = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| FollowedCompaniesRuntimeError)?;
        i64::try_from(duration.as_millis()).map_err(|_| FollowedCompaniesRuntimeError)
    }

    fn next_id(&self, prefix: &str) -> Result<String, FollowedCompaniesRuntimeError> {
        let mut bytes = [0_u8; 16];
        getrandom::fill(&mut bytes).map_err(|_| FollowedCompaniesRuntimeError)?;
        Ok(format!("{prefix}-{}", hex::encode(bytes)))
    }
}

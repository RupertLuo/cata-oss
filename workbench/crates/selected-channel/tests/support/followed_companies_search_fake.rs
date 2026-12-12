use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use catalyst_selected_channel::followed_companies::{
    BrowserCommand, BrowserCommandError, BrowserCommandPort, BrowserCommandResult, BrowserFuture,
    FollowedCompaniesRuntime, FollowedCompaniesRuntimeError, QccCompanyIdentity,
    QccCompanySearchPort, QccLoginState, QccSearchCandidate, QccServiceFuture, WorkflowError,
};

pub(crate) struct FixedRuntime {
    now_ms: Mutex<i64>,
    next_id: Mutex<u64>,
}

impl FixedRuntime {
    pub(crate) fn new(now_ms: i64) -> Self {
        Self {
            now_ms: Mutex::new(now_ms),
            next_id: Mutex::new(0),
        }
    }

    pub(crate) fn advance(&self, delta_ms: i64) {
        *self.now_ms.lock().unwrap() += delta_ms;
    }
}

impl FollowedCompaniesRuntime for FixedRuntime {
    fn now_ms(&self) -> Result<i64, FollowedCompaniesRuntimeError> {
        Ok(*self.now_ms.lock().unwrap())
    }

    fn next_id(&self, prefix: &str) -> Result<String, FollowedCompaniesRuntimeError> {
        let mut next_id = self.next_id.lock().unwrap();
        *next_id += 1;
        Ok(format!("{prefix}-{}", *next_id))
    }
}

#[derive(Clone)]
pub(crate) struct FakeQcc {
    searches: Arc<HashMap<String, Vec<(QccSearchCandidate, QccCompanyIdentity)>>>,
    search_calls: Arc<Mutex<Vec<String>>>,
    open_calls: Arc<Mutex<usize>>,
    search_error: Arc<Mutex<Option<WorkflowError>>>,
    prepare_error: Arc<Mutex<Option<WorkflowError>>>,
    login_error: Arc<Mutex<Option<WorkflowError>>>,
    login_calls: Arc<AtomicUsize>,
    login_state: Arc<Mutex<QccLoginState>>,
}

impl FakeQcc {
    pub(crate) fn with_search(
        query: &str,
        candidates: Vec<(QccSearchCandidate, QccCompanyIdentity)>,
    ) -> Self {
        Self::with_searches([(query, candidates)])
    }

    pub(crate) fn with_searches<'a>(
        searches: impl IntoIterator<Item = (&'a str, Vec<(QccSearchCandidate, QccCompanyIdentity)>)>,
    ) -> Self {
        Self {
            searches: Arc::new(
                searches
                    .into_iter()
                    .map(|(query, candidates)| (query.to_owned(), candidates))
                    .collect(),
            ),
            search_calls: Arc::new(Mutex::new(Vec::new())),
            open_calls: Arc::new(Mutex::new(0)),
            search_error: Arc::new(Mutex::new(None)),
            prepare_error: Arc::new(Mutex::new(None)),
            login_error: Arc::new(Mutex::new(None)),
            login_calls: Arc::new(AtomicUsize::new(0)),
            login_state: Arc::new(Mutex::new(QccLoginState::LoggedIn)),
        }
    }

    pub(crate) fn search_calls(&self) -> Vec<String> {
        self.search_calls.lock().unwrap().clone()
    }

    pub(crate) fn open_calls(&self) -> usize {
        *self.open_calls.lock().unwrap()
    }

    pub(crate) fn fail_search_once(&self, error: WorkflowError) {
        *self.search_error.lock().unwrap() = Some(error);
    }

    pub(crate) fn fail_prepare_once(&self, error: WorkflowError) {
        *self.prepare_error.lock().unwrap() = Some(error);
    }

    pub(crate) fn fail_login_once(&self, error: WorkflowError) {
        *self.login_error.lock().unwrap() = Some(error);
    }

    pub(crate) fn login_calls(&self) -> usize {
        self.login_calls.load(Ordering::Acquire)
    }

    pub(crate) fn set_login_state(&self, state: QccLoginState) {
        *self.login_state.lock().unwrap() = state;
    }
}

impl QccCompanySearchPort for FakeQcc {
    fn check_login(self: Arc<Self>) -> QccServiceFuture<QccLoginState> {
        self.login_calls.fetch_add(1, Ordering::AcqRel);
        if let Some(error) = self.login_error.lock().unwrap().take() {
            return Box::pin(async move { Err(error) });
        }
        let state = *self.login_state.lock().unwrap();
        Box::pin(async move { Ok(state) })
    }

    fn prepare_login(self: Arc<Self>) -> QccServiceFuture<QccLoginState> {
        if let Some(error) = self.prepare_error.lock().unwrap().take() {
            return Box::pin(async move { Err(error) });
        }
        self.check_login()
    }

    fn search(self: Arc<Self>, query: String) -> QccServiceFuture<Vec<QccSearchCandidate>> {
        self.search_calls.lock().unwrap().push(query.clone());
        if let Some(error) = self.search_error.lock().unwrap().take() {
            return Box::pin(async move { Err(error) });
        }
        let result = self
            .searches
            .get(&query)
            .map(|items| items.iter().map(|item| item.0.clone()).collect())
            .unwrap_or_default();
        Box::pin(async move { Ok(result) })
    }

    fn open_company(
        self: Arc<Self>,
        candidate: QccSearchCandidate,
    ) -> QccServiceFuture<QccCompanyIdentity> {
        *self.open_calls.lock().unwrap() += 1;
        let identity = self
            .searches
            .values()
            .flatten()
            .find(|item| item.0 == candidate)
            .map(|item| item.1.clone());
        Box::pin(async move { identity.ok_or(WorkflowError::CompanyIdentityMismatch) })
    }
}

pub(crate) fn candidate(
    key_no: &str,
    name: &str,
    credit_code: &str,
) -> (QccSearchCandidate, QccCompanyIdentity) {
    (
        QccSearchCandidate {
            name: name.to_owned(),
            unified_social_credit_code: (!credit_code.is_empty()).then(|| credit_code.to_owned()),
            status: "存续".to_owned(),
            legal_representative: "张三".to_owned(),
            registered_capital: "100万元人民币".to_owned(),
            established_on: "2020-01-01".to_owned(),
            region: "广东省深圳市".to_owned(),
            qcc_url: format!("https://www.qcc.com/firm/{key_no}.html"),
        },
        QccCompanyIdentity {
            origin: "https://www.qcc.com".to_owned(),
            company_name: name.to_owned(),
            unified_social_credit_code: credit_code.to_owned(),
            qcc_key_no: key_no.to_owned(),
            module_titles: vec!["股东信息".to_owned()],
        },
    )
}

pub(crate) struct NoopBrowser;

impl BrowserCommandPort for NoopBrowser {
    fn execute(&self, _command: BrowserCommand) -> BrowserFuture<BrowserCommandResult> {
        Box::pin(async { Err(BrowserCommandError::Transport) })
    }
}

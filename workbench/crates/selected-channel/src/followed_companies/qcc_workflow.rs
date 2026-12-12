use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use super::qcc_contract::{
    MAX_BROWSER_PAGE_CHARS, MAX_ORIGIN_CHARS, MAX_PATH_CHARS, MAX_URL_CHARS, QccCompanyIdentity,
    QccDirectModules, QccLoginState, QccSearchCandidate, QccTableExtraction, QccTablePage,
    WorkflowError, company_location, company_path, is_adjacent_page, parse_page_marker,
    table_module_name, table_module_title, validate_browser_text, validate_company_identity,
    validate_direct_modules, validate_input_text, validate_qcc_origin, validate_qcc_url,
    validate_search_candidate, validate_table_page,
};
use super::{
    BrowserCommand, BrowserCommandError, BrowserCommandGuard, BrowserCommandPort,
    BrowserCommandResult, CompanyModule, QCC_BROWSER_SESSION, QCC_BROWSER_SURFACE,
    QCC_BROWSER_WINDOW_MODE,
};

const QCC_HOME_URL: &str = "https://www.qcc.com/";
const QCC_SEARCH_URL: &str = "https://www.qcc.com/web/search";

const LOGIN_STATUS: &str = include_str!("scripts/login_status.js");
const SEARCH_RESULTS: &str = include_str!("scripts/search_results.js");
const COMPANY_IDENTITY: &str = include_str!("scripts/company_identity.js");
const PREPARE_MODULE_CONTENT: &str = include_str!("scripts/prepare_module_content.js");
const DIRECT_MODULES: &str = include_str!("scripts/direct_modules.js");
const TABLE_MODULE_PAGE: &str = include_str!("scripts/table_module_page.js");
const ADVANCE_TABLE_PAGE: &str = include_str!("scripts/advance_table_page.js");

pub struct QccWorkflow {
    port: Arc<dyn BrowserCommandPort>,
    command_sequence: AtomicU64,
}

impl QccWorkflow {
    pub fn new(port: Arc<dyn BrowserCommandPort>) -> Self {
        Self {
            port,
            command_sequence: AtomicU64::new(1),
        }
    }

    pub async fn check_login(&self) -> Result<QccLoginState, WorkflowError> {
        self.check_login_at_home(None).await
    }

    pub async fn check_login_guarded(
        &self,
        guard: &BrowserCommandGuard,
    ) -> Result<QccLoginState, WorkflowError> {
        self.check_login_at_home(Some(guard)).await
    }

    async fn check_login_at_home(
        &self,
        guard: Option<&BrowserCommandGuard>,
    ) -> Result<QccLoginState, WorkflowError> {
        self.navigate(QCC_HOME_URL, "/", guard).await?;
        self.check_login_inner(guard).await
    }

    async fn check_login_inner(
        &self,
        guard: Option<&BrowserCommandGuard>,
    ) -> Result<QccLoginState, WorkflowError> {
        let evidence: ScriptEvidence<LoginEvidence> =
            self.execute_script(Script::LoginStatus, &(), guard).await?;
        validate_script_location(&evidence)?;
        validate_qcc_origin(&evidence.origin)?;
        validate_browser_text(&evidence.value.origin, MAX_ORIGIN_CHARS, true)?;
        validate_qcc_origin(&evidence.value.origin)?;
        if evidence.origin != evidence.value.origin {
            return Err(WorkflowError::InvalidOrigin);
        }
        Ok(evidence.value.state)
    }

    pub async fn prepare_login(&self) -> Result<QccLoginState, WorkflowError> {
        self.check_login_at_home(None).await
    }

    pub async fn search(&self, query: &str) -> Result<Vec<QccSearchCandidate>, WorkflowError> {
        let query = query.trim();
        if query.is_empty() || query.chars().count() > 200 || query.contains('\0') {
            return Err(WorkflowError::InvalidInput);
        }
        let mut url =
            reqwest::Url::parse(QCC_SEARCH_URL).map_err(|_| WorkflowError::InvalidInput)?;
        url.query_pairs_mut().append_pair("key", query);
        self.navigate(url.as_str(), "/web/search", None).await?;
        self.require_logged_in(None).await?;
        let evidence: ScriptEvidence<SearchExtraction> = self
            .execute_script(Script::SearchResults, &(), None)
            .await?;
        validate_script_page(&evidence, "/web/search")?;
        self.require_logged_in(None).await?;
        if evidence.value.candidates.len() > 10
            || matches!(evidence.value.state, SearchState::Empty)
                != evidence.value.candidates.is_empty()
        {
            return Err(WorkflowError::InvalidBrowserResponse);
        }
        for candidate in &evidence.value.candidates {
            validate_search_candidate(candidate)
                .map_err(|_| WorkflowError::InvalidBrowserResponse)?;
        }
        Ok(evidence.value.candidates)
    }

    pub async fn open_company(
        &self,
        candidate: &QccSearchCandidate,
    ) -> Result<QccCompanyIdentity, WorkflowError> {
        self.open_company_inner(candidate, None).await
    }

    pub async fn open_company_guarded(
        &self,
        candidate: &QccSearchCandidate,
        guard: &BrowserCommandGuard,
    ) -> Result<QccCompanyIdentity, WorkflowError> {
        self.open_company_inner(candidate, Some(guard)).await
    }

    async fn open_company_inner(
        &self,
        candidate: &QccSearchCandidate,
        guard: Option<&BrowserCommandGuard>,
    ) -> Result<QccCompanyIdentity, WorkflowError> {
        validate_search_candidate(candidate)?;
        let location = company_location(&candidate.qcc_url)?;
        self.navigate(&location.canonical_url, &location.path, guard)
            .await?;
        self.require_logged_in(guard).await?;
        let identity = self.read_identity_once(guard).await?;
        self.require_logged_in(guard).await?;
        validate_company_identity(&identity, &location.key_no, None)?;
        Ok(identity)
    }

    pub async fn read_direct_modules(
        &self,
        company: &QccCompanyIdentity,
    ) -> Result<QccDirectModules, WorkflowError> {
        self.read_direct_modules_inner(company, None).await
    }

    pub async fn read_direct_modules_guarded(
        &self,
        company: &QccCompanyIdentity,
        guard: &BrowserCommandGuard,
    ) -> Result<QccDirectModules, WorkflowError> {
        self.read_direct_modules_inner(company, Some(guard)).await
    }

    async fn read_direct_modules_inner(
        &self,
        company: &QccCompanyIdentity,
        guard: Option<&BrowserCommandGuard>,
    ) -> Result<QccDirectModules, WorkflowError> {
        self.ensure_company(company, guard).await?;
        let expected_path = company_path(&company.qcc_key_no)?;
        if let Err(error) = self.prepare_module_content(company, "direct", guard).await {
            return Err(self.classify_script_error(error, guard).await);
        }
        let evidence: ScriptEvidence<QccDirectModules> =
            match self.execute_script(Script::DirectModules, &(), guard).await {
                Ok(evidence) => evidence,
                Err(error) => return Err(self.classify_script_error(error, guard).await),
            };
        validate_script_page(&evidence, &expected_path)?;
        self.require_logged_in(guard).await?;
        validate_direct_modules(&evidence.value)?;
        Ok(evidence.value)
    }

    pub async fn read_table_page(
        &self,
        company: &QccCompanyIdentity,
        module: CompanyModule,
    ) -> Result<QccTablePage, WorkflowError> {
        self.read_table_page_inner(company, module, None).await
    }

    pub async fn read_table_page_guarded(
        &self,
        company: &QccCompanyIdentity,
        module: CompanyModule,
        guard: &BrowserCommandGuard,
    ) -> Result<QccTablePage, WorkflowError> {
        self.read_table_page_inner(company, module, Some(guard))
            .await
    }

    async fn read_table_page_inner(
        &self,
        company: &QccCompanyIdentity,
        module: CompanyModule,
        guard: Option<&BrowserCommandGuard>,
    ) -> Result<QccTablePage, WorkflowError> {
        self.ensure_company(company, guard).await?;
        match self.read_table_once(company, module, guard).await {
            Err(
                error @ (WorkflowError::Cancelled
                | WorkflowError::BrowserCommandFailed
                | WorkflowError::BrowserProtocolFailed),
            ) => Err(error),
            result => {
                self.require_logged_in(guard).await?;
                result
            }
        }
    }

    pub async fn advance_table_page(
        &self,
        company: &QccCompanyIdentity,
        module: CompanyModule,
        current_page_marker: &str,
    ) -> Result<QccTablePage, WorkflowError> {
        self.advance_table_page_inner(company, module, current_page_marker, None)
            .await
    }

    pub async fn advance_table_page_guarded(
        &self,
        company: &QccCompanyIdentity,
        module: CompanyModule,
        current_page_marker: &str,
        guard: &BrowserCommandGuard,
    ) -> Result<QccTablePage, WorkflowError> {
        self.advance_table_page_inner(company, module, current_page_marker, Some(guard))
            .await
    }

    async fn advance_table_page_inner(
        &self,
        company: &QccCompanyIdentity,
        module: CompanyModule,
        current_page_marker: &str,
        guard: Option<&BrowserCommandGuard>,
    ) -> Result<QccTablePage, WorkflowError> {
        if parse_page_marker(current_page_marker).is_err() {
            return Err(WorkflowError::InvalidInput);
        }
        let before = self.read_table_page_inner(company, module, guard).await?;
        if before.page_marker != current_page_marker {
            return Err(WorkflowError::PageIdentityMismatch);
        }
        if !before.has_next || before.next_disabled {
            return Err(WorkflowError::NoNextPage);
        }

        let input = TableInput {
            module: table_module_name(module)?,
        };
        let attempted: Result<ScriptEvidence<AdvanceEvidence>, WorkflowError> = self
            .execute_script(Script::AdvanceTablePage, &input, guard)
            .await;
        let evidence = match attempted {
            Ok(evidence) => evidence,
            Err(WorkflowError::BrowserExecutionFailed) => {
                return self
                    .observe_after_advance_failure(company, module, current_page_marker, guard)
                    .await;
            }
            Err(error) => return Err(error),
        };
        let expected_path = company_path(&company.qcc_key_no)?;
        validate_script_page(&evidence, &expected_path)?;
        if evidence.value.module != input.module
            || evidence.value.page_marker_before != current_page_marker
            || !evidence.value.clicked
            || evidence.value.next_disabled
            || parse_page_marker(&evidence.value.page_marker_before).is_err()
        {
            return Err(WorkflowError::BrowserStateUnknown);
        }
        let after = self.read_table_page_inner(company, module, guard).await?;
        if after.page_marker == current_page_marker {
            Err(WorkflowError::PageAdvanceFailed)
        } else if is_adjacent_page(current_page_marker, &after.page_marker) {
            Ok(after)
        } else {
            Err(WorkflowError::PageIdentityMismatch)
        }
    }

    async fn observe_after_advance_failure(
        &self,
        company: &QccCompanyIdentity,
        module: CompanyModule,
        previous_marker: &str,
        guard: Option<&BrowserCommandGuard>,
    ) -> Result<QccTablePage, WorkflowError> {
        let identity = self
            .read_identity_once(guard)
            .await
            .map_err(observation_error)?;
        match self.check_login_inner(guard).await {
            Ok(QccLoginState::LoggedIn) => {}
            Ok(QccLoginState::LoggedOut) => return Err(WorkflowError::LoginRequired),
            Ok(QccLoginState::Captcha) => return Err(WorkflowError::HumanVerificationRequired),
            Ok(QccLoginState::RateLimited) => return Err(WorkflowError::RateLimited),
            Ok(QccLoginState::Unknown) => return Err(WorkflowError::BrowserStateUnknown),
            Err(error) => return Err(observation_error(error)),
        }
        validate_company_identity(
            &identity,
            &company.qcc_key_no,
            Some(&company.unified_social_credit_code),
        )
        .map_err(|_| WorkflowError::BrowserStateUnknown)?;
        let page = self
            .read_table_once(company, module, guard)
            .await
            .map_err(observation_error)?;
        match self.check_login_inner(guard).await {
            Ok(QccLoginState::LoggedIn) => {}
            Ok(QccLoginState::LoggedOut) => return Err(WorkflowError::LoginRequired),
            Ok(QccLoginState::Captcha) => return Err(WorkflowError::HumanVerificationRequired),
            Ok(QccLoginState::RateLimited) => return Err(WorkflowError::RateLimited),
            Ok(QccLoginState::Unknown) => return Err(WorkflowError::BrowserStateUnknown),
            Err(error) => return Err(observation_error(error)),
        }
        if page.page_marker == previous_marker {
            Err(WorkflowError::PageAdvanceFailed)
        } else if is_adjacent_page(previous_marker, &page.page_marker) {
            Ok(page)
        } else {
            Err(WorkflowError::PageIdentityMismatch)
        }
    }

    async fn ensure_company(
        &self,
        company: &QccCompanyIdentity,
        guard: Option<&BrowserCommandGuard>,
    ) -> Result<(), WorkflowError> {
        validate_company_identity(
            company,
            &company.qcc_key_no,
            Some(&company.unified_social_credit_code),
        )?;
        let identity = self.read_identity_once(guard).await?;
        self.require_logged_in(guard).await?;
        validate_company_identity(
            &identity,
            &company.qcc_key_no,
            Some(&company.unified_social_credit_code),
        )
    }

    async fn read_identity_once(
        &self,
        guard: Option<&BrowserCommandGuard>,
    ) -> Result<QccCompanyIdentity, WorkflowError> {
        let evidence: ScriptEvidence<QccCompanyIdentity> = self
            .execute_script(Script::CompanyIdentity, &(), guard)
            .await?;
        validate_script_location(&evidence)?;
        validate_qcc_origin(&evidence.origin)?;
        validate_qcc_origin(&evidence.value.origin)?;
        if evidence.origin != evidence.value.origin
            || !evidence.path.starts_with("/firm/")
            || !evidence.path.ends_with(".html")
        {
            return Err(WorkflowError::InvalidOrigin);
        }
        validate_company_identity(&evidence.value, &evidence.value.qcc_key_no, None)?;
        Ok(evidence.value)
    }

    async fn read_table_once(
        &self,
        company: &QccCompanyIdentity,
        module: CompanyModule,
        guard: Option<&BrowserCommandGuard>,
    ) -> Result<QccTablePage, WorkflowError> {
        let input = TableInput {
            module: table_module_name(module)?,
        };
        self.prepare_module_content(company, input.module, guard)
            .await?;
        let evidence: ScriptEvidence<QccTableExtraction> = self
            .execute_script(Script::TableModulePage, &input, guard)
            .await?;
        validate_script_page(&evidence, &company_path(&company.qcc_key_no)?)?;
        match evidence.value {
            QccTableExtraction::Ready {
                module: observed_module,
                module_title,
                headers,
                rows,
                public_total,
                page_marker,
                has_next,
                next_disabled,
            } => {
                let page = QccTablePage {
                    module: observed_module,
                    module_title,
                    headers,
                    rows,
                    public_total,
                    page_marker,
                    has_next,
                    next_disabled,
                };
                validate_table_page(&page, module)?;
                Ok(page)
            }
            QccTableExtraction::Unavailable {
                module: observed_module,
                module_title,
            } if observed_module == input.module && module_title == table_module_title(module)? => {
                Err(WorkflowError::ModuleUnavailable)
            }
            QccTableExtraction::Unavailable { .. } => Err(WorkflowError::PageIdentityMismatch),
        }
    }

    async fn prepare_module_content(
        &self,
        company: &QccCompanyIdentity,
        module: &'static str,
        guard: Option<&BrowserCommandGuard>,
    ) -> Result<(), WorkflowError> {
        let evidence: ScriptEvidence<PreparedModuleEvidence> = self
            .execute_script(
                Script::PrepareModuleContent,
                &PrepareModuleInput { module },
                guard,
            )
            .await?;
        validate_script_page(&evidence, &company_path(&company.qcc_key_no)?)?;
        if evidence.value.module != module || evidence.value.clicked > 100 {
            return Err(WorkflowError::InvalidBrowserResponse);
        }
        self.require_logged_in(guard).await
    }

    async fn classify_script_error(
        &self,
        error: WorkflowError,
        guard: Option<&BrowserCommandGuard>,
    ) -> WorkflowError {
        if matches!(
            error,
            WorkflowError::Cancelled
                | WorkflowError::BrowserCommandFailed
                | WorkflowError::BrowserProtocolFailed
        ) {
            return error;
        }
        self.require_logged_in(guard).await.err().unwrap_or(error)
    }

    async fn require_logged_in(
        &self,
        guard: Option<&BrowserCommandGuard>,
    ) -> Result<(), WorkflowError> {
        match self.check_login_inner(guard).await? {
            QccLoginState::LoggedIn => Ok(()),
            QccLoginState::LoggedOut => Err(WorkflowError::LoginRequired),
            QccLoginState::Captcha => Err(WorkflowError::HumanVerificationRequired),
            QccLoginState::RateLimited => Err(WorkflowError::RateLimited),
            QccLoginState::Unknown => Err(WorkflowError::BrowserStateUnknown),
        }
    }

    async fn navigate(
        &self,
        url: &str,
        expected_path: &str,
        guard: Option<&BrowserCommandGuard>,
    ) -> Result<(), WorkflowError> {
        validate_input_text(url, MAX_URL_CHARS, true)?;
        validate_input_text(expected_path, MAX_PATH_CHARS, true)?;
        validate_qcc_url(url, true)?;
        let result = self
            .execute_command(BrowserCommand::navigate(self.next_id()?, url), guard)
            .await?;
        let evidence: NavigationEvidence = serde_json::from_value(result.data)
            .map_err(|_| WorkflowError::InvalidBrowserResponse)?;
        validate_browser_text(&evidence.title, 200, false)?;
        validate_browser_text(&evidence.url, MAX_URL_CHARS, true)?;
        if evidence.timed_out {
            return Err(WorkflowError::BrowserStateUnknown);
        }
        let final_url = validate_qcc_url(&evidence.url, true)
            .map_err(|_| WorkflowError::InvalidBrowserResponse)?;
        if final_url.path() != expected_path {
            return Err(WorkflowError::UnexpectedPage);
        }
        Ok(())
    }

    async fn execute_script<T: DeserializeOwned>(
        &self,
        script: Script,
        input: &impl Serialize,
        guard: Option<&BrowserCommandGuard>,
    ) -> Result<ScriptEvidence<T>, WorkflowError> {
        let code = invoke(script.source(), input)?;
        let result = self
            .execute_command(BrowserCommand::exec(self.next_id()?, code), guard)
            .await?;
        serde_json::from_value(result.data).map_err(|_| WorkflowError::InvalidBrowserResponse)
    }

    async fn execute_command(
        &self,
        command: BrowserCommand,
        guard: Option<&BrowserCommandGuard>,
    ) -> Result<BrowserCommandResult, WorkflowError> {
        if guard.is_some_and(BrowserCommandGuard::cancelled) {
            return Err(WorkflowError::Cancelled);
        }
        let expected_id = command.id.clone();
        let mut command_future = self.port.execute(command);
        let result = if let Some(guard) = guard {
            let mut started = false;
            std::future::poll_fn(|context| {
                guard.poll_command(&mut started, command_future.as_mut(), context)
            })
            .await
            .ok_or(WorkflowError::Cancelled)?
        } else {
            command_future.await
        }
        .map_err(map_browser_error)?;
        if result.id != expected_id
            || result.session != QCC_BROWSER_SESSION
            || result.surface != QCC_BROWSER_SURFACE
            || result.window_mode.as_deref() != Some(QCC_BROWSER_WINDOW_MODE)
            || result.page.as_deref().is_none_or(|page| {
                validate_browser_text(page, MAX_BROWSER_PAGE_CHARS, true).is_err()
            })
        {
            return Err(WorkflowError::BrowserProtocolFailed);
        }
        Ok(result)
    }

    fn next_id(&self) -> Result<String, WorkflowError> {
        let sequence = self.command_sequence.fetch_add(1, Ordering::Relaxed);
        if sequence == u64::MAX {
            return Err(WorkflowError::BrowserStateUnknown);
        }
        Ok(format!("qcc-{sequence}"))
    }
}

fn invoke(script: &str, input: &impl Serialize) -> Result<String, WorkflowError> {
    let input = serde_json::to_string(input).map_err(|_| WorkflowError::InvalidInput)?;
    Ok(format!(
        "void 0, Promise.resolve(({script})({input})).then(value => ({{ origin: String(location.origin || ''), path: String(location.pathname || ''), value }}))"
    ))
}

fn validate_script_location<T>(evidence: &ScriptEvidence<T>) -> Result<(), WorkflowError> {
    validate_browser_text(&evidence.origin, MAX_ORIGIN_CHARS, true)?;
    validate_browser_text(&evidence.path, MAX_PATH_CHARS, true)?;
    if !evidence.path.starts_with('/') {
        return Err(WorkflowError::InvalidBrowserResponse);
    }
    Ok(())
}

fn validate_script_page<T>(
    evidence: &ScriptEvidence<T>,
    expected_path: &str,
) -> Result<(), WorkflowError> {
    validate_script_location(evidence)?;
    validate_qcc_origin(&evidence.origin)?;
    if evidence.path != expected_path {
        return Err(WorkflowError::UnexpectedPage);
    }
    Ok(())
}

fn map_browser_error(error: BrowserCommandError) -> WorkflowError {
    match error {
        BrowserCommandError::InvalidInput => WorkflowError::InvalidInput,
        BrowserCommandError::BrowserFailure => WorkflowError::BrowserExecutionFailed,
        BrowserCommandError::InvalidResponse
        | BrowserCommandError::Transport
        | BrowserCommandError::Timeout
        | BrowserCommandError::Rejected
        | BrowserCommandError::ResponseTooLarge => WorkflowError::BrowserCommandFailed,
    }
}

fn observation_error(error: WorkflowError) -> WorkflowError {
    match error {
        WorkflowError::Cancelled
        | WorkflowError::BrowserCommandFailed
        | WorkflowError::BrowserProtocolFailed
        | WorkflowError::LoginRequired
        | WorkflowError::HumanVerificationRequired
        | WorkflowError::RateLimited => error,
        _ => WorkflowError::BrowserStateUnknown,
    }
}

#[derive(Clone, Copy)]
enum Script {
    LoginStatus,
    SearchResults,
    CompanyIdentity,
    PrepareModuleContent,
    DirectModules,
    TableModulePage,
    AdvanceTablePage,
}

impl Script {
    const fn source(self) -> &'static str {
        match self {
            Self::LoginStatus => LOGIN_STATUS,
            Self::SearchResults => SEARCH_RESULTS,
            Self::CompanyIdentity => COMPANY_IDENTITY,
            Self::PrepareModuleContent => PREPARE_MODULE_CONTENT,
            Self::DirectModules => DIRECT_MODULES,
            Self::TableModulePage => TABLE_MODULE_PAGE,
            Self::AdvanceTablePage => ADVANCE_TABLE_PAGE,
        }
    }
}

#[derive(Serialize)]
struct TableInput {
    module: &'static str,
}

#[derive(Serialize)]
struct PrepareModuleInput {
    module: &'static str,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ScriptEvidence<T> {
    origin: String,
    path: String,
    value: T,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NavigationEvidence {
    #[allow(dead_code)]
    title: String,
    url: String,
    timed_out: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LoginEvidence {
    origin: String,
    state: QccLoginState,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SearchExtraction {
    state: SearchState,
    candidates: Vec<QccSearchCandidate>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum SearchState {
    Results,
    Empty,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AdvanceEvidence {
    clicked: bool,
    module: String,
    page_marker_before: String,
    next_disabled: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PreparedModuleEvidence {
    module: String,
    clicked: usize,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::invoke;

    #[test]
    fn invoke_promotes_script_results_to_a_top_level_promise() {
        let code = invoke("(input) => input", &json!({ "module": "branches" })).unwrap();

        assert!(code.starts_with("void 0, Promise.resolve("));
        assert!(code.contains(".then(value =>"));
    }
}

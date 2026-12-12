use serde::{Deserialize, Serialize};
use thiserror::Error;

use super::{CompanyModule, StructuredField};

pub(crate) const MAX_BROWSER_PAGE_CHARS: usize = 256;
pub(crate) const MAX_ORIGIN_CHARS: usize = 200;
pub(crate) const MAX_PATH_CHARS: usize = 500;
pub(crate) const MAX_URL_CHARS: usize = 500;
const ALLOWED_QCC_HOSTS: &[&str] = &["qcc.com", "www.qcc.com"];

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum QccLoginState {
    LoggedIn,
    LoggedOut,
    Captcha,
    RateLimited,
    Unknown,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QccSearchCandidate {
    pub name: String,
    #[serde(default)]
    pub unified_social_credit_code: Option<String>,
    pub status: String,
    pub legal_representative: String,
    pub registered_capital: String,
    pub established_on: String,
    pub region: String,
    pub qcc_url: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QccCompanyIdentity {
    #[serde(default)]
    pub origin: String,
    pub company_name: String,
    pub unified_social_credit_code: String,
    pub qcc_key_no: String,
    pub module_titles: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QccDirectModules {
    pub overview: QccDirectModule,
    pub registration: QccDirectModule,
    pub risk_overview: QccDirectModule,
    pub actual_controller: QccDirectModule,
    pub peer_analysis: QccDirectModule,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QccDirectModule {
    #[serde(deserialize_with = "deserialize_required_optional_string")]
    pub module_title: Option<String>,
    pub state: QccDirectModuleState,
    pub fields: Vec<StructuredField>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum QccDirectModuleState {
    Ready,
    Empty,
    Unavailable,
    Failed,
}

fn deserialize_required_optional_string<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer)
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QccTablePage {
    pub module: String,
    pub module_title: String,
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub public_total: usize,
    pub page_marker: String,
    pub has_next: bool,
    pub next_disabled: bool,
}

#[derive(Deserialize)]
#[serde(tag = "state", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum QccTableExtraction {
    Ready {
        module: String,
        #[serde(rename = "moduleTitle")]
        module_title: String,
        headers: Vec<String>,
        rows: Vec<Vec<String>>,
        #[serde(rename = "publicTotal")]
        public_total: usize,
        #[serde(rename = "pageMarker")]
        page_marker: String,
        #[serde(rename = "hasNext")]
        has_next: bool,
        #[serde(rename = "nextDisabled")]
        next_disabled: bool,
    },
    Unavailable {
        module: String,
        #[serde(rename = "moduleTitle")]
        module_title: String,
    },
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum WorkflowError {
    #[error("qcc workflow was cancelled")]
    Cancelled,
    #[error("qcc workflow input is invalid")]
    InvalidInput,
    #[error("qcc browser response is invalid")]
    InvalidBrowserResponse,
    #[error("qcc browser command failed")]
    BrowserCommandFailed,
    #[error("qcc browser protocol failed")]
    BrowserProtocolFailed,
    #[error("qcc browser execution failed")]
    BrowserExecutionFailed,
    #[error("qcc module is unavailable")]
    ModuleUnavailable,
    #[error("qcc origin is invalid")]
    InvalidOrigin,
    #[error("qcc login is required")]
    LoginRequired,
    #[error("qcc human verification is required")]
    HumanVerificationRequired,
    #[error("qcc rate limit was detected")]
    RateLimited,
    #[error("qcc page is unexpected")]
    UnexpectedPage,
    #[error("qcc company identity does not match")]
    CompanyIdentityMismatch,
    #[error("qcc page identity does not match")]
    PageIdentityMismatch,
    #[error("qcc table has no next page")]
    NoNextPage,
    #[error("qcc table page advance failed")]
    PageAdvanceFailed,
    #[error("qcc browser state is unknown")]
    BrowserStateUnknown,
}

pub(crate) struct CompanyLocation {
    pub(crate) key_no: String,
    pub(crate) canonical_url: String,
    pub(crate) path: String,
}

pub(crate) fn validate_qcc_origin(origin: &str) -> Result<(), WorkflowError> {
    if !text_is_valid(origin, MAX_ORIGIN_CHARS, true) {
        return Err(WorkflowError::InvalidOrigin);
    }
    let url = reqwest::Url::parse(origin).map_err(|_| WorkflowError::InvalidOrigin)?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.port_or_known_default() != Some(443)
        || !ALLOWED_QCC_HOSTS.contains(&url.host_str().unwrap_or_default())
        || !matches!(url.path(), "" | "/")
    {
        return Err(WorkflowError::InvalidOrigin);
    }
    Ok(())
}

pub(crate) fn validate_qcc_url(
    value: &str,
    allow_query: bool,
) -> Result<reqwest::Url, WorkflowError> {
    validate_input_text(value, MAX_URL_CHARS, true)?;
    let url = reqwest::Url::parse(value).map_err(|_| WorkflowError::InvalidInput)?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || (!allow_query && url.query().is_some())
        || url.port_or_known_default() != Some(443)
        || !ALLOWED_QCC_HOSTS.contains(&url.host_str().unwrap_or_default())
    {
        return Err(WorkflowError::InvalidInput);
    }
    Ok(url)
}

pub(crate) fn company_location(value: &str) -> Result<CompanyLocation, WorkflowError> {
    let url = validate_qcc_url(value, false)?;
    let key_no = url
        .path()
        .strip_prefix("/firm/")
        .and_then(|value| value.strip_suffix(".html"))
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 128
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        })
        .ok_or(WorkflowError::InvalidInput)?;
    let path = format!("/firm/{key_no}.html");
    Ok(CompanyLocation {
        key_no: key_no.to_owned(),
        canonical_url: format!("https://www.qcc.com{path}"),
        path,
    })
}

pub(crate) fn validate_search_candidate(
    candidate: &QccSearchCandidate,
) -> Result<(), WorkflowError> {
    validate_input_text(&candidate.name, 200, true)?;
    if candidate
        .unified_social_credit_code
        .as_deref()
        .is_some_and(|value| !valid_credit_code(value))
    {
        return Err(WorkflowError::InvalidInput);
    }
    validate_input_text(&candidate.status, 80, false)?;
    validate_input_text(&candidate.legal_representative, 200, false)?;
    validate_input_text(&candidate.registered_capital, 200, false)?;
    validate_input_text(&candidate.established_on, 80, false)?;
    validate_input_text(&candidate.region, 120, false)?;
    validate_input_text(&candidate.qcc_url, MAX_URL_CHARS, true)?;
    company_location(&candidate.qcc_url)?;
    Ok(())
}

pub(crate) fn company_path(key_no: &str) -> Result<String, WorkflowError> {
    company_location(&format!("https://www.qcc.com/firm/{key_no}.html")).map(|value| value.path)
}

pub(crate) fn validate_company_identity(
    identity: &QccCompanyIdentity,
    expected_key_no: &str,
    expected_credit_code: Option<&str>,
) -> Result<(), WorkflowError> {
    if !text_is_valid(&identity.origin, MAX_ORIGIN_CHARS, true)
        || !text_is_valid(&identity.company_name, 200, true)
        || !valid_credit_code(&identity.unified_social_credit_code)
        || !valid_key_no(&identity.qcc_key_no)
        || !valid_key_no(expected_key_no)
        || identity.qcc_key_no != expected_key_no
        || identity.module_titles.len() > 40
        || identity
            .module_titles
            .iter()
            .any(|title| !text_is_valid(title, 80, true))
        || expected_credit_code.is_some_and(|code| code != identity.unified_social_credit_code)
    {
        return Err(WorkflowError::CompanyIdentityMismatch);
    }
    validate_qcc_origin(&identity.origin)
}

pub(crate) fn validate_direct_modules(modules: &QccDirectModules) -> Result<(), WorkflowError> {
    for (module, allowed_titles, required) in [
        (&modules.overview, &["企业概况", "基本信息"][..], true),
        (&modules.registration, &["工商信息"][..], true),
        (&modules.risk_overview, &["风险概览", "风险扫描"][..], false),
        (&modules.actual_controller, &["实际控制人"][..], false),
        (&modules.peer_analysis, &["同业分析"][..], false),
    ] {
        let observed_title_is_valid = module
            .module_title
            .as_deref()
            .is_some_and(|title| allowed_titles.contains(&title) && text_is_valid(title, 80, true));
        if (module.state != QccDirectModuleState::Failed && !observed_title_is_valid)
            || (module.state == QccDirectModuleState::Failed
                && module.module_title.is_some()
                && !observed_title_is_valid)
            || (required && module.state != QccDirectModuleState::Ready)
            || match module.state {
                QccDirectModuleState::Ready => module.fields.is_empty(),
                QccDirectModuleState::Empty
                | QccDirectModuleState::Unavailable
                | QccDirectModuleState::Failed => !module.fields.is_empty(),
            }
            || module.fields.len() > 100
            || module.fields.iter().any(|field| {
                let value_limit = if field.key == "introduction" {
                    20_000
                } else {
                    2_000
                };
                !text_is_valid(&field.key, 80, true)
                    || !text_is_valid(&field.label, 80, true)
                    || !text_is_valid(&field.value, value_limit, true)
            })
        {
            return Err(WorkflowError::InvalidBrowserResponse);
        }
    }
    Ok(())
}

pub(crate) fn validate_table_page(
    page: &QccTablePage,
    module: CompanyModule,
) -> Result<(), WorkflowError> {
    let expected_module = table_module_name(module)?;
    let expected_title = table_module_title(module)?;
    let marker =
        parse_page_marker(&page.page_marker).map_err(|_| WorkflowError::PageIdentityMismatch)?;
    if page.module != expected_module
        || page.module_title != expected_title
        || !text_is_valid(&page.module, 40, true)
        || !text_is_valid(&page.module_title, 80, true)
        || (page.headers.is_empty() && page.public_total != 0)
        || page.headers.len() > 50
        || page.rows.len() > 200
        || page.rows.len() > page.public_total
        || (page.public_total == 0) != page.rows.is_empty()
        || (marker.0 < marker.1 && (!page.has_next || page.next_disabled))
        || (marker.0 == marker.1 && page.has_next && !page.next_disabled)
        || page
            .headers
            .iter()
            .any(|header| !text_is_valid(header, 80, true))
        || page.rows.iter().any(|row| {
            row.len() != page.headers.len()
                || row.iter().any(|cell| !text_is_valid(cell, 200, false))
        })
    {
        return Err(WorkflowError::PageIdentityMismatch);
    }
    Ok(())
}

pub(crate) fn parse_page_marker(value: &str) -> Result<(usize, usize), ()> {
    if !text_is_valid(value, 40, true) {
        return Err(());
    }
    let (current, total) = value.split_once('/').ok_or(())?;
    if current.is_empty()
        || total.is_empty()
        || !current.bytes().all(|byte| byte.is_ascii_digit())
        || !total.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(());
    }
    let current = current.parse::<usize>().map_err(|_| ())?;
    let total = total.parse::<usize>().map_err(|_| ())?;
    if current == 0 || total == 0 || current > total || value != format!("{current}/{total}") {
        return Err(());
    }
    Ok((current, total))
}

pub(crate) fn is_adjacent_page(before: &str, after: &str) -> bool {
    match (parse_page_marker(before), parse_page_marker(after)) {
        (Ok((before_current, before_total)), Ok((after_current, after_total))) => {
            before_total == after_total && before_current.checked_add(1) == Some(after_current)
        }
        _ => false,
    }
}

fn valid_credit_code(value: &str) -> bool {
    value.len() == 18
        && value
            .bytes()
            .all(|byte| b"0123456789ABCDEFGHJKLMNPQRTUWXY".contains(&byte))
}

fn valid_key_no(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn text_is_valid(value: &str, max_chars: usize, required: bool) -> bool {
    (!required || !value.trim().is_empty())
        && !value.contains('\0')
        && value.chars().count() <= max_chars
}

pub(crate) fn validate_input_text(
    value: &str,
    max_chars: usize,
    required: bool,
) -> Result<(), WorkflowError> {
    if text_is_valid(value, max_chars, required) {
        Ok(())
    } else {
        Err(WorkflowError::InvalidInput)
    }
}

pub(crate) fn validate_browser_text(
    value: &str,
    max_chars: usize,
    required: bool,
) -> Result<(), WorkflowError> {
    if text_is_valid(value, max_chars, required) {
        Ok(())
    } else {
        Err(WorkflowError::InvalidBrowserResponse)
    }
}

pub(crate) fn table_module_name(module: CompanyModule) -> Result<&'static str, WorkflowError> {
    match module {
        CompanyModule::Shareholders => Ok("shareholders"),
        CompanyModule::KeyPersonnel => Ok("key_personnel"),
        CompanyModule::OutwardInvestments => Ok("outward_investments"),
        CompanyModule::ControlledCompanies => Ok("controlled_companies"),
        CompanyModule::ChangeRecords => Ok("change_records"),
        CompanyModule::Branches => Ok("branches"),
        _ => Err(WorkflowError::InvalidInput),
    }
}

pub(crate) fn table_module_title(module: CompanyModule) -> Result<&'static str, WorkflowError> {
    match module {
        CompanyModule::Shareholders => Ok("股东信息"),
        CompanyModule::KeyPersonnel => Ok("主要人员"),
        CompanyModule::OutwardInvestments => Ok("对外投资"),
        CompanyModule::ControlledCompanies => Ok("控制企业"),
        CompanyModule::ChangeRecords => Ok("变更记录"),
        CompanyModule::Branches => Ok("分支机构"),
        _ => Err(WorkflowError::InvalidInput),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn field(key: &str, label: &str, value: String) -> StructuredField {
        StructuredField {
            key: key.to_owned(),
            label: label.to_owned(),
            value,
        }
    }

    fn ready(title: &str, fields: Vec<StructuredField>) -> QccDirectModule {
        QccDirectModule {
            module_title: Some(title.to_owned()),
            state: QccDirectModuleState::Ready,
            fields,
        }
    }

    fn modules(overview_fields: Vec<StructuredField>) -> QccDirectModules {
        QccDirectModules {
            overview: ready("企业概况", overview_fields),
            registration: ready(
                "工商信息",
                vec![field(
                    "legalRepresentative",
                    "法定代表人",
                    "张三".to_owned(),
                )],
            ),
            risk_overview: QccDirectModule {
                module_title: Some("风险概览".to_owned()),
                state: QccDirectModuleState::Empty,
                fields: Vec::new(),
            },
            actual_controller: QccDirectModule {
                module_title: Some("实际控制人".to_owned()),
                state: QccDirectModuleState::Empty,
                fields: Vec::new(),
            },
            peer_analysis: QccDirectModule {
                module_title: Some("同业分析".to_owned()),
                state: QccDirectModuleState::Empty,
                fields: Vec::new(),
            },
        }
    }

    #[test]
    fn direct_contract_allows_full_introduction_and_bounds_other_values() {
        let valid = modules(vec![
            field("status", "经营状态", "存续".to_owned()),
            field("introduction", "简介", "简".repeat(20_000)),
        ]);
        assert_eq!(validate_direct_modules(&valid), Ok(()));

        let oversized_introduction =
            modules(vec![field("introduction", "简介", "简".repeat(20_001))]);
        assert_eq!(
            validate_direct_modules(&oversized_introduction),
            Err(WorkflowError::InvalidBrowserResponse)
        );

        let oversized_regular = modules(vec![field("status", "经营状态", "存".repeat(2_001))]);
        assert_eq!(
            validate_direct_modules(&oversized_regular),
            Err(WorkflowError::InvalidBrowserResponse)
        );
    }
}

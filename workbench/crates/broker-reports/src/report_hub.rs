use std::net::IpAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use chrono::{DateTime, Utc};
use futures_util::future::BoxFuture;
use reqwest::{Client, Response, StatusCode, Url};
use serde::{Deserialize, Deserializer, Serialize};
use thiserror::Error;
use tokio::sync::Mutex;
use zeroize::Zeroizing;

use crate::{BrokerReport, BrokerReportDownload};

const MAX_JSON_BYTES: usize = 1_048_576;
const MAX_PAGE_SIZE: usize = 200;
const MAX_SEARCH_CHARS: usize = 200;
const REFRESH_WINDOW_SECONDS: i64 = 60;
const AUTH_AUTHORITY_HEADER: &str = "x-catalyst-auth-authority";
const BETTER_AUTH_AUTHORITY: &str = "better_auth";

pub struct SessionToken {
    value: Zeroizing<String>,
    better_auth: bool,
}

pub type SessionTokenFuture = BoxFuture<'static, Result<SessionToken, ReportHubError>>;

pub trait SessionTokenProvider: Send + Sync {
    fn session_token(&self) -> SessionTokenFuture;
}

impl SessionToken {
    pub fn new(value: Zeroizing<String>) -> Result<Self, ReportHubError> {
        Self::with_authority(value, false)
    }

    pub fn new_better_auth(value: Zeroizing<String>) -> Result<Self, ReportHubError> {
        Self::with_authority(value, true)
    }

    fn with_authority(value: Zeroizing<String>, better_auth: bool) -> Result<Self, ReportHubError> {
        if value.trim().is_empty() || value.trim().len() != value.len() {
            return Err(ReportHubError::AuthenticationRequired);
        }
        Ok(Self { value, better_auth })
    }

    fn expose_for_request(&self) -> &str {
        self.value.as_str()
    }
}

struct CachedReportToken {
    access_token: Zeroizing<String>,
    account_epoch: u64,
    expires_at: DateTime<Utc>,
}

#[derive(Clone)]
pub struct ReportHubClient {
    inner: Arc<ReportHubClientInner>,
}

struct ReportHubClientInner {
    client: Client,
    account_token_url: Url,
    report_hub_url: Url,
    session: Arc<dyn SessionTokenProvider>,
    account_epoch: AtomicU64,
    cached_token: Mutex<Option<CachedReportToken>>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReportHubPage {
    pub data: Vec<BrokerReport>,
    pub next_page_cursor: Option<String>,
    pub change_cursor: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReportHubChanges {
    pub data: Vec<BrokerReport>,
    pub next_change_cursor: String,
}

impl ReportHubClient {
    pub fn new(
        account_token_url: Url,
        mut report_hub_url: Url,
        session: Arc<dyn SessionTokenProvider>,
    ) -> Result<Self, ReportHubError> {
        if !allowed_url(&account_token_url) || !allowed_url(&report_hub_url) {
            return Err(ReportHubError::InvalidUrl);
        }
        if !report_hub_url.path().ends_with('/') {
            let path = format!("{}/", report_hub_url.path());
            report_hub_url.set_path(&path);
        }
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(20))
            .build()
            .map_err(ReportHubError::Client)?;
        Ok(Self {
            inner: Arc::new(ReportHubClientInner {
                client,
                account_token_url,
                report_hub_url,
                session,
                account_epoch: AtomicU64::new(0),
                cached_token: Mutex::new(None),
            }),
        })
    }

    pub fn invalidate_account_session(&self) {
        self.inner.account_epoch.fetch_add(1, Ordering::AcqRel);
        if let Ok(mut cached) = self.inner.cached_token.try_lock() {
            *cached = None;
        }
    }

    pub async fn latest(
        &self,
        page_cursor: Option<&str>,
        limit: usize,
    ) -> Result<ReportHubPage, ReportHubError> {
        self.browse(None, page_cursor, limit).await
    }

    pub async fn search(
        &self,
        query: &str,
        page_cursor: Option<&str>,
        limit: usize,
    ) -> Result<ReportHubPage, ReportHubError> {
        if query.chars().count() > MAX_SEARCH_CHARS {
            return Err(ReportHubError::InvalidSearchQuery);
        }
        self.browse(Some(query), page_cursor, limit).await
    }

    pub async fn changes(
        &self,
        change_cursor: &str,
        limit: usize,
    ) -> Result<ReportHubChanges, ReportHubError> {
        validate_limit(limit)?;
        if change_cursor.is_empty() {
            return Err(ReportHubError::InvalidChangeCursor);
        }
        let mut url = self.endpoint("v1/broker-reports/changes")?;
        url.query_pairs_mut()
            .append_pair("order", "changed")
            .append_pair("limit", &limit.to_string())
            .append_pair("changeCursor", change_cursor);
        let response = self.authorized_get(url).await?;
        ensure_json_status(response, true)
            .await
            .and_then(|bytes| parse_changes(&bytes, limit))
    }

    pub(crate) async fn content_response(
        &self,
        id: &str,
        range: Option<&str>,
    ) -> Result<Response, ReportHubError> {
        if !valid_public_value(id, "rh_") {
            return Err(ReportHubError::InvalidPage("id"));
        }
        let mut url = self.endpoint("v1/broker-reports/")?;
        url.path_segments_mut()
            .map_err(|_| ReportHubError::InvalidUrl)?
            .pop_if_empty()
            .push(id)
            .push("content");
        let mut request = self.inner.client.get(url);
        if let Some(range) = range {
            request = request.header(reqwest::header::RANGE, range);
        }
        self.authorized_request(request, None).await
    }

    async fn browse(
        &self,
        query: Option<&str>,
        page_cursor: Option<&str>,
        limit: usize,
    ) -> Result<ReportHubPage, ReportHubError> {
        validate_limit(limit)?;
        if page_cursor.is_some_and(str::is_empty) {
            return Err(ReportHubError::InvalidPageCursor);
        }
        let mut url = self.endpoint("v1/broker-reports")?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs
                .append_pair("order", "published")
                .append_pair("limit", &limit.to_string());
            if let Some(page_cursor) = page_cursor {
                pairs.append_pair("pageCursor", page_cursor);
            }
            if let Some(query) = query {
                pairs.append_pair("q", query);
            }
        }
        let response = self.authorized_get(url).await?;
        ensure_json_status(response, false)
            .await
            .and_then(|bytes| parse_page(&bytes, limit))
    }

    fn endpoint(&self, path: &str) -> Result<Url, ReportHubError> {
        self.inner
            .report_hub_url
            .join(path)
            .map_err(|_| ReportHubError::InvalidUrl)
    }

    async fn authorized_get(&self, url: Url) -> Result<Response, ReportHubError> {
        self.authorized_request(self.inner.client.get(url), Some(Duration::from_secs(20)))
            .await
    }

    async fn authorized_request(
        &self,
        request: reqwest::RequestBuilder,
        total_timeout: Option<Duration>,
    ) -> Result<Response, ReportHubError> {
        let request_account_epoch = self.inner.account_epoch.load(Ordering::Acquire);
        for attempt in 0..2 {
            let token = self.report_token(attempt > 0).await?;
            if self.inner.account_epoch.load(Ordering::Acquire) != request_account_epoch {
                return Err(ReportHubError::AccountChanged);
            }
            let request = request
                .try_clone()
                .expect("report hub GET requests are cloneable")
                .bearer_auth(token.as_str());
            let request = match total_timeout {
                Some(timeout) => request.timeout(timeout),
                None => request,
            };
            let response = request.send().await.map_err(ReportHubError::Request)?;
            if self.inner.account_epoch.load(Ordering::Acquire) != request_account_epoch {
                return Err(ReportHubError::AccountChanged);
            }
            if response.status() != StatusCode::UNAUTHORIZED {
                return Ok(response);
            }
            *self.inner.cached_token.lock().await = None;
        }
        Err(ReportHubError::AuthenticationRequired)
    }

    async fn report_token(&self, force_refresh: bool) -> Result<Zeroizing<String>, ReportHubError> {
        let mut cached = self.inner.cached_token.lock().await;
        let account_epoch = self.inner.account_epoch.load(Ordering::Acquire);
        if !force_refresh
            && let Some(token) = cached.as_ref().filter(|token| {
                token.account_epoch == account_epoch
                    && token.expires_at
                        > Utc::now() + chrono::Duration::seconds(REFRESH_WINDOW_SECONDS)
            })
        {
            return Ok(Zeroizing::new(token.access_token.as_str().to_owned()));
        }

        let session = self.inner.session.session_token().await?;
        let request = self
            .inner
            .client
            .post(self.inner.account_token_url.clone())
            .bearer_auth(session.expose_for_request())
            .json(&EmptyBody {});
        let request = if session.better_auth {
            request.header(AUTH_AUTHORITY_HEADER, BETTER_AUTH_AUTHORITY)
        } else {
            request
        };
        let response = request
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(ReportHubError::Request)?;
        match response.status() {
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                return Err(ReportHubError::AuthenticationRequired);
            }
            StatusCode::TOO_MANY_REQUESTS => return Err(ReportHubError::RateLimited),
            StatusCode::OK => {}
            status => return Err(ReportHubError::Status(status.as_u16())),
        }
        let bytes = bounded_bytes(response).await?;
        let wire: TokenResponse =
            serde_json::from_slice(&bytes).map_err(|_| ReportHubError::InvalidTokenResponse)?;
        let expires_at = DateTime::parse_from_rfc3339(&wire.expires_at)
            .map_err(|_| ReportHubError::InvalidTokenResponse)?
            .with_timezone(&Utc);
        if !wire.ok
            || wire.token_type != "Bearer"
            || wire.access_token.trim().is_empty()
            || wire.access_token.trim().len() != wire.access_token.len()
            || expires_at <= Utc::now()
        {
            return Err(ReportHubError::InvalidTokenResponse);
        }
        let request_token = Zeroizing::new(wire.access_token.as_str().to_owned());
        *cached = (self.inner.account_epoch.load(Ordering::Acquire) == account_epoch).then_some(
            CachedReportToken {
                access_token: wire.access_token,
                account_epoch,
                expires_at,
            },
        );
        Ok(request_token)
    }
}

async fn ensure_json_status(
    response: Response,
    allow_cursor_reset: bool,
) -> Result<Vec<u8>, ReportHubError> {
    match response.status() {
        StatusCode::OK => bounded_bytes(response).await,
        StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED => {
            Err(ReportHubError::AuthenticationRequired)
        }
        StatusCode::TOO_MANY_REQUESTS => Err(ReportHubError::RateLimited),
        StatusCode::CONFLICT if allow_cursor_reset => {
            let bytes = bounded_bytes(response).await?;
            let error: ErrorResponse = serde_json::from_slice(&bytes)
                .map_err(|_| ReportHubError::Status(StatusCode::CONFLICT.as_u16()))?;
            if error.error.code == "change_cursor_reset_required" {
                Err(ReportHubError::CursorResetRequired)
            } else {
                Err(ReportHubError::Status(StatusCode::CONFLICT.as_u16()))
            }
        }
        status => Err(ReportHubError::Status(status.as_u16())),
    }
}

async fn bounded_bytes(mut response: Response) -> Result<Vec<u8>, ReportHubError> {
    if response
        .content_length()
        .is_some_and(|size| size > MAX_JSON_BYTES as u64)
    {
        return Err(ReportHubError::ResponseTooLarge);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(ReportHubError::Request)? {
        if bytes.len() + chunk.len() > MAX_JSON_BYTES {
            return Err(ReportHubError::ResponseTooLarge);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn parse_page(bytes: &[u8], limit: usize) -> Result<ReportHubPage, ReportHubError> {
    let wire: PageResponse =
        serde_json::from_slice(bytes).map_err(|_| ReportHubError::InvalidPage("response"))?;
    if wire.data.len() > limit
        || wire.next_page_cursor.as_deref().is_some_and(str::is_empty)
        || wire.change_cursor.is_empty()
    {
        return Err(ReportHubError::InvalidPage("cursor_or_size"));
    }
    Ok(ReportHubPage {
        data: wire
            .data
            .into_iter()
            .map(validate_report)
            .collect::<Result<Vec<_>, _>>()?,
        next_page_cursor: wire.next_page_cursor,
        change_cursor: wire.change_cursor,
    })
}

fn parse_changes(bytes: &[u8], limit: usize) -> Result<ReportHubChanges, ReportHubError> {
    let wire: ChangesResponse =
        serde_json::from_slice(bytes).map_err(|_| ReportHubError::InvalidPage("response"))?;
    if wire.data.len() > limit || wire.next_change_cursor.is_empty() {
        return Err(ReportHubError::InvalidPage("cursor_or_size"));
    }
    Ok(ReportHubChanges {
        data: wire
            .data
            .into_iter()
            .map(validate_report)
            .collect::<Result<Vec<_>, _>>()?,
        next_change_cursor: wire.next_change_cursor,
    })
}

fn validate_report(wire: WireReport) -> Result<BrokerReport, ReportHubError> {
    if !valid_public_value(&wire.id, "rh_") {
        return Err(ReportHubError::InvalidPage("id"));
    }
    if !valid_public_value(&wire.content_version, "cv_") {
        return Err(ReportHubError::InvalidPage("content_version"));
    }
    if wire.title.trim().is_empty() {
        return Err(ReportHubError::InvalidPage("title"));
    }
    if wire.content_type != "application/pdf"
        || wire.size_bytes == 0
        || wire.size_bytes > i64::MAX as u64
    {
        return Err(ReportHubError::InvalidPage("content"));
    }
    Ok(BrokerReport {
        id: wire.id,
        title: wire.title.trim().to_owned(),
        report_date: normalize_optional(wire.report_date),
        institution: normalize_optional(wire.institution),
        author: normalize_optional(wire.author),
        report_type: normalize_optional(wire.report_type),
        ts_code: normalize_optional(wire.ts_code),
        security_name: normalize_optional(wire.security_name),
        industry_name: normalize_optional(wire.industry_name),
        size_bytes: wire.size_bytes,
        content_version: wire.content_version,
        read_at_ms: None,
        last_read_at_ms: None,
        download: BrokerReportDownload::NotDownloaded,
    })
}

fn valid_public_value(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(|hex| {
        hex.len() == 64
            && hex
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    })
}

fn normalize_optional(value: Option<String>) -> Option<String> {
    let value = value?.trim().to_owned();
    if value.is_empty()
        || value.eq_ignore_ascii_case("unknown")
        || value.eq_ignore_ascii_case("not-applicable")
    {
        None
    } else {
        Some(value)
    }
}

fn validate_limit(limit: usize) -> Result<(), ReportHubError> {
    if !(1..=MAX_PAGE_SIZE).contains(&limit) {
        return Err(ReportHubError::InvalidLimit);
    }
    Ok(())
}

fn allowed_url(url: &Url) -> bool {
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    if url.scheme() == "https" {
        return true;
    }
    if url.scheme() != "http" {
        return false;
    }
    match url.host_str() {
        Some("localhost") => true,
        Some(host) => host
            .parse::<IpAddr>()
            .is_ok_and(|address| address.is_loopback()),
        None => false,
    }
}

#[derive(Serialize)]
struct EmptyBody {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TokenResponse {
    ok: bool,
    #[serde(deserialize_with = "deserialize_secret")]
    access_token: Zeroizing<String>,
    token_type: String,
    expires_at: String,
}

fn deserialize_secret<'de, D>(deserializer: D) -> Result<Zeroizing<String>, D::Error>
where
    D: Deserializer<'de>,
{
    String::deserialize(deserializer).map(Zeroizing::new)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PageResponse {
    data: Vec<WireReport>,
    next_page_cursor: Option<String>,
    change_cursor: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChangesResponse {
    data: Vec<WireReport>,
    next_change_cursor: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireReport {
    id: String,
    title: String,
    report_date: Option<String>,
    institution: Option<String>,
    author: Option<String>,
    report_type: Option<String>,
    ts_code: Option<String>,
    security_name: Option<String>,
    industry_name: Option<String>,
    size_bytes: u64,
    content_type: String,
    content_version: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ErrorResponse {
    error: ErrorBody,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ErrorBody {
    code: String,
}

#[derive(Debug, Error)]
pub enum ReportHubError {
    #[error("broker_reports_product_account_changed")]
    AccountChanged,
    #[error("broker_reports_authentication_required")]
    AuthenticationRequired,
    #[error("broker_reports_report_hub_url_invalid")]
    InvalidUrl,
    #[error("broker_reports_report_hub_client")]
    Client(reqwest::Error),
    #[error("broker_reports_report_hub_request")]
    Request(reqwest::Error),
    #[error("broker_reports_report_hub_status:{0}")]
    Status(u16),
    #[error("broker_reports_report_hub_rate_limited")]
    RateLimited,
    #[error("broker_reports_change_cursor_reset_required")]
    CursorResetRequired,
    #[error("broker_reports_report_token_response_invalid")]
    InvalidTokenResponse,
    #[error("broker_reports_report_hub_response_too_large")]
    ResponseTooLarge,
    #[error("broker_reports_report_hub_page_invalid:{0}")]
    InvalidPage(&'static str),
    #[error("broker_reports_report_hub_limit_invalid")]
    InvalidLimit,
    #[error("broker_reports_report_hub_search_invalid")]
    InvalidSearchQuery,
    #[error("broker_reports_report_hub_page_cursor_invalid")]
    InvalidPageCursor,
    #[error("broker_reports_report_hub_change_cursor_invalid")]
    InvalidChangeCursor,
}

use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Utc};
use reqwest::StatusCode;
use reqwest::redirect::Policy;
use serde::Deserialize;
use serde::Serialize;
use serde::de::DeserializeOwned;
use sha2::{Digest, Sha256};
use thiserror::Error;
use zeroize::Zeroizing;

use crate::wechat::{
    AVATAR_MAX_BYTES, CatalogFetch, HubErrorCode, HubErrorResource, HubNotificationEventType,
    HubSourceState, HubSubscriptionOrigin, RemoteImage, SERVER_JSON_MAX_BYTES, SERVER_READ_TIMEOUT,
    SERVER_SUBSCRIBE_TIMEOUT, SearchCandidate, SearchSourceState, ServerAccount,
    SubscriptionOperationState, WechatHubMembership, WechatHubMembershipList, WechatHubSource,
    WechatHubUnsubscribeResult, WechatNotificationPage, WechatNotificationSeen,
    WechatSubscriptionNotification, WechatSubscriptionOperation, WechatSubscriptionQuota,
};

const PRODUCTION_CATALOG_HOST: &str = "hz.wisetokenai.com";
const PRODUCTION_CATALOG_PATH: &str = "/wechat-hub/";
const PRODUCTION_FEED_BASE: &str = "https://hz.wisetokenai.com/wechat-hub/feeds/";
const PRODUCTION_AVATAR_BASE: &str = "https://hz.wisetokenai.com/wechat-hub/avatars/";

pub struct WechatHubToken(Zeroizing<String>);

impl WechatHubToken {
    pub fn new(value: Zeroizing<String>) -> Result<Self, HubTokenError> {
        if value.trim().is_empty() || value.trim().len() != value.len() || value.len() > 16 * 1024 {
            return Err(HubTokenError::Unavailable);
        }
        Ok(Self(value))
    }

    fn expose_for_request(&self) -> &str {
        self.0.as_str()
    }
}

impl fmt::Debug for WechatHubToken {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("WechatHubToken([REDACTED])")
    }
}

pub type WechatHubTokenFuture =
    Pin<Box<dyn Future<Output = Result<WechatHubToken, HubTokenError>> + Send + 'static>>;

pub trait WechatHubTokenSource: Send + Sync {
    fn token(
        &self,
        product_account_id: String,
        account_epoch: u64,
        force_refresh: bool,
    ) -> WechatHubTokenFuture;
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum HubTokenError {
    #[error("wechat hub product account changed")]
    AccountChanged,
    #[error("wechat hub token unavailable")]
    Unavailable,
}

#[derive(Clone)]
pub struct WechatServerClient {
    base_url: reqwest::Url,
    client: reqwest::Client,
    catalog_validators: Arc<Mutex<CatalogValidators>>,
    hub_tokens: Option<Arc<dyn WechatHubTokenSource>>,
}

impl fmt::Debug for WechatServerClient {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("WechatServerClient")
            .field("base_url", &self.base_url)
            .field("hub_tokens", &self.hub_tokens.is_some())
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Debug, Default)]
struct CatalogValidators {
    etag: Option<String>,
    last_modified: Option<String>,
}

impl WechatServerClient {
    pub fn new(base_url: &str) -> Result<Self, ServerError> {
        if has_unsafe_url_path(base_url) {
            return Err(ServerError::InvalidConfiguration);
        }
        let mut base_url =
            reqwest::Url::parse(base_url).map_err(|_| ServerError::InvalidConfiguration)?;
        let loopback_http = base_url.scheme() == "http"
            && matches!(base_url.host_str(), Some("127.0.0.1" | "localhost" | "::1"));
        if (base_url.scheme() != "https" && !loopback_http)
            || !base_url.username().is_empty()
            || base_url.password().is_some()
            || base_url.query().is_some()
            || base_url.fragment().is_some()
        {
            return Err(ServerError::InvalidConfiguration);
        }
        if !base_url.path().ends_with('/') {
            let path = format!("{}/", base_url.path());
            base_url.set_path(&path);
        }
        let client = reqwest::Client::builder()
            .connect_timeout(SERVER_READ_TIMEOUT)
            .timeout(SERVER_READ_TIMEOUT)
            .redirect(Policy::none())
            .build()
            .map_err(|_| ServerError::InvalidConfiguration)?;
        Ok(Self {
            base_url,
            client,
            catalog_validators: Arc::new(Mutex::new(CatalogValidators::default())),
            hub_tokens: None,
        })
    }

    pub fn with_hub_tokens(mut self, tokens: Arc<dyn WechatHubTokenSource>) -> Self {
        self.hub_tokens = Some(tokens);
        self
    }

    pub async fn catalog(&self) -> Result<CatalogFetch, ServerError> {
        let url = self.endpoint("api/rss/subscriptions")?;
        let validators = self
            .catalog_validators
            .lock()
            .map_err(|_| ServerError::InvalidResponse)?
            .clone();
        let mut request = self.client.get(url);
        if let Some(etag) = validators.etag.as_deref() {
            request = request.header(reqwest::header::IF_NONE_MATCH, etag);
        }
        if let Some(last_modified) = validators.last_modified.as_deref() {
            request = request.header(reqwest::header::IF_MODIFIED_SINCE, last_modified);
        }
        let response = request.send().await.map_err(|_| ServerError::Transport)?;
        if response.status() == StatusCode::NOT_MODIFIED {
            return Ok(CatalogFetch::NotModified);
        }
        let next_validators = CatalogValidators {
            etag: response
                .headers()
                .get(reqwest::header::ETAG)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned),
            last_modified: response
                .headers()
                .get(reqwest::header::LAST_MODIFIED)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned),
        };
        let response: SubscriptionListResponse = read_json(response).await?;
        if !response.success {
            return Err(ServerError::Rejected);
        }
        let accounts = response
            .data
            .into_iter()
            .map(|account| self.validate_account(account))
            .collect::<Result<Vec<_>, _>>()?;
        *self
            .catalog_validators
            .lock()
            .map_err(|_| ServerError::InvalidResponse)? = next_validators;
        Ok(CatalogFetch::Updated(accounts))
    }

    pub async fn search(&self, query: &str) -> Result<Vec<SearchCandidate>, ServerError> {
        let query = query.trim();
        if query.is_empty() || query.chars().count() > 80 {
            return Err(ServerError::InvalidQuery);
        }
        let mut url = self.endpoint("api/public/searchbiz")?;
        url.query_pairs_mut().append_pair("query", query);
        let response = self
            .client
            .get(url)
            .send()
            .await
            .map_err(|_| ServerError::Transport)?;
        let response: SearchResponse = read_json(response).await?;
        if !response.success {
            return Err(ServerError::Rejected);
        }
        let data = response.data.ok_or(ServerError::InvalidResponse)?;
        if data.list.len() > 200 {
            return Err(ServerError::InvalidResponse);
        }
        data.list
            .into_iter()
            .map(|candidate| {
                validate_identity(&candidate.fakeid, &candidate.nickname)?;
                validate_text(&candidate.alias, 128)?;
                validate_text(&candidate.round_head_img, 4096)?;
                Ok(SearchCandidate {
                    fakeid: candidate.fakeid,
                    nickname: candidate.nickname,
                    alias: candidate.alias,
                    avatar_url: candidate.round_head_img,
                    source_state: candidate.source_state.into(),
                })
            })
            .collect()
    }

    pub async fn ensure_source(
        &self,
        candidate: &SearchCandidate,
    ) -> Result<ServerAccount, ServerError> {
        validate_identity(&candidate.fakeid, &candidate.nickname)?;
        validate_text(&candidate.alias, 128)?;
        validate_text(&candidate.avatar_url, 4096)?;
        let url = self.endpoint("api/rss/subscribe")?;
        let response = self
            .client
            .post(url)
            .timeout(SERVER_SUBSCRIBE_TIMEOUT)
            .json(&SubscribeRequest {
                fakeid: &candidate.fakeid,
                nickname: &candidate.nickname,
                alias: &candidate.alias,
                head_img: &candidate.avatar_url,
            })
            .send()
            .await
            .map_err(|_| ServerError::Transport)?;
        let response: SubscribeResponse = read_json(response).await?;
        if !response.success {
            return Err(ServerError::Rejected);
        }
        self.validate_account(response.data.ok_or(ServerError::InvalidResponse)?)
    }

    pub async fn submit_article_link(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        request_id: &str,
        article_url: &str,
    ) -> Result<WechatSubscriptionOperation, ServerError> {
        validate_request_id(request_id)?;
        let parsed_article_url =
            reqwest::Url::parse(article_url).map_err(|_| ServerError::InvalidArticleLink)?;
        if article_url.len() > 2048
            || parsed_article_url.fragment().is_some()
            || !crate::wechat::valid_wechat_article_url(&parsed_article_url)
        {
            return Err(ServerError::InvalidArticleLink);
        }
        let (status, wire): (StatusCode, OperationWire) = self
            .authorized_json(
                product_account_id,
                account_epoch,
                reqwest::Method::POST,
                "v2/me/wechat/subscriptions",
                Some(request_id),
                Some(serde_json::json!({"articleUrl": article_url})),
            )
            .await?;
        if !matches!(status, StatusCode::OK | StatusCode::ACCEPTED) {
            return Err(ServerError::InvalidResponse);
        }
        validate_operation(wire, &self.base_url)
    }

    pub async fn subscription_operation(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        operation_id: &str,
    ) -> Result<WechatSubscriptionOperation, ServerError> {
        validate_public_id(operation_id, "wsi_")?;
        let relative = format!("v2/me/wechat/subscription-operations/{operation_id}");
        let (_, wire): (_, OperationWire) = self
            .authorized_json(
                product_account_id,
                account_epoch,
                reqwest::Method::GET,
                &relative,
                None,
                None,
            )
            .await?;
        validate_operation(wire, &self.base_url)
    }

    pub async fn cancel_subscription_operation(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        operation_id: &str,
    ) -> Result<WechatSubscriptionOperation, ServerError> {
        validate_public_id(operation_id, "wsi_")?;
        let relative = format!("v2/me/wechat/subscription-operations/{operation_id}");
        let (_, wire): (_, OperationWire) = self
            .authorized_json(
                product_account_id,
                account_epoch,
                reqwest::Method::DELETE,
                &relative,
                None,
                None,
            )
            .await?;
        validate_operation(wire, &self.base_url)
    }

    pub async fn hub_memberships(
        &self,
        product_account_id: &str,
        account_epoch: u64,
    ) -> Result<WechatHubMembershipList, ServerError> {
        let (_, wire): (_, MembershipListWire) = self
            .authorized_json(
                product_account_id,
                account_epoch,
                reqwest::Method::GET,
                "v2/me/wechat/subscriptions",
                None,
                None,
            )
            .await?;
        validate_memberships(wire, &self.base_url)
    }

    pub async fn unsubscribe_hub_source(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        request_id: &str,
        source_id: &str,
    ) -> Result<WechatHubUnsubscribeResult, ServerError> {
        validate_request_id(request_id)?;
        validate_public_id(source_id, "wxs_")?;
        let relative = format!("v2/me/wechat/subscriptions/{source_id}");
        let (_, wire): (_, UnsubscribeWire) = self
            .authorized_json(
                product_account_id,
                account_epoch,
                reqwest::Method::DELETE,
                &relative,
                Some(request_id),
                None,
            )
            .await?;
        if !wire.removed {
            return Err(ServerError::InvalidResponse);
        }
        Ok(WechatHubUnsubscribeResult {
            source_id: validate_id(wire.source_id, "wxs_")?,
            quota: validate_quota(wire.quota)?,
        })
    }

    pub async fn notifications(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        after: Option<&str>,
        limit: usize,
    ) -> Result<WechatNotificationPage, ServerError> {
        if !(1..=100).contains(&limit) || after.is_some_and(|cursor| !valid_cursor(cursor)) {
            return Err(ServerError::InvalidQuery);
        }
        let mut url = self.endpoint("v2/me/notifications")?;
        {
            let mut query = url.query_pairs_mut();
            query.append_pair("limit", &limit.to_string());
            if let Some(after) = after {
                query.append_pair("after", after);
            }
        }
        let (_, wire): (_, NotificationListWire) = self
            .authorized_json_url(
                product_account_id,
                account_epoch,
                reqwest::Method::GET,
                url,
                None,
                None,
            )
            .await?;
        validate_notifications(wire, limit, &self.base_url)
    }

    pub async fn mark_notification_seen(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        notification_id: &str,
    ) -> Result<WechatNotificationSeen, ServerError> {
        validate_public_id(notification_id, "wxn_")?;
        let relative = format!("v2/me/notifications/{notification_id}/seen");
        let (_, wire): (_, NotificationSeenWire) = self
            .authorized_json(
                product_account_id,
                account_epoch,
                reqwest::Method::POST,
                &relative,
                None,
                None,
            )
            .await?;
        Ok(WechatNotificationSeen {
            notification_id: validate_id(wire.notification_id, "wxn_")?,
            seen_at_ms: timestamp_ms(&wire.seen_at)?,
        })
    }

    async fn authorized_json<T: DeserializeOwned>(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        method: reqwest::Method,
        relative: &str,
        request_id: Option<&str>,
        body: Option<serde_json::Value>,
    ) -> Result<(StatusCode, T), ServerError> {
        let url = self.endpoint(relative)?;
        self.authorized_json_url(
            product_account_id,
            account_epoch,
            method,
            url,
            request_id,
            body,
        )
        .await
    }

    async fn authorized_json_url<T: DeserializeOwned>(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        method: reqwest::Method,
        url: reqwest::Url,
        request_id: Option<&str>,
        body: Option<serde_json::Value>,
    ) -> Result<(StatusCode, T), ServerError> {
        let tokens = self
            .hub_tokens
            .as_ref()
            .ok_or(ServerError::AuthenticationRequired)?;
        for attempt in 0..2 {
            let token = tokens
                .token(product_account_id.to_owned(), account_epoch, attempt > 0)
                .await
                .map_err(|error| match error {
                    HubTokenError::AccountChanged => ServerError::AccountChanged,
                    HubTokenError::Unavailable => ServerError::AuthenticationRequired,
                })?;
            let mut request = self
                .client
                .request(method.clone(), url.clone())
                .timeout(SERVER_SUBSCRIBE_TIMEOUT)
                .bearer_auth(token.expose_for_request());
            if let Some(request_id) = request_id {
                request = request
                    .header("Idempotency-Key", request_id)
                    .header("X-Catalyst-Request-Id", request_id);
            }
            if let Some(body) = body.clone() {
                request = request.json(&body);
            }
            let response = request.send().await.map_err(|_| ServerError::Transport)?;
            if response.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
                continue;
            }
            if response.status() == StatusCode::UNAUTHORIZED
                || response.status() == StatusCode::FORBIDDEN
            {
                return Err(ServerError::AuthenticationRequired);
            }
            if response.status() == StatusCode::NOT_FOUND {
                return Err(ServerError::NotFound);
            }
            if !response.status().is_success() {
                return Err(read_hub_problem(response).await?);
            }
            let status = response.status();
            return Ok((status, read_json(response).await?));
        }
        Err(ServerError::AuthenticationRequired)
    }

    pub async fn read_avatar(&self, server_value: &str) -> Result<RemoteImage, ServerError> {
        let source = reqwest::Url::parse(server_value).map_err(|_| ServerError::InvalidResponse)?;
        let loopback_http = source.scheme() == "http"
            && matches!(source.host_str(), Some("127.0.0.1" | "localhost" | "::1"));
        if (source.scheme() != "https" && !loopback_http)
            || !source.username().is_empty()
            || source.password().is_some()
            || source.fragment().is_some()
        {
            return Err(ServerError::InvalidResponse);
        }
        let proxy_path = self.endpoint("api/image")?.path().to_owned();
        let avatar_path = format!("{}avatars/", self.base_url.path());
        let direct_hub_avatar = same_origin(&self.base_url, &source)
            && source.path().starts_with(&avatar_path)
            && source.path().ends_with(".png")
            && source.query().is_none();
        let url = if direct_hub_avatar
            || (same_origin(&self.base_url, &source) && source.path() == proxy_path)
        {
            source
        } else {
            let proxy_value = if source.path() == proxy_path {
                source
                    .query_pairs()
                    .find_map(|(key, value)| (key == "url").then(|| value.into_owned()))
                    .filter(|value| !value.is_empty())
                    .ok_or(ServerError::InvalidResponse)?
            } else {
                server_value.to_owned()
            };
            let mut proxy = self.endpoint("api/image")?;
            proxy.query_pairs_mut().append_pair("url", &proxy_value);
            proxy
        };
        let mut response = self
            .client
            .get(url)
            .send()
            .await
            .map_err(|_| ServerError::Transport)?;
        if !response.status().is_success() {
            return Err(ServerError::HttpStatus(response.status().as_u16()));
        }
        if response
            .content_length()
            .is_some_and(|length| length > AVATAR_MAX_BYTES as u64)
        {
            return Err(ServerError::ResponseTooLarge);
        }
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(avatar_content_type)
            .ok_or(ServerError::InvalidResponse)?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| ServerError::Transport)? {
            if bytes.len().saturating_add(chunk.len()) > AVATAR_MAX_BYTES {
                return Err(ServerError::ResponseTooLarge);
            }
            bytes.extend_from_slice(&chunk);
        }
        if bytes.is_empty() {
            return Err(ServerError::InvalidResponse);
        }
        Ok(RemoteImage {
            bytes,
            content_type,
        })
    }

    fn endpoint(&self, relative: &str) -> Result<reqwest::Url, ServerError> {
        if relative.starts_with('/') || has_unsafe_relative_path(relative) {
            return Err(ServerError::InvalidConfiguration);
        }
        self.base_url
            .join(relative)
            .map_err(|_| ServerError::InvalidConfiguration)
    }

    pub(crate) fn hub_feed_origin(&self) -> &reqwest::Url {
        &self.base_url
    }

    pub(crate) fn validate_hub_feed_url(&self, value: &str) -> Result<(), ServerError> {
        if valid_hub_feed_url_for_origin(&self.base_url, value) {
            Ok(())
        } else {
            Err(ServerError::InvalidResponse)
        }
    }

    fn validate_account(&self, account: SubscriptionItem) -> Result<ServerAccount, ServerError> {
        validate_identity(&account.fakeid, &account.nickname)?;
        validate_text(&account.alias, 128)?;
        validate_text(&account.head_img, 4096)?;
        if account.category_id.is_some() != account.category_name.is_some() {
            return Err(ServerError::InvalidResponse);
        }
        if let Some(name) = account.category_name.as_deref() {
            validate_required_text(name, 80)?;
        }
        let discovery_url =
            reqwest::Url::parse(&account.rss_url).map_err(|_| ServerError::InvalidResponse)?;
        let expected_path = format!("{}api/rss/{}", self.base_url.path(), account.fakeid);
        if !same_origin(&self.base_url, &discovery_url)
            || discovery_url.query().is_some()
            || discovery_url.fragment().is_some()
            || discovery_url.path() != expected_path
        {
            return Err(ServerError::InvalidResponse);
        }
        let discovery_url = if self.base_url.host_str() == Some(PRODUCTION_CATALOG_HOST)
            && self.base_url.path() == PRODUCTION_CATALOG_PATH
            && account
                .category_id
                .is_some_and(|category_id| category_id > 0)
        {
            production_feed_url(&account.fakeid)
        } else {
            discovery_url.to_string()
        };
        let avatar_url = if self.base_url.host_str() == Some(PRODUCTION_CATALOG_HOST)
            && self.base_url.path() == PRODUCTION_CATALOG_PATH
            && account
                .category_id
                .is_some_and(|category_id| category_id > 0)
        {
            production_avatar_url(&account.fakeid)
        } else {
            account.head_img
        };
        Ok(ServerAccount {
            fakeid: account.fakeid,
            nickname: account.nickname,
            alias: account.alias,
            avatar_url,
            server_category_id: account.category_id,
            server_category_name: account.category_name,
            discovery_url,
        })
    }
}

fn production_feed_url(fakeid: &str) -> String {
    format!(
        "{PRODUCTION_FEED_BASE}{}.xml",
        production_source_slug(fakeid)
    )
}

fn production_avatar_url(fakeid: &str) -> String {
    format!(
        "{PRODUCTION_AVATAR_BASE}{}.png",
        production_source_slug(fakeid)
    )
}

fn production_source_slug(fakeid: &str) -> String {
    match fakeid {
        "Mzg5MzEyNzEwNQ==" => "cailianshe".to_owned(),
        "MzA3MzI4MjgzMw==" => "ji-qi-zhi-xin".to_owned(),
        _ => {
            let digest = hex::encode(Sha256::digest(fakeid.as_bytes()));
            format!("wx-{}", &digest[..16])
        }
    }
}

fn has_unsafe_url_path(value: &str) -> bool {
    let Some(scheme_end) = value.find("://") else {
        return true;
    };
    let authority_and_path = &value[scheme_end + 3..];
    let Some(path_start) = authority_and_path.find(['/', '\\']) else {
        return false;
    };
    let path = authority_and_path[path_start..]
        .split(['?', '#'])
        .next()
        .unwrap_or_default();
    path.split(['/', '\\']).any(is_unsafe_path_segment)
}

fn has_unsafe_relative_path(value: &str) -> bool {
    value.split(['/', '\\']).any(is_unsafe_path_segment)
}

fn is_unsafe_path_segment(segment: &str) -> bool {
    let lower = segment.to_ascii_lowercase();
    let decoded_dots = lower.replace("%2e", ".");
    matches!(decoded_dots.as_str(), "." | "..") || lower.contains("%2f") || lower.contains("%5c")
}

fn same_origin(left: &reqwest::Url, right: &reqwest::Url) -> bool {
    left.scheme() == right.scheme()
        && left.host_str() == right.host_str()
        && left.port_or_known_default() == right.port_or_known_default()
}

fn avatar_content_type(value: &str) -> Option<&'static str> {
    match value.split(';').next()?.trim() {
        "image/jpeg" => Some("image/jpeg"),
        "image/png" => Some("image/png"),
        "image/gif" => Some("image/gif"),
        "image/webp" => Some("image/webp"),
        _ => None,
    }
}

fn validate_identity(fakeid: &str, nickname: &str) -> Result<(), ServerError> {
    validate_required_text(fakeid, 256)?;
    validate_required_text(nickname, 256)
}

fn validate_required_text(value: &str, maximum: usize) -> Result<(), ServerError> {
    if value.trim().is_empty() {
        return Err(ServerError::InvalidResponse);
    }
    validate_text(value, maximum)
}

fn validate_text(value: &str, maximum: usize) -> Result<(), ServerError> {
    if value.chars().count() > maximum || value.contains('\0') {
        return Err(ServerError::InvalidResponse);
    }
    Ok(())
}

async fn read_json<T: DeserializeOwned>(mut response: reqwest::Response) -> Result<T, ServerError> {
    if !response.status().is_success() {
        return Err(ServerError::HttpStatus(response.status().as_u16()));
    }
    if response
        .content_length()
        .is_some_and(|length| length > SERVER_JSON_MAX_BYTES as u64)
    {
        return Err(ServerError::ResponseTooLarge);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| ServerError::Transport)? {
        if body.len().saturating_add(chunk.len()) > SERVER_JSON_MAX_BYTES {
            return Err(ServerError::ResponseTooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| ServerError::InvalidResponse)
}

async fn read_hub_problem(mut response: reqwest::Response) -> Result<ServerError, ServerError> {
    let status = response.status();
    if response
        .content_length()
        .is_some_and(|length| length > SERVER_JSON_MAX_BYTES as u64)
    {
        return Err(ServerError::ResponseTooLarge);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| ServerError::Transport)? {
        if body.len().saturating_add(chunk.len()) > SERVER_JSON_MAX_BYTES {
            return Err(ServerError::ResponseTooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    let wire: ProblemResponseWire =
        serde_json::from_slice(&body).map_err(|_| ServerError::HttpStatus(status.as_u16()))?;
    let (error, retry_after_seconds) = validate_problem(wire)?;
    let expected_status = match error.code {
        HubErrorCode::SubscriptionQuotaExceeded
        | HubErrorCode::IdempotencyConflict
        | HubErrorCode::SourceIdentityConflict => StatusCode::CONFLICT,
        HubErrorCode::InvalidWechatArticleLink => StatusCode::BAD_REQUEST,
        HubErrorCode::QueuePaused | HubErrorCode::DeviceUnavailable => {
            StatusCode::SERVICE_UNAVAILABLE
        }
        HubErrorCode::RateLimited => StatusCode::TOO_MANY_REQUESTS,
    };
    if status != expected_status {
        return Err(ServerError::InvalidResponse);
    }
    Ok(match error.code {
        HubErrorCode::SubscriptionQuotaExceeded => ServerError::SubscriptionQuotaExceeded,
        HubErrorCode::IdempotencyConflict => ServerError::IdempotencyConflict,
        HubErrorCode::InvalidWechatArticleLink => ServerError::InvalidArticleLink,
        HubErrorCode::QueuePaused => ServerError::QueuePaused(retry_after_seconds),
        HubErrorCode::DeviceUnavailable => ServerError::DeviceUnavailable(retry_after_seconds),
        HubErrorCode::SourceIdentityConflict => ServerError::SourceIdentityConflict,
        HubErrorCode::RateLimited => ServerError::RateLimited(retry_after_seconds),
    })
}

fn validate_operation(
    wire: OperationWire,
    hub_origin: &reqwest::Url,
) -> Result<WechatSubscriptionOperation, ServerError> {
    let operation_id = validate_id(wire.operation_id, "wsi_")?;
    let quota = validate_quota(wire.quota)?;
    validate_required_text(&wire.message, 200)?;
    let source = wire
        .source
        .map(|source| validate_source(source, hub_origin))
        .transpose()?;
    let error = wire.error.map(validate_error).transpose()?;
    let retry_after_seconds = validate_retry(wire.retry_after_seconds)?;
    let created_at_ms = timestamp_ms(&wire.created_at)?;
    let updated_at_ms = timestamp_ms(&wire.updated_at)?;
    if updated_at_ms < created_at_ms {
        return Err(ServerError::InvalidResponse);
    }
    let valid_shape = match wire.state {
        SubscriptionOperationStateWire::Queued | SubscriptionOperationStateWire::Resolving => {
            source.is_none() && error.is_none() && retry_after_seconds.is_some()
        }
        SubscriptionOperationStateWire::Following => {
            source.is_some() && error.is_none() && retry_after_seconds.is_some()
        }
        SubscriptionOperationStateWire::Active => {
            source.is_some() && error.is_none() && retry_after_seconds.is_none()
        }
        SubscriptionOperationStateWire::Failed => {
            source.is_none() && error.is_some() && retry_after_seconds.is_none()
        }
        SubscriptionOperationStateWire::Cancelled => {
            source.is_none() && error.is_none() && retry_after_seconds.is_none()
        }
    };
    if !valid_shape {
        return Err(ServerError::InvalidResponse);
    }
    Ok(WechatSubscriptionOperation {
        operation_id,
        state: wire.state.into(),
        source,
        quota,
        message: wire.message,
        retry_after_seconds,
        error,
        created_at_ms,
        updated_at_ms,
    })
}

fn validate_memberships(
    wire: MembershipListWire,
    hub_origin: &reqwest::Url,
) -> Result<WechatHubMembershipList, ServerError> {
    if wire.items.len() > 100 {
        return Err(ServerError::InvalidResponse);
    }
    let items = wire
        .items
        .into_iter()
        .map(|item| {
            Ok(WechatHubMembership {
                source: validate_source(item.source, hub_origin)?,
                origin: item.origin.into(),
                created_at_ms: timestamp_ms(&item.created_at)?,
            })
        })
        .collect::<Result<Vec<_>, ServerError>>()?;
    Ok(WechatHubMembershipList {
        items,
        quota: validate_quota(wire.quota)?,
    })
}

fn validate_notifications(
    wire: NotificationListWire,
    limit: usize,
    hub_origin: &reqwest::Url,
) -> Result<WechatNotificationPage, ServerError> {
    if wire.items.len() > limit
        || wire
            .next_cursor
            .as_deref()
            .is_some_and(|v| !valid_cursor(v))
    {
        return Err(ServerError::InvalidResponse);
    }
    let items = wire
        .items
        .into_iter()
        .map(|item| {
            validate_required_text(&item.title, 100)?;
            validate_required_text(&item.message, 500)?;
            let source = item
                .source
                .map(|source| validate_source(source, hub_origin))
                .transpose()?;
            let error = item.error.map(validate_error).transpose()?;
            let valid_shape = match item.event_type {
                NotificationEventTypeWire::SubscriptionSucceeded => {
                    source.is_some() && error.is_none()
                }
                NotificationEventTypeWire::SubscriptionFailed => {
                    source.is_none() && error.is_some()
                }
            };
            if !valid_shape {
                return Err(ServerError::InvalidResponse);
            }
            let created_at_ms = timestamp_ms(&item.created_at)?;
            let seen_at_ms = item.seen_at.as_deref().map(timestamp_ms).transpose()?;
            if seen_at_ms.is_some_and(|seen| seen < created_at_ms) {
                return Err(ServerError::InvalidResponse);
            }
            Ok(WechatSubscriptionNotification {
                notification_id: validate_id(item.notification_id, "wxn_")?,
                operation_id: validate_id(item.operation_id, "wsi_")?,
                event_type: item.event_type.into(),
                title: item.title,
                message: item.message,
                source,
                error,
                created_at_ms,
                seen_at_ms,
            })
        })
        .collect::<Result<Vec<_>, ServerError>>()?;
    Ok(WechatNotificationPage {
        items,
        next_cursor: wire.next_cursor,
    })
}

fn validate_source(
    wire: SourceWire,
    hub_origin: &reqwest::Url,
) -> Result<WechatHubSource, ServerError> {
    validate_required_text(&wire.display_name, 200)?;
    if !valid_hub_feed_url_for_origin(hub_origin, &wire.feed_url) {
        return Err(ServerError::InvalidResponse);
    }
    Ok(WechatHubSource {
        source_id: validate_id(wire.source_id, "wxs_")?,
        display_name: wire.display_name,
        state: wire.state.into(),
        feed_url: wire.feed_url,
    })
}

pub(super) fn valid_hub_feed_url_for_origin(origin: &reqwest::Url, value: &str) -> bool {
    if value.len() > 2048 || has_unsafe_url_path(value) {
        return false;
    }
    let Ok(url) = reqwest::Url::parse(value) else {
        return false;
    };
    let feed_path = format!("{}feeds/", origin.path());
    same_origin(origin, &url)
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && url.path().starts_with(&feed_path)
        && url.path().len() > feed_path.len()
}

fn validate_problem(
    wire: ProblemResponseWire,
) -> Result<(HubErrorResource, Option<u16>), ServerError> {
    let error = validate_error(wire.error)?;
    validate_request_id(&wire.request_id)?;
    let retry = validate_retry(wire.retry_after_seconds)?;
    if retry.is_some() && !error.retryable {
        return Err(ServerError::InvalidResponse);
    }
    Ok((error, retry))
}

fn validate_error(wire: ErrorWire) -> Result<HubErrorResource, ServerError> {
    let (message, retryable) = match wire.code {
        HubErrorCodeWire::WechatSubscriptionQuotaExceeded => ("已达到自订阅公众号数量上限", false),
        HubErrorCodeWire::IdempotencyConflict => ("请求标识已用于不同的订阅请求", false),
        HubErrorCodeWire::InvalidWechatArticleLink => ("请提交有效的微信公众号文章链接", false),
        HubErrorCodeWire::QueuePaused => ("订阅队列暂时不可用，请稍后重试", true),
        HubErrorCodeWire::DeviceUnavailable => ("采集设备暂时不可用，请稍后重试", true),
        HubErrorCodeWire::SourceIdentityConflict => ("公众号身份存在冲突，已暂停处理", false),
        HubErrorCodeWire::RateLimited => ("提交过于频繁，请稍后重试", true),
    };
    if wire.message != message || wire.retryable != retryable {
        return Err(ServerError::InvalidResponse);
    }
    Ok(HubErrorResource {
        code: wire.code.into(),
        message: wire.message,
        retryable,
    })
}

fn validate_quota(wire: QuotaWire) -> Result<WechatSubscriptionQuota, ServerError> {
    if wire.limit == 0 || wire.limit > 1_000 || wire.used > wire.limit {
        return Err(ServerError::InvalidResponse);
    }
    Ok(WechatSubscriptionQuota {
        used: wire.used,
        limit: wire.limit,
    })
}

fn validate_retry(value: Option<u16>) -> Result<Option<u16>, ServerError> {
    if value.is_some_and(|value| !(1..=300).contains(&value)) {
        Err(ServerError::InvalidResponse)
    } else {
        Ok(value)
    }
}

fn timestamp_ms(value: &str) -> Result<i64, ServerError> {
    Ok(DateTime::parse_from_rfc3339(value)
        .map_err(|_| ServerError::InvalidResponse)?
        .with_timezone(&Utc)
        .timestamp_millis())
}

fn validate_request_id(value: &str) -> Result<(), ServerError> {
    if (16..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        Ok(())
    } else {
        Err(ServerError::InvalidQuery)
    }
}

fn validate_public_id(value: &str, prefix: &str) -> Result<(), ServerError> {
    validate_id(value.to_owned(), prefix).map(drop)
}

fn validate_id(value: String, prefix: &str) -> Result<String, ServerError> {
    let Some(suffix) = value.strip_prefix(prefix) else {
        return Err(ServerError::InvalidResponse);
    };
    if (16..=64).contains(&suffix.len())
        && suffix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        Ok(value)
    } else {
        Err(ServerError::InvalidResponse)
    }
}

fn valid_cursor(value: &str) -> bool {
    (16..=256).contains(&value.len()) && !value.contains(['\0', '\r', '\n'])
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OperationWire {
    operation_id: String,
    state: SubscriptionOperationStateWire,
    source: Option<SourceWire>,
    quota: QuotaWire,
    message: String,
    retry_after_seconds: Option<u16>,
    error: Option<ErrorWire>,
    created_at: String,
    updated_at: String,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum SubscriptionOperationStateWire {
    Queued,
    Resolving,
    Following,
    Active,
    Failed,
    Cancelled,
}

impl From<SubscriptionOperationStateWire> for SubscriptionOperationState {
    fn from(value: SubscriptionOperationStateWire) -> Self {
        match value {
            SubscriptionOperationStateWire::Queued => Self::Queued,
            SubscriptionOperationStateWire::Resolving => Self::Resolving,
            SubscriptionOperationStateWire::Following => Self::Following,
            SubscriptionOperationStateWire::Active => Self::Active,
            SubscriptionOperationStateWire::Failed => Self::Failed,
            SubscriptionOperationStateWire::Cancelled => Self::Cancelled,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SourceWire {
    source_id: String,
    display_name: String,
    state: SourceStateWire,
    feed_url: String,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum SourceStateWire {
    Provisioning,
    Active,
    Dormant,
    Failed,
    Quarantined,
}

impl From<SourceStateWire> for HubSourceState {
    fn from(value: SourceStateWire) -> Self {
        match value {
            SourceStateWire::Provisioning => Self::Provisioning,
            SourceStateWire::Active => Self::Active,
            SourceStateWire::Dormant => Self::Dormant,
            SourceStateWire::Failed => Self::Failed,
            SourceStateWire::Quarantined => Self::Quarantined,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct QuotaWire {
    used: u16,
    limit: u16,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MembershipListWire {
    items: Vec<MembershipWire>,
    quota: QuotaWire,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MembershipWire {
    source: SourceWire,
    origin: SubscriptionOriginWire,
    created_at: String,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum SubscriptionOriginWire {
    Preset,
    UserLink,
}

impl From<SubscriptionOriginWire> for HubSubscriptionOrigin {
    fn from(value: SubscriptionOriginWire) -> Self {
        match value {
            SubscriptionOriginWire::Preset => Self::Preset,
            SubscriptionOriginWire::UserLink => Self::UserLink,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UnsubscribeWire {
    source_id: String,
    removed: bool,
    quota: QuotaWire,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NotificationListWire {
    items: Vec<NotificationWire>,
    next_cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NotificationWire {
    notification_id: String,
    operation_id: String,
    event_type: NotificationEventTypeWire,
    title: String,
    message: String,
    source: Option<SourceWire>,
    error: Option<ErrorWire>,
    created_at: String,
    seen_at: Option<String>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum NotificationEventTypeWire {
    SubscriptionSucceeded,
    SubscriptionFailed,
}

impl From<NotificationEventTypeWire> for HubNotificationEventType {
    fn from(value: NotificationEventTypeWire) -> Self {
        match value {
            NotificationEventTypeWire::SubscriptionSucceeded => Self::SubscriptionSucceeded,
            NotificationEventTypeWire::SubscriptionFailed => Self::SubscriptionFailed,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NotificationSeenWire {
    notification_id: String,
    seen_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProblemResponseWire {
    error: ErrorWire,
    request_id: String,
    retry_after_seconds: Option<u16>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ErrorWire {
    code: HubErrorCodeWire,
    message: String,
    retryable: bool,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum HubErrorCodeWire {
    WechatSubscriptionQuotaExceeded,
    IdempotencyConflict,
    InvalidWechatArticleLink,
    QueuePaused,
    DeviceUnavailable,
    SourceIdentityConflict,
    RateLimited,
}

impl From<HubErrorCodeWire> for HubErrorCode {
    fn from(value: HubErrorCodeWire) -> Self {
        match value {
            HubErrorCodeWire::WechatSubscriptionQuotaExceeded => Self::SubscriptionQuotaExceeded,
            HubErrorCodeWire::IdempotencyConflict => Self::IdempotencyConflict,
            HubErrorCodeWire::InvalidWechatArticleLink => Self::InvalidWechatArticleLink,
            HubErrorCodeWire::QueuePaused => Self::QueuePaused,
            HubErrorCodeWire::DeviceUnavailable => Self::DeviceUnavailable,
            HubErrorCodeWire::SourceIdentityConflict => Self::SourceIdentityConflict,
            HubErrorCodeWire::RateLimited => Self::RateLimited,
        }
    }
}

#[derive(Deserialize)]
struct SubscriptionListResponse {
    success: bool,
    #[serde(default)]
    data: Vec<SubscriptionItem>,
}

#[derive(Deserialize)]
struct SubscriptionItem {
    fakeid: String,
    nickname: String,
    #[serde(default)]
    alias: String,
    #[serde(default)]
    head_img: String,
    category_id: Option<i64>,
    category_name: Option<String>,
    rss_url: String,
}

#[derive(Deserialize)]
struct SearchResponse {
    success: bool,
    data: Option<SearchData>,
}

#[derive(Deserialize)]
struct SearchData {
    #[serde(default)]
    list: Vec<SearchItem>,
}

#[derive(Deserialize)]
struct SearchItem {
    fakeid: String,
    nickname: String,
    #[serde(default)]
    alias: String,
    #[serde(default)]
    round_head_img: String,
    source_state: SearchSourceStateResponse,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum SearchSourceStateResponse {
    Preset,
    UserAdded,
    New,
}

impl From<SearchSourceStateResponse> for SearchSourceState {
    fn from(value: SearchSourceStateResponse) -> Self {
        match value {
            SearchSourceStateResponse::Preset => Self::Preset,
            SearchSourceStateResponse::UserAdded => Self::UserAdded,
            SearchSourceStateResponse::New => Self::New,
        }
    }
}

#[derive(Serialize)]
struct SubscribeRequest<'a> {
    fakeid: &'a str,
    nickname: &'a str,
    alias: &'a str,
    head_img: &'a str,
}

#[derive(Deserialize)]
struct SubscribeResponse {
    success: bool,
    data: Option<SubscriptionItem>,
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum ServerError {
    #[error("selected channel server configuration is invalid")]
    InvalidConfiguration,
    #[error("selected channel server query is invalid")]
    InvalidQuery,
    #[error("selected channel server request failed")]
    Transport,
    #[error("selected channel server returned HTTP status {0}")]
    HttpStatus(u16),
    #[error("selected channel server rejected the request")]
    Rejected,
    #[error("selected channel server returned an invalid response")]
    InvalidResponse,
    #[error("selected channel server response is too large")]
    ResponseTooLarge,
    #[error("selected channel product account changed")]
    AccountChanged,
    #[error("selected channel hub authentication is required")]
    AuthenticationRequired,
    #[error("selected channel hub resource was not found")]
    NotFound,
    #[error("selected channel article link is invalid")]
    InvalidArticleLink,
    #[error("selected channel subscription quota was exceeded")]
    SubscriptionQuotaExceeded,
    #[error("selected channel idempotency key conflicts with another intent")]
    IdempotencyConflict,
    #[error("selected channel subscription queue is paused")]
    QueuePaused(Option<u16>),
    #[error("selected channel subscription device is unavailable")]
    DeviceUnavailable(Option<u16>),
    #[error("selected channel source identity is conflicted")]
    SourceIdentityConflict,
    #[error("selected channel hub rate limit was exceeded")]
    RateLimited(Option<u16>),
}

#[cfg(test)]
mod tests {
    use super::{
        SourceStateWire, SourceWire, SubscriptionItem, WechatServerClient, production_avatar_url,
        production_feed_url, validate_source,
    };

    #[test]
    fn production_feed_urls_use_the_current_hub_while_preserving_exported_slugs() {
        assert_eq!(
            production_feed_url("MjM5NzAwMzU0MA=="),
            "https://hz.wisetokenai.com/wechat-hub/feeds/wx-e872b2abf8e9b58a.xml"
        );
        assert_eq!(
            production_feed_url("Mzg5MzEyNzEwNQ=="),
            "https://hz.wisetokenai.com/wechat-hub/feeds/cailianshe.xml"
        );
        assert_eq!(
            production_feed_url("MzA3MzI4MjgzMw=="),
            "https://hz.wisetokenai.com/wechat-hub/feeds/ji-qi-zhi-xin.xml"
        );
    }

    #[test]
    fn production_avatar_urls_share_the_feed_slug() {
        assert_eq!(
            production_avatar_url("MjM5NzAwMzU0MA=="),
            "https://hz.wisetokenai.com/wechat-hub/avatars/wx-e872b2abf8e9b58a.png"
        );
        assert_eq!(
            production_avatar_url("Mzg5MzEyNzEwNQ=="),
            "https://hz.wisetokenai.com/wechat-hub/avatars/cailianshe.png"
        );
    }

    #[test]
    fn hub_source_debug_redacts_the_private_feed_url() {
        let client = WechatServerClient::new("https://feeds.example.invalid").unwrap();
        let source = validate_source(
            SourceWire {
                source_id: "wxs_abcdefghijklmnop".to_owned(),
                display_name: "测试公众号".to_owned(),
                state: SourceStateWire::Active,
                feed_url: "https://feeds.example.invalid/feeds/private/secret.xml".to_owned(),
            },
            client.hub_feed_origin(),
        )
        .unwrap();

        let debug = format!("{source:?}");
        assert!(debug.contains("[REDACTED]"));
        assert!(!debug.contains("secret.xml"));
    }

    #[test]
    fn production_catalog_replaces_preset_discovery_urls() {
        let client = WechatServerClient::new("https://hz.wisetokenai.com/wechat-hub").unwrap();
        let account = client
            .validate_account(SubscriptionItem {
                fakeid: "MjM5NzAwMzU0MA==".to_owned(),
                nickname: "华尔街见闻".to_owned(),
                alias: String::new(),
                head_img: String::new(),
                category_id: Some(1),
                category_name: Some("宏观财经".to_owned()),
                rss_url: "https://hz.wisetokenai.com/wechat-hub/api/rss/MjM5NzAwMzU0MA=="
                    .to_owned(),
            })
            .unwrap();

        assert_eq!(
            account.discovery_url,
            "https://hz.wisetokenai.com/wechat-hub/feeds/wx-e872b2abf8e9b58a.xml"
        );
        assert_eq!(
            account.avatar_url,
            "https://hz.wisetokenai.com/wechat-hub/avatars/wx-e872b2abf8e9b58a.png"
        );
    }

    #[test]
    fn production_catalog_keeps_user_added_discovery_urls() {
        let client = WechatServerClient::new("https://hz.wisetokenai.com/wechat-hub").unwrap();
        let original =
            "https://hz.wisetokenai.com/wechat-hub/api/rss/user-added-account".to_owned();
        let account = client
            .validate_account(SubscriptionItem {
                fakeid: "user-added-account".to_owned(),
                nickname: "用户新增公众号".to_owned(),
                alias: String::new(),
                head_img: String::new(),
                category_id: Some(-1),
                category_name: Some("用户新增".to_owned()),
                rss_url: original.clone(),
            })
            .unwrap();

        assert_eq!(account.discovery_url, original);
    }
}

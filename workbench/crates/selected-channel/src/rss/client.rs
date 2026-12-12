use std::collections::HashSet;
use std::time::Duration;

use reqwest::redirect::Policy;
use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::parser::parse_rss_feed;
use super::{
    RssError, RssFeedFailure, RssFeedFetch, RssHttpValidators, RssRegistry, RssRegistrySource,
    RssSourceGroup,
};

const REGISTRY_MAX_BYTES: usize = 4 * 1024 * 1024;
const REGISTRY_MAX_SOURCES: usize = 10_000;
const REGISTRY_TEXT_MAX_CHARS: usize = 500;
const REGISTRY_URL_MAX_BYTES: usize = 8_192;
const FEED_CODE_MAX_BYTES: usize = 512;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const FEED_MAX_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct RssHubClient {
    trusted_base_url: reqwest::Url,
    registry_url: reqwest::Url,
    client: reqwest::Client,
}

impl RssHubClient {
    pub fn new(base_url: &str) -> Result<Self, RssError> {
        if has_unsafe_url_path(base_url) {
            return Err(RssError::InvalidConfiguration);
        }
        let mut trusted_base_url =
            reqwest::Url::parse(base_url).map_err(|_| RssError::InvalidConfiguration)?;
        if !is_allowed_transport(&trusted_base_url)
            || !trusted_base_url.username().is_empty()
            || trusted_base_url.password().is_some()
            || trusted_base_url.query().is_some()
            || trusted_base_url.fragment().is_some()
        {
            return Err(RssError::InvalidConfiguration);
        }
        if !trusted_base_url.path().ends_with('/') {
            let path = format!("{}/", trusted_base_url.path());
            trusted_base_url.set_path(&path);
        }
        let base_path = trusted_base_url.path().trim_end_matches('/');
        if base_path.is_empty() {
            return Err(RssError::InvalidConfiguration);
        }
        let mut registry_url = trusted_base_url.clone();
        registry_url.set_path(&format!("{base_path}-urls.json"));
        let client = reqwest::Client::builder()
            .connect_timeout(REQUEST_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .redirect(Policy::none())
            .build()
            .map_err(|_| RssError::InvalidConfiguration)?;
        Ok(Self {
            trusted_base_url,
            registry_url,
            client,
        })
    }

    pub async fn registry(&self) -> Result<RssRegistry, RssError> {
        let response = self
            .client
            .get(self.registry_url.clone())
            .send()
            .await
            .map_err(|_| RssError::RegistryTransport)?;
        if !response.status().is_success() {
            return Err(RssError::RegistryTransport);
        }
        let body = read_registry_body(response).await?;
        let entries: Vec<RegistryEntry> =
            serde_json::from_slice(&body).map_err(|_| RssError::InvalidRegistry)?;
        if entries.len() > REGISTRY_MAX_SOURCES {
            return Err(RssError::InvalidRegistry);
        }

        let mut paths = HashSet::with_capacity(entries.len());
        let mut sources = Vec::with_capacity(entries.len());
        for (sort_order, entry) in entries.into_iter().enumerate() {
            let name = validate_required_text(entry.name)?;
            let category = validate_required_text(entry.category)?;
            if entry.url.len() > REGISTRY_URL_MAX_BYTES {
                return Err(RssError::InvalidRegistry);
            }
            let feed_url =
                reqwest::Url::parse(&entry.url).map_err(|_| RssError::InvalidRegistry)?;
            validate_feed_url(&self.trusted_base_url, &feed_url)?;
            if !paths.insert(feed_url.path().to_owned()) {
                return Err(RssError::InvalidRegistry);
            }
            sources.push(RssRegistrySource {
                source_id: source_id_from_url(&self.trusted_base_url, &feed_url),
                name,
                category,
                source_group: entry.source_group,
                sort_order: sort_order as i64,
                feed_url,
            });
        }
        Ok(RssRegistry { sources })
    }

    pub async fn feed(
        &self,
        source: &RssRegistrySource,
        validators: &RssHttpValidators,
    ) -> Result<RssFeedFetch, RssFeedFailure> {
        validate_feed_url(&self.trusted_base_url, &source.feed_url)
            .map_err(|_| feed_failure("feed_invalid_source", None, true))?;
        let mut url = source.feed_url.clone();
        let query = url
            .query_pairs()
            .filter(|(name, _)| name != "limit")
            .map(|(name, value)| (name.into_owned(), value.into_owned()))
            .collect::<Vec<_>>();
        url.query_pairs_mut()
            .clear()
            .extend_pairs(query)
            .append_pair("limit", "100");

        let mut request = self.client.get(url);
        if let Some(etag) = validators.etag.as_deref() {
            request = request.header(reqwest::header::IF_NONE_MATCH, etag);
        } else if let Some(last_modified) = validators.last_modified.as_deref() {
            request = request.header(reqwest::header::IF_MODIFIED_SINCE, last_modified);
        }
        let mut response = request
            .send()
            .await
            .map_err(|_| feed_failure("feed_transport", None, false))?;
        let response_validators = response_validators(response.headers());
        if response.status() == reqwest::StatusCode::NOT_MODIFIED {
            return Ok(RssFeedFetch::NotModified {
                validators: RssHttpValidators {
                    etag: response_validators.etag.or_else(|| validators.etag.clone()),
                    last_modified: response_validators
                        .last_modified
                        .or_else(|| validators.last_modified.clone()),
                },
            });
        }
        let status = response.status();
        if status.is_redirection() {
            return Err(feed_failure("http_redirect", None, false));
        }
        match status {
            reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN => {
                return Err(feed_failure("feed_auth", None, true));
            }
            reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::GONE => {
                return Err(feed_failure("feed_not_found", None, true));
            }
            reqwest::StatusCode::TOO_MANY_REQUESTS | reqwest::StatusCode::SERVICE_UNAVAILABLE => {
                return Err(feed_failure(
                    "feed_retry_after",
                    retry_after_ms(response.headers()),
                    false,
                ));
            }
            _ if !status.is_success() => {
                return Err(feed_failure("feed_http", None, false));
            }
            _ => {}
        }
        if !valid_xml_content_type(response.headers()) {
            return Err(feed_failure("feed_invalid", None, false));
        }
        if response
            .content_length()
            .is_some_and(|length| length > FEED_MAX_BYTES as u64)
        {
            return Err(feed_failure("feed_too_large", None, false));
        }
        let mut body = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| feed_failure("feed_transport", None, false))?
        {
            if body.len().saturating_add(chunk.len()) > FEED_MAX_BYTES {
                return Err(feed_failure("feed_too_large", None, false));
            }
            body.extend_from_slice(&chunk);
        }
        let items = parse_rss_feed(&body).map_err(|_| feed_failure("feed_invalid", None, false))?;
        Ok(RssFeedFetch::Updated {
            validators: response_validators,
            items,
        })
    }
}

#[derive(Deserialize)]
struct RegistryEntry {
    name: String,
    category: String,
    source_group: RssSourceGroup,
    url: String,
}

async fn read_registry_body(mut response: reqwest::Response) -> Result<Vec<u8>, RssError> {
    if response
        .content_length()
        .is_some_and(|length| length > REGISTRY_MAX_BYTES as u64)
    {
        return Err(RssError::ResponseTooLarge);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| RssError::RegistryTransport)?
    {
        if body.len().saturating_add(chunk.len()) > REGISTRY_MAX_BYTES {
            return Err(RssError::ResponseTooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

fn validate_required_text(value: String) -> Result<String, RssError> {
    let value = value.trim();
    if value.is_empty() || value.contains('\0') || value.chars().count() > REGISTRY_TEXT_MAX_CHARS {
        return Err(RssError::InvalidRegistry);
    }
    Ok(value.to_owned())
}

fn validate_feed_url(
    trusted_base_url: &reqwest::Url,
    feed_url: &reqwest::Url,
) -> Result<(), RssError> {
    if !is_allowed_transport(feed_url)
        || !feed_url.username().is_empty()
        || feed_url.password().is_some()
        || feed_url.fragment().is_some()
        || !same_origin(trusted_base_url, feed_url)
        || feed_url
            .path()
            .strip_prefix(trusted_base_url.path())
            .is_none_or(|suffix| suffix.is_empty())
    {
        return Err(RssError::InvalidRegistry);
    }
    if feed_url.query().is_none() {
        return Err(RssError::InvalidRegistry);
    }
    let pairs = feed_url.query_pairs().collect::<Vec<_>>();
    if pairs.len() != 1
        || pairs[0].0 != "code"
        || pairs[0].1.is_empty()
        || pairs[0].1.len() > FEED_CODE_MAX_BYTES
    {
        return Err(RssError::InvalidRegistry);
    }
    Ok(())
}

fn is_allowed_transport(url: &reqwest::Url) -> bool {
    url.scheme() == "https"
        || (url.scheme() == "http"
            && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "::1")))
}

fn same_origin(left: &reqwest::Url, right: &reqwest::Url) -> bool {
    left.scheme() == right.scheme()
        && left.host_str() == right.host_str()
        && left.port_or_known_default() == right.port_or_known_default()
}

fn source_id_from_url(trusted_base_url: &reqwest::Url, feed_url: &reqwest::Url) -> String {
    let suffix = feed_url
        .path()
        .strip_prefix(trusted_base_url.path())
        .expect("validated feed URL uses the configured service prefix");
    let legacy_path = format!("/rsshub-v2/{suffix}");
    hex::encode(Sha256::digest(legacy_path.as_bytes()))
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
    path.split(['/', '\\']).any(|segment| {
        let lower = segment.to_ascii_lowercase();
        let decoded_dots = lower.replace("%2e", ".");
        matches!(decoded_dots.as_str(), "." | "..")
            || lower.contains("%2f")
            || lower.contains("%5c")
    })
}

fn response_validators(headers: &reqwest::header::HeaderMap) -> RssHttpValidators {
    let value = |name| {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned)
    };
    RssHttpValidators {
        etag: value(reqwest::header::ETAG),
        last_modified: value(reqwest::header::LAST_MODIFIED),
    }
}

fn valid_xml_content_type(headers: &reqwest::header::HeaderMap) -> bool {
    headers
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .map(str::trim)
        .is_some_and(|value| {
            value.eq_ignore_ascii_case("application/rss+xml")
                || value.eq_ignore_ascii_case("application/xml")
                || value.eq_ignore_ascii_case("text/xml")
        })
}

fn retry_after_ms(headers: &reqwest::header::HeaderMap) -> Option<i64> {
    let value = headers
        .get(reqwest::header::RETRY_AFTER)?
        .to_str()
        .ok()?
        .trim();
    if let Ok(seconds) = value.parse::<u64>() {
        return i64::try_from(seconds.saturating_mul(1_000)).ok();
    }
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .and_then(|duration| i64::try_from(duration.as_millis()).ok())?;
    chrono::DateTime::parse_from_rfc2822(value)
        .ok()
        .map(|date| date.timestamp_millis().saturating_sub(now_ms).max(0))
}

fn feed_failure(
    code: &'static str,
    retry_after_ms: Option<i64>,
    refresh_registry: bool,
) -> RssFeedFailure {
    RssFeedFailure {
        code,
        retry_after_ms,
        refresh_registry,
    }
}

#[cfg(test)]
mod tests;

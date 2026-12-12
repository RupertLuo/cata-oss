use std::collections::HashSet;
use std::time::{Duration, Instant};

use reqwest::StatusCode;

use crate::wechat::{
    Continuity, FEED_MAX_BYTES, FeedCommit, FeedError, FeedHttpState, FeedItem, FeedSyncOutcome,
    FeedSyncState, WechatFeedSource, discovery_request_url, parse_native_feed,
};

const NORMAL_POLL_MS: i64 = 30 * 60 * 1_000;
const ARCHIVE_PAGE_LIMIT: usize = 10;
const ARCHIVE_TIME_LIMIT: Duration = Duration::from_secs(30);
const ARCHIVE_RESUME_DELAY_MS: i64 = 60 * 1_000;

pub async fn synchronize_feed(
    client: &reqwest::Client,
    source: &WechatFeedSource,
    state: &FeedSyncState,
    local_head: Option<&str>,
    now_ms: i64,
    poll_jitter_ms: i64,
) -> Result<FeedSyncOutcome, FeedError> {
    if state.archive_cursor.is_none() && state.cache_until_ms.is_some_and(|until| until > now_ms) {
        return Ok(FeedSyncOutcome::NotModified(http_from_state(state)));
    }
    let current_url = discovery_request_url(&source.discovery_url)?;
    let conditional = state.archive_cursor.is_none().then_some(state);
    let current = fetch_document(client, current_url.clone(), conditional, now_ms).await?;
    let (current, http) = match current {
        FetchResult::NotModified(http) => return Ok(FeedSyncOutcome::NotModified(http)),
        FetchResult::Document(feed, http) => (feed, http),
    };
    let previous_head = state.head_guid.as_deref().or(local_head);
    let new_head = current.items.first().map(|item| item.guid.clone());
    let next_due_at_ms = now_ms
        .saturating_add(NORMAL_POLL_MS.saturating_add(poll_jitter_ms))
        .max(http.cache_until_ms.unwrap_or(now_ms));

    let (items, head_guid, archive_cursor, continuity, next_due_at_ms) = match previous_head {
        None => (
            current.items,
            new_head,
            None,
            Continuity::Complete,
            next_due_at_ms,
        ),
        Some(previous) => {
            if let Some(index) = current.items.iter().position(|item| item.guid == previous) {
                (
                    current.items[..index].to_vec(),
                    new_head,
                    None,
                    state.continuity,
                    next_due_at_ms,
                )
            } else {
                let archive_url = state
                    .archive_cursor
                    .as_deref()
                    .map(|cursor| super::native_feed::resolve_archive_url(&current_url, cursor))
                    .transpose()?
                    .or(current.older_archive_url.clone());
                match follow_archives(client, &current, archive_url, previous, now_ms).await? {
                    ArchiveProgress::Complete(items) => {
                        (items, new_head, None, Continuity::Complete, next_due_at_ms)
                    }
                    ArchiveProgress::Pending { items, next } => (
                        items,
                        Some(previous.to_owned()),
                        Some(next.to_string()),
                        state.continuity,
                        now_ms.saturating_add(ARCHIVE_RESUME_DELAY_MS),
                    ),
                    ArchiveProgress::Unproven(items) => (
                        items,
                        Some(previous.to_owned()),
                        None,
                        Continuity::Unproven,
                        next_due_at_ms,
                    ),
                }
            }
        }
    };
    Ok(FeedSyncOutcome::Updated(FeedCommit {
        account_id: source.account_id.clone(),
        items: deduplicate(items),
        http,
        head_guid,
        archive_cursor,
        continuity,
        next_due_at_ms,
    }))
}

async fn follow_archives(
    client: &reqwest::Client,
    current: &crate::wechat::ParsedFeed,
    archive_url: Option<reqwest::Url>,
    previous: &str,
    now_ms: i64,
) -> Result<ArchiveProgress, FeedError> {
    let mut collected = current.items.clone();
    let mut next = archive_url;
    let mut visited = HashSet::new();
    let started = Instant::now();
    let mut pages = 0_usize;
    while let Some(url) = next {
        if pages >= ARCHIVE_PAGE_LIMIT || started.elapsed() >= ARCHIVE_TIME_LIMIT {
            return Ok(ArchiveProgress::Pending {
                items: collected,
                next: url,
            });
        }
        if !visited.insert(url.to_string()) {
            return Err(FeedError::InvalidFeed);
        }
        let FetchResult::Document(archive, _) = fetch_document(client, url, None, now_ms).await?
        else {
            return Err(FeedError::RequestFailed);
        };
        pages = pages.saturating_add(1);
        if let Some(index) = archive.items.iter().position(|item| item.guid == previous) {
            collected.extend_from_slice(&archive.items[..index]);
            return Ok(ArchiveProgress::Complete(collected));
        }
        collected.extend(archive.items.iter().cloned());
        next = archive.older_archive_url;
    }
    Ok(ArchiveProgress::Unproven(collected))
}

enum ArchiveProgress {
    Complete(Vec<FeedItem>),
    Pending {
        items: Vec<FeedItem>,
        next: reqwest::Url,
    },
    Unproven(Vec<FeedItem>),
}

fn deduplicate(items: Vec<FeedItem>) -> Vec<FeedItem> {
    let mut seen = HashSet::new();
    items
        .into_iter()
        .filter(|item| seen.insert(item.original_url.to_string()))
        .collect()
}

enum FetchResult {
    NotModified(FeedHttpState),
    Document(crate::wechat::ParsedFeed, FeedHttpState),
}

async fn fetch_document(
    client: &reqwest::Client,
    url: reqwest::Url,
    conditional: Option<&FeedSyncState>,
    now_ms: i64,
) -> Result<FetchResult, FeedError> {
    let mut request = client.get(url.clone());
    if let Some(state) = conditional {
        if let Some(etag) = state.etag.as_deref() {
            request = request.header(reqwest::header::IF_NONE_MATCH, etag);
        }
        if let Some(last_modified) = state.last_modified.as_deref() {
            request = request.header(reqwest::header::IF_MODIFIED_SINCE, last_modified);
        }
    }
    let mut response = request
        .send()
        .await
        .map_err(|_| FeedError::HostUnavailable)?;
    let mut http = http_state(response.headers(), now_ms);
    if response.status() == StatusCode::NOT_MODIFIED {
        if let Some(state) = conditional {
            if http.etag.is_none() {
                http.etag.clone_from(&state.etag);
            }
            if http.last_modified.is_none() {
                http.last_modified.clone_from(&state.last_modified);
            }
        }
        return Ok(FetchResult::NotModified(http));
    }
    match response.status() {
        StatusCode::NOT_FOUND => return Err(FeedError::SourceMissing),
        StatusCode::GONE => return Err(FeedError::SourceGone),
        StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE => {
            if let Some(delay_ms) = retry_after_ms(response.headers(), now_ms) {
                return Err(FeedError::RetryAfter(delay_ms));
            }
            return Err(FeedError::RequestFailed);
        }
        _ => {}
    }
    if !response.status().is_success() {
        return Err(FeedError::RequestFailed);
    }
    if response
        .content_length()
        .is_some_and(|length| length > FEED_MAX_BYTES as u64)
    {
        return Err(FeedError::ResponseTooLarge);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| FeedError::RequestFailed)?
    {
        if body.len().saturating_add(chunk.len()) > FEED_MAX_BYTES {
            return Err(FeedError::ResponseTooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(FetchResult::Document(parse_native_feed(&body, &url)?, http))
}

fn http_state(headers: &reqwest::header::HeaderMap, now_ms: i64) -> FeedHttpState {
    let header = |name| {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned)
    };
    FeedHttpState {
        etag: header(reqwest::header::ETAG),
        last_modified: header(reqwest::header::LAST_MODIFIED),
        cache_until_ms: cache_until_ms(headers, now_ms),
    }
}

fn cache_until_ms(headers: &reqwest::header::HeaderMap, now_ms: i64) -> Option<i64> {
    let cache_control = headers
        .get(reqwest::header::CACHE_CONTROL)
        .and_then(|value| value.to_str().ok());
    if cache_control.is_some_and(|value| {
        value.split(',').any(|directive| {
            matches!(
                directive.trim().to_ascii_lowercase().as_str(),
                "no-cache" | "no-store"
            )
        })
    }) {
        return None;
    }
    if let Some(max_age) = cache_control.and_then(parse_max_age) {
        let age = headers
            .get(reqwest::header::AGE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().parse::<u64>().ok())
            .unwrap_or(0);
        let remaining_ms = max_age.saturating_sub(age).saturating_mul(1_000);
        return i64::try_from(remaining_ms)
            .ok()
            .and_then(|value| now_ms.checked_add(value));
    }
    headers
        .get(reqwest::header::EXPIRES)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| chrono::DateTime::parse_from_rfc2822(value).ok())
        .map(|value| value.timestamp_millis())
}

fn parse_max_age(value: &str) -> Option<u64> {
    value.split(',').find_map(|directive| {
        let (name, value) = directive.trim().split_once('=')?;
        name.eq_ignore_ascii_case("max-age")
            .then(|| value.trim_matches('"').parse().ok())?
    })
}

fn retry_after_ms(headers: &reqwest::header::HeaderMap, now_ms: i64) -> Option<i64> {
    let value = headers
        .get(reqwest::header::RETRY_AFTER)?
        .to_str()
        .ok()?
        .trim();
    if let Ok(seconds) = value.parse::<u64>() {
        return i64::try_from(seconds.saturating_mul(1_000)).ok();
    }
    chrono::DateTime::parse_from_rfc2822(value)
        .ok()
        .map(|date| date.timestamp_millis().saturating_sub(now_ms).max(0))
}

fn http_from_state(state: &FeedSyncState) -> FeedHttpState {
    FeedHttpState {
        etag: state.etag.clone(),
        last_modified: state.last_modified.clone(),
        cache_until_ms: state.cache_until_ms,
    }
}

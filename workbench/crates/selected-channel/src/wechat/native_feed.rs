use std::collections::HashSet;
use std::io::Cursor;

use thiserror::Error;

use crate::wechat::{FeedItem, ParsedFeed, WECHAT_RSS_LIMIT, valid_wechat_asset_url};

pub fn discovery_request_url(discovery_url: &str) -> Result<reqwest::Url, FeedError> {
    let mut url = reqwest::Url::parse(discovery_url).map_err(|_| FeedError::InvalidDiscoveryUrl)?;
    let loopback_http =
        url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "::1"));
    if (url.scheme() != "https" && !loopback_http)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(FeedError::InvalidDiscoveryUrl);
    }
    url.query_pairs_mut()
        .clear()
        .append_pair("limit", &WECHAT_RSS_LIMIT.to_string());
    Ok(url)
}

pub fn parse_original_urls(xml: &[u8]) -> Result<Vec<reqwest::Url>, FeedError> {
    let channel = rss::Channel::read_from(Cursor::new(xml)).map_err(|_| FeedError::InvalidFeed)?;
    let mut seen = HashSet::new();
    let mut urls = Vec::new();
    for item in channel.items() {
        let candidate = item.link().or_else(|| item.guid().map(rss::Guid::value));
        let Some(candidate) = candidate else {
            continue;
        };
        let Ok(url) = reqwest::Url::parse(candidate) else {
            continue;
        };
        let Some(mut url) = normalize_wechat_article_url(url) else {
            continue;
        };
        url.set_fragment(None);
        let canonical = url.to_string();
        if seen.insert(canonical) {
            urls.push(url);
        }
    }
    Ok(urls)
}

pub fn parse_native_feed(xml: &[u8], document_url: &reqwest::Url) -> Result<ParsedFeed, FeedError> {
    let channel = rss::Channel::read_from(Cursor::new(xml)).map_err(|_| FeedError::InvalidFeed)?;
    let mut seen = HashSet::new();
    let mut items = Vec::new();
    for item in channel.items() {
        let link = item.link().or_else(|| item.guid().map(rss::Guid::value));
        let Some(link) = link else { continue };
        let Ok(original_url) = reqwest::Url::parse(link) else {
            continue;
        };
        let Some(mut original_url) = normalize_wechat_article_url(original_url) else {
            continue;
        };
        original_url.set_fragment(None);
        if !seen.insert(original_url.to_string()) {
            continue;
        }
        let guid = item
            .guid()
            .map(rss::Guid::value)
            .filter(|value| !value.trim().is_empty() && value.len() <= 4_000)
            .unwrap_or(original_url.as_str())
            .to_owned();
        let published_at_ms = item
            .pub_date()
            .and_then(|value| chrono::DateTime::parse_from_rfc2822(value).ok())
            .map(|value| value.timestamp_millis());
        items.push(FeedItem {
            guid,
            original_url: original_url.clone(),
            title: item.title().unwrap_or_default().trim().to_owned(),
            summary: nonempty(item.description()),
            author_name: item
                .dublin_core_ext()
                .and_then(|extension| extension.creators().first())
                .and_then(|value| nonempty(Some(value))),
            cover_url: feed_cover(item, original_url.as_str()),
            published_at_ms,
        });
    }
    let older_archive_url = extension_link(channel.extensions(), "prev-archive")
        .or_else(|| extension_link(channel.extensions(), "next-archive"))
        .map(|value| resolve_archive_url(document_url, &value))
        .transpose()?;
    Ok(ParsedFeed {
        items,
        older_archive_url,
    })
}

// Feeds use media:content, image enclosures or HTML content as often as
// media:thumbnail. Keep source-owned assets even when the article needs verification.
fn feed_cover(item: &rss::Item, base: &str) -> Option<String> {
    let valid = |value: String| {
        reqwest::Url::parse(&value)
            .ok()
            .filter(valid_wechat_asset_url)
            .map(|u| u.to_string())
    };
    for candidate in [
        extension_attribute(item.extensions(), "media", "thumbnail", "url"),
        extension_attribute(item.extensions(), "media", "content", "url"),
        item.enclosure()
            .filter(|e| e.mime_type().starts_with("image/"))
            .map(|e| e.url().to_owned()),
    ]
    .into_iter()
    .flatten()
    {
        if let Some(url) = valid(candidate) {
            return Some(url);
        }
    }
    for html in [item.content(), item.description()].into_iter().flatten() {
        let bounded: String = html.chars().take(512000).collect();
        let wrapped = format!("<article>{bounded}</article>");
        if let Some(url) = crate::feed_text::article_image(&wrapped, base).and_then(valid) {
            return Some(url);
        }
    }
    None
}

fn nonempty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

fn extension_attribute(
    extensions: &rss::extension::ExtensionMap,
    namespace: &str,
    name: &str,
    attribute: &str,
) -> Option<String> {
    extensions
        .get(namespace)?
        .get(name)?
        .first()?
        .attrs()
        .get(attribute)
        .and_then(|value| nonempty(Some(value)))
}

fn extension_link(extensions: &rss::extension::ExtensionMap, relation: &str) -> Option<String> {
    extensions
        .get("atom")?
        .get("link")?
        .iter()
        .find(|link| {
            link.attrs()
                .get("rel")
                .is_some_and(|value| value == relation)
        })?
        .attrs()
        .get("href")
        .and_then(|value| nonempty(Some(value)))
}

pub(crate) fn resolve_archive_url(
    document_url: &reqwest::Url,
    candidate: &str,
) -> Result<reqwest::Url, FeedError> {
    let url = document_url
        .join(candidate)
        .map_err(|_| FeedError::InvalidFeed)?;
    let document_path = document_url.path().trim_end_matches('/');
    let expected_path = if document_path.ends_with("/archive") {
        document_path.to_owned()
    } else {
        format!("{document_path}/archive")
    };
    if url.scheme() != document_url.scheme()
        || url.host_str() != document_url.host_str()
        || url.port_or_known_default() != document_url.port_or_known_default()
        || url.path() != expected_path
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(FeedError::InvalidFeed);
    }
    Ok(url)
}

pub fn valid_wechat_article_url(url: &reqwest::Url) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some("mp.weixin.qq.com")
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && (url.path() == "/s" || url.path().starts_with("/s/"))
}

fn normalize_wechat_article_url(mut url: reqwest::Url) -> Option<reqwest::Url> {
    if url.scheme() == "http"
        && url.host_str() == Some("mp.weixin.qq.com")
        && url.port_or_known_default() == Some(80)
        && url.username().is_empty()
        && url.password().is_none()
    {
        url.set_scheme("https").ok()?;
        url.set_port(None).ok()?;
    }
    valid_wechat_article_url(&url).then_some(url)
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum FeedError {
    #[error("wechat discovery URL is invalid")]
    InvalidDiscoveryUrl,
    #[error("wechat RSS feed is invalid")]
    InvalidFeed,
    #[error("wechat RSS request failed")]
    RequestFailed,
    #[error("wechat RSS host is unavailable")]
    HostUnavailable,
    #[error("wechat RSS server requested a retry after {0} ms")]
    RetryAfter(i64),
    #[error("wechat RSS source was not found")]
    SourceMissing,
    #[error("wechat RSS source is gone")]
    SourceGone,
    #[error("wechat RSS response is too large")]
    ResponseTooLarge,
}

impl FeedError {
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidDiscoveryUrl | Self::InvalidFeed => "feed_invalid",
            Self::RequestFailed | Self::ResponseTooLarge => "feed_request_failed",
            Self::HostUnavailable => "feed_host_unavailable",
            Self::RetryAfter(_) => "feed_retry_after",
            Self::SourceMissing => "feed_source_missing",
            Self::SourceGone => "feed_source_gone",
        }
    }
}

#[cfg(test)]
mod cover_tests {
    use super::*;
    #[test]
    fn discovers_source_images_in_common_feed_formats() {
        let base = reqwest::Url::parse("https://feed.example/rss").unwrap();
        for field in [
            "<media:content url='https://mmbiz.qpic.cn/a.jpg'/>",
            "<enclosure url='https://mmbiz.qpic.cn/a.jpg' type='image/jpeg' length='20'/>",
            "<content:encoded><![CDATA[<img data-src='https://mmbiz.qpic.cn/a.jpg'>]]></content:encoded>",
            "<description><![CDATA[<img src='https://mmbiz.qpic.cn/a.jpg'>]]></description>",
        ] {
            let xml = format!(
                "<rss version='2.0' xmlns:media='http://search.yahoo.com/mrss/' xmlns:content='http://purl.org/rss/1.0/modules/content/'><channel><title>Feed</title><link>https://feed.example</link><description>Fixture</description><item><title>Article</title><link>https://mp.weixin.qq.com/s/test</link>{field}</item></channel></rss>"
            );
            let feed = parse_native_feed(xml.as_bytes(), &base).unwrap();
            assert_eq!(
                feed.items[0].cover_url.as_deref(),
                Some("https://mmbiz.qpic.cn/a.jpg")
            );
        }
    }
}

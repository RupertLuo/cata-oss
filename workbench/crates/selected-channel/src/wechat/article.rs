use std::future::Future;
use std::pin::Pin;

use chrono::{DateTime, Duration, FixedOffset, NaiveDateTime, TimeZone, Utc};
use reqwest::redirect::Policy;
use scraper::{Html, Selector};
use thiserror::Error;

use crate::wechat::{ARTICLE_READ_TIMEOUT, WechatArticleMetadata};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HttpResource {
    pub body: Vec<u8>,
    pub content_type: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum ArticleTransportError {
    #[error("article request failed")]
    RequestFailed,
    #[error("article response is too large")]
    ResponseTooLarge,
    #[error("article response type is invalid")]
    InvalidContentType,
}

pub trait ArticleTransport: Send + Sync {
    fn fetch(
        &self,
        url: reqwest::Url,
        maximum_bytes: usize,
    ) -> Pin<Box<dyn Future<Output = Result<HttpResource, ArticleTransportError>> + Send>>;
}

#[derive(Clone)]
pub struct ReqwestArticleTransport {
    client: reqwest::Client,
}

impl ReqwestArticleTransport {
    pub fn new() -> Result<Self, ArticleTransportError> {
        let client = reqwest::Client::builder()
            .connect_timeout(ARTICLE_READ_TIMEOUT)
            .timeout(ARTICLE_READ_TIMEOUT)
            .redirect(Policy::none())
            .user_agent(
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) \
                 AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
            )
            .build()
            .map_err(|_| ArticleTransportError::RequestFailed)?;
        Ok(Self { client })
    }
}

impl ArticleTransport for ReqwestArticleTransport {
    fn fetch(
        &self,
        url: reqwest::Url,
        maximum_bytes: usize,
    ) -> Pin<Box<dyn Future<Output = Result<HttpResource, ArticleTransportError>> + Send>> {
        let client = self.client.clone();
        Box::pin(async move {
            let mut response = client
                .get(url)
                .header(reqwest::header::ACCEPT_LANGUAGE, "zh-CN,zh;q=0.9")
                .send()
                .await
                .map_err(|_| ArticleTransportError::RequestFailed)?;
            if !response.status().is_success() {
                return Err(ArticleTransportError::RequestFailed);
            }
            if response
                .content_length()
                .is_some_and(|length| length > maximum_bytes as u64)
            {
                return Err(ArticleTransportError::ResponseTooLarge);
            }
            let content_type = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned);
            let mut body = Vec::new();
            while let Some(chunk) = response
                .chunk()
                .await
                .map_err(|_| ArticleTransportError::RequestFailed)?
            {
                if body.len().saturating_add(chunk.len()) > maximum_bytes {
                    return Err(ArticleTransportError::ResponseTooLarge);
                }
                body.extend_from_slice(&chunk);
            }
            Ok(HttpResource { body, content_type })
        })
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ParsedWechatArticle {
    pub metadata: WechatArticleMetadata,
    pub body_html: String,
    pub assets: Vec<RemoteAsset>,
    pub blocked_asset_urls: Vec<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RemoteAsset {
    pub url: reqwest::Url,
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum ArticleError {
    #[error("wechat article request failed")]
    Transport,
    #[error("wechat article page is unsupported")]
    UnsupportedPage,
    #[error("wechat article content is invalid")]
    InvalidContent,
    #[error("wechat article asset is invalid")]
    InvalidAsset,
    #[error("wechat article filesystem operation failed")]
    Filesystem,
}

impl ArticleError {
    pub fn code(self) -> &'static str {
        match self {
            Self::Transport => "article_request_failed",
            Self::UnsupportedPage | Self::InvalidContent => "article_parse_failed",
            Self::InvalidAsset => "article_asset_failed",
            Self::Filesystem => "article_storage_failed",
        }
    }
}

pub fn parse_wechat_article(html: &str) -> Result<ParsedWechatArticle, ArticleError> {
    let document = Html::parse_document(html);
    let title = meta_content(&document, "meta[property='og:title']")
        .or_else(|| element_text(&document, "#activity-name"))
        .and_then(|value| bounded_value(value, 4_000))
        .ok_or(ArticleError::UnsupportedPage)?;
    let body = document
        .select(&selector("#js_content")?)
        .next()
        .ok_or(ArticleError::UnsupportedPage)?;
    let body_html = body.html();
    let summary = meta_content(&document, "meta[property='og:description']")
        .or_else(|| meta_content(&document, "meta[name='description']"))
        .and_then(|value| bounded_value(value, 16_000));
    let author_name =
        meta_content(&document, "meta[name='author']").and_then(|value| bounded_value(value, 512));
    let cover_url = meta_content(&document, "meta[property='og:image']")
        .and_then(|value| bounded_value(value, 4_000))
        .filter(|value| {
            reqwest::Url::parse(value)
                .ok()
                .as_ref()
                .is_some_and(valid_wechat_asset_url)
        });
    let published_at_ms = script_u64(html, "create_timestamp")
        .and_then(seconds_to_valid_ms)
        .or_else(|| script_u64(html, "create_time").and_then(seconds_to_valid_ms))
        .or_else(|| script_u64(html, "ct").and_then(seconds_to_valid_ms))
        .or_else(|| {
            script_string(html, "create_time", 64).and_then(|value| parse_display_time(&value))
        })
        .or_else(|| {
            meta_content(&document, "meta[property='article:published_time']")
                .and_then(|value| DateTime::parse_from_rfc3339(&value).ok())
                .map(|value| value.timestamp_millis())
                .filter(|value| valid_timestamp_ms(*value))
        });
    let original_published_at_ms =
        script_u64(html, "ori_create_time").and_then(seconds_to_valid_ms);
    let original_label = element_text(&document, "#copyright_logo");
    let is_original = match original_label.as_deref().map(str::trim) {
        Some("原创") => Some(true),
        Some("转载" | "非原创") => Some(false),
        _ => None,
    };
    let image_selector = selector("img")?;
    let mut assets = Vec::new();
    let mut blocked_asset_urls = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for image in body.select(&image_selector) {
        let Some(source) = image
            .value()
            .attr("data-src")
            .or_else(|| image.value().attr("src"))
        else {
            continue;
        };
        match reqwest::Url::parse(source) {
            Ok(url) if valid_wechat_asset_url(&url) => {
                if seen.insert(url.to_string()) {
                    assets.push(RemoteAsset { url });
                }
            }
            _ => blocked_asset_urls.push(source.to_owned()),
        }
    }
    Ok(ParsedWechatArticle {
        metadata: WechatArticleMetadata {
            title,
            summary,
            author_name,
            cover_url,
            published_at_ms,
            original_published_at_ms,
            is_original,
            source_biz: script_string(html, "biz", 512)
                .or_else(|| script_string(html, "__biz", 512)),
            source_mid: script_string(html, "mid", 512),
            source_idx: script_u64(html, "idx").and_then(|value| i64::try_from(value).ok()),
            source_sn: script_string(html, "sn", 512),
            source_nickname: script_string(html, "nickname", 512),
            source_username: script_string(html, "user_name", 512),
            source_alias: script_string(html, "alias", 512),
        },
        body_html,
        assets,
        blocked_asset_urls,
    })
}

pub(crate) fn parse_article_resource(
    resource: HttpResource,
) -> Result<ParsedWechatArticle, ArticleError> {
    if resource.content_type.as_deref().is_some_and(|value| {
        !value
            .split(';')
            .next()
            .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("text/html"))
    }) {
        return Err(ArticleError::InvalidContent);
    }
    let html = String::from_utf8(resource.body).map_err(|_| ArticleError::InvalidContent)?;
    parse_wechat_article(&html)
}

pub fn valid_wechat_asset_url(url: &reqwest::Url) -> bool {
    let allowed_host = url.host_str().is_some_and(|host| {
        host == "qpic.cn"
            || host.ends_with(".qpic.cn")
            || host == "qlogo.cn"
            || host.ends_with(".qlogo.cn")
    });
    url.scheme() == "https"
        && allowed_host
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
}

fn meta_content(document: &Html, query: &str) -> Option<String> {
    document
        .select(&Selector::parse(query).ok()?)
        .next()
        .and_then(|element| element.value().attr("content"))
        .map(str::trim)
        .map(str::to_owned)
}

fn element_text(document: &Html, query: &str) -> Option<String> {
    let value = document
        .select(&Selector::parse(query).ok()?)
        .next()?
        .text()
        .collect::<String>();
    Some(value.trim().to_owned())
}

fn selector(query: &str) -> Result<Selector, ArticleError> {
    Selector::parse(query).map_err(|_| ArticleError::InvalidContent)
}

fn bounded_value(value: String, maximum_bytes: usize) -> Option<String> {
    let value = value.trim();
    (!value.is_empty() && value.len() <= maximum_bytes).then(|| value.to_owned())
}

fn script_u64(html: &str, name: &str) -> Option<u64> {
    for (offset, _) in html.match_indices(name) {
        let Some(value) = script_scalar(html, name, offset, 32) else {
            continue;
        };
        if let Ok(value) = value.parse() {
            return Some(value);
        }
    }
    None
}

fn script_string(html: &str, name: &str, maximum_bytes: usize) -> Option<String> {
    for (offset, _) in html.match_indices(name) {
        if let Some(value) = script_scalar(html, name, offset, maximum_bytes) {
            return Some(value);
        }
    }
    None
}

fn script_scalar(html: &str, name: &str, offset: usize, maximum_bytes: usize) -> Option<String> {
    if !identifier_boundary(html.as_bytes(), offset, name.len()) {
        return None;
    }
    let mut cursor = skip_ascii_whitespace(html.as_bytes(), offset + name.len());
    if !matches!(html.as_bytes().get(cursor), Some(b'=') | Some(b':')) {
        return None;
    }
    cursor = skip_ascii_whitespace(html.as_bytes(), cursor + 1);
    let (value, _) = parse_js_scalar(html, cursor)?;
    bounded_value(value, maximum_bytes)
}

fn identifier_boundary(bytes: &[u8], offset: usize, length: usize) -> bool {
    let identifier = |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$');
    offset
        .checked_sub(1)
        .and_then(|index| bytes.get(index))
        .is_none_or(|byte| !identifier(*byte))
        && bytes
            .get(offset + length)
            .is_none_or(|byte| !identifier(*byte))
}

fn skip_ascii_whitespace(bytes: &[u8], mut cursor: usize) -> usize {
    while bytes
        .get(cursor)
        .is_some_and(|byte| byte.is_ascii_whitespace())
    {
        cursor += 1;
    }
    cursor
}

fn parse_js_scalar(html: &str, cursor: usize) -> Option<(String, usize)> {
    let bytes = html.as_bytes();
    let quote = *bytes.get(cursor)?;
    if quote != b'\'' && quote != b'"' {
        let end = bytes[cursor..]
            .iter()
            .position(|byte| !byte.is_ascii_digit())?
            + cursor;
        return (end > cursor).then(|| (html[cursor..end].to_owned(), end));
    }
    let mut value = String::new();
    let mut index = cursor + 1;
    while let Some(&byte) = bytes.get(index) {
        if byte == quote {
            return Some((value, index + 1));
        }
        if byte == b'\\' {
            index += 1;
            let escaped = *bytes.get(index)?;
            match escaped {
                b'\\' | b'\'' | b'"' | b'/' => value.push(char::from(escaped)),
                b'n' => value.push('\n'),
                b'r' => value.push('\r'),
                b't' => value.push('\t'),
                _ => return None,
            }
            index += 1;
            continue;
        }
        let remaining = html.get(index..)?;
        let character = remaining.chars().next()?;
        value.push(character);
        index += character.len_utf8();
    }
    None
}

fn seconds_to_valid_ms(seconds: u64) -> Option<i64> {
    let seconds = i64::try_from(seconds).ok()?;
    let milliseconds = seconds.checked_mul(1_000)?;
    valid_timestamp_ms(milliseconds).then_some(milliseconds)
}

fn parse_display_time(value: &str) -> Option<i64> {
    let parsed = ["%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M"]
        .into_iter()
        .find_map(|format| NaiveDateTime::parse_from_str(value, format).ok())?;
    let offset = FixedOffset::east_opt(8 * 60 * 60)?;
    let milliseconds = offset
        .from_local_datetime(&parsed)
        .single()?
        .timestamp_millis();
    valid_timestamp_ms(milliseconds).then_some(milliseconds)
}

fn valid_timestamp_ms(value: i64) -> bool {
    let minimum = 946_684_800_000_i64;
    let Some(maximum) = Utc::now()
        .checked_add_signed(Duration::days(366))
        .map(|value| value.timestamp_millis())
    else {
        return false;
    };
    (minimum..=maximum).contains(&value)
}

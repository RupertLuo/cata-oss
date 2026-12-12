use crate::backend::SearchBackend;
use crate::backend::SearchBackendId;
use crate::types::PageContent;
use crate::types::ReadRequest;
use crate::types::SearchCapabilities;
use crate::types::SearchError;
use crate::types::SearchFuture;
use crate::types::SearchQuery;
use crate::types::SearchRequest;
use crate::types::SearchResponse;
use crate::types::SearchResponseLength;
use crate::types::SearchResult;
use bytes::Bytes;
use chrono::Days;
use chrono::NaiveDate;
use chrono::Utc;
use codex_client::HttpTransport;
use codex_client::HttpTransportHandle;
use codex_client::Request;
use codex_client::Response;
use codex_client::TransportError;
use codex_utils_sensitive_string::SensitiveString;
use http::HeaderValue;
use http::Method;
use http::StatusCode;
use serde::Deserialize;
use serde::Serialize;
use std::collections::HashSet;
use std::fmt;
use std::sync::Arc;
use std::time::Duration;
use url::Url;
use zeroize::Zeroizing;

pub const DEEPSEEK_SEARCH_API_BASE_URL: &str = "https://api.deepseek.com";
const SEARCH_PATH: &str = "/v1/tools/search";
const FETCH_PATH: &str = "/v1/tools/fetch";
const MAX_QUERY_CHARS: usize = 128;
const MAX_FETCH_URL_LEN: usize = 8192;
const MAX_INCLUDED_DOMAINS: usize = 20;

#[derive(Clone)]
pub struct DeepSeekSearchBackend {
    transport: HttpTransportHandle,
    base_url_resolver: Arc<dyn Fn() -> String + Send + Sync>,
    id: SearchBackendId,
    timeout: Duration,
}

impl fmt::Debug for DeepSeekSearchBackend {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("DeepSeekSearchBackend")
            .field("id", &self.id)
            .field("timeout", &self.timeout)
            .finish()
    }
}

impl DeepSeekSearchBackend {
    pub fn new(
        transport: HttpTransportHandle,
        base_url: impl Into<String>,
        timeout: Duration,
    ) -> Self {
        let base_url = base_url.into().trim_end_matches('/').to_string();
        Self::new_dynamic(transport, Arc::new(move || base_url.clone()), timeout)
    }

    pub fn new_dynamic(
        transport: HttpTransportHandle,
        base_url_resolver: Arc<dyn Fn() -> String + Send + Sync>,
        timeout: Duration,
    ) -> Self {
        Self {
            transport,
            base_url_resolver,
            id: SearchBackendId::new("deepseek").expect("fixed DeepSeek backend ID is valid"),
            timeout,
        }
    }

    async fn post_json<T: Serialize>(
        &self,
        path: &str,
        body: &T,
        credential: &SensitiveString,
        is_fetch: bool,
    ) -> Result<Response, SearchError> {
        let encoded = serde_json::to_vec(body)
            .map_err(|_| SearchError::invalid_request("Search request encoding failed."))?;
        let mut bearer = Zeroizing::new(String::from("Bearer "));
        bearer.push_str(credential.expose_secret());
        let mut authorization = HeaderValue::from_str(bearer.as_str())
            .map_err(|_| SearchError::credential_rejected())?;
        authorization.set_sensitive(true);
        let url = resolve_tools_url(&(self.base_url_resolver)(), path);
        let mut request = Request::new(Method::POST, url).with_raw_body(Bytes::from(encoded));
        request.timeout = Some(self.timeout);
        request.headers.insert(
            http::header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        request.headers.insert(
            http::header::ACCEPT,
            HeaderValue::from_static("application/json"),
        );
        request
            .headers
            .insert(http::header::AUTHORIZATION, authorization);
        let response = self
            .transport
            .execute(request)
            .await
            .map_err(|error| map_transport_error(error, is_fetch))?;
        if response.status.is_success() {
            Ok(response)
        } else {
            Err(map_http_status(response.status, is_fetch))
        }
    }
}

impl SearchBackend for DeepSeekSearchBackend {
    fn id(&self) -> &SearchBackendId {
        &self.id
    }

    fn capabilities(&self) -> SearchCapabilities {
        SearchCapabilities {
            supports_domains: true,
            supports_recency: true,
            scopes: vec!["webpage".to_string()],
            max_queries: 4,
            max_results: 6,
            max_parallel_requests: 4,
        }
    }

    fn search<'a>(
        &'a self,
        credential: &'a SensitiveString,
        request: SearchRequest,
    ) -> SearchFuture<'a, SearchResponse> {
        Box::pin(async move {
            if request.queries.is_empty() {
                return Err(SearchError::invalid_request(
                    "At least one search query is required.",
                ));
            }
            if request.queries.len() > self.capabilities().max_queries {
                return Err(SearchError::invalid_request(
                    "Too many search queries were requested.",
                ));
            }
            let count = result_limit(request.response_length);
            let max_snippet_chars = snippet_char_limit(request.response_length);
            let today = Utc::now().date_naive();
            let mut payloads = Vec::with_capacity(request.queries.len());
            for query in request.queries {
                let scope = query.scope.as_deref().unwrap_or("webpage");
                if scope != "webpage" {
                    return Err(SearchError::invalid_request(
                        "DeepSeek search currently supports webpage search only.",
                    ));
                }
                payloads.push(build_search_payload(query, count, today)?);
            }
            let mut seen_urls = HashSet::new();
            let mut results = Vec::new();
            for payload in payloads {
                let response = self
                    .post_json(SEARCH_PATH, &payload, credential, false)
                    .await?;
                for result in decode_search_response(&response.body, max_snippet_chars)?.results {
                    if seen_urls.insert(result.url.clone()) {
                        results.push(result);
                    }
                }
            }
            Ok(SearchResponse { results })
        })
    }

    fn read<'a>(
        &'a self,
        credential: &'a SensitiveString,
        request: ReadRequest,
    ) -> SearchFuture<'a, PageContent> {
        Box::pin(async move {
            validate_fetch_url(&request.url)?;
            let response = self
                .post_json(
                    FETCH_PATH,
                    &DeepSeekFetchPayload { url: &request.url },
                    credential,
                    true,
                )
                .await?;
            decode_fetch_response(&request.url, &response.body)
        })
    }
}

#[derive(Debug, Serialize)]
struct DeepSeekSearchPayload {
    query: String,
    count: usize,
    need_content: bool,
}

#[derive(Debug, Serialize)]
struct DeepSeekFetchPayload<'a> {
    url: &'a str,
}

#[derive(Debug, Deserialize)]
struct DeepSeekSearchSuccess {
    results: Vec<DeepSeekSearchResult>,
}

#[derive(Debug, Deserialize)]
struct DeepSeekSearchResult {
    title: String,
    url: String,
    #[serde(default)]
    snippet: String,
    #[serde(default)]
    summary: String,
}

#[derive(Debug, Deserialize)]
struct DeepSeekFetchSuccess {
    #[serde(default)]
    title: String,
    #[serde(default)]
    content: String,
}

fn resolve_tools_url(base_url: &str, path: &str) -> String {
    let base = base_url.trim_end_matches('/');
    if let Some(stripped) = path.strip_prefix("/v1/")
        && base.ends_with("/v1")
    {
        format!("{base}/{stripped}")
    } else {
        format!("{base}{path}")
    }
}

fn result_limit(response_length: SearchResponseLength) -> usize {
    match response_length {
        SearchResponseLength::Short => 3,
        SearchResponseLength::Medium => 5,
        SearchResponseLength::Long => 6,
    }
}

fn snippet_char_limit(response_length: SearchResponseLength) -> usize {
    match response_length {
        SearchResponseLength::Short => 240,
        SearchResponseLength::Medium => 360,
        SearchResponseLength::Long => 480,
    }
}

fn normalize_domain(domain: &str) -> Result<String, SearchError> {
    let trimmed = domain.trim();
    if trimmed.is_empty() {
        return Err(SearchError::invalid_request(
            "Domain filters cannot be empty.",
        ));
    }
    let cleaned = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .unwrap_or(trimmed)
        .trim_end_matches('/');
    if cleaned.is_empty() || cleaned.chars().any(char::is_whitespace) {
        return Err(SearchError::invalid_request(
            "Domain filters must be valid hostnames.",
        ));
    }
    Ok(cleaned.to_string())
}

fn build_search_payload(
    mut query: SearchQuery,
    count: usize,
    today: NaiveDate,
) -> Result<DeepSeekSearchPayload, SearchError> {
    let base_query = query.q.trim().to_string();
    if base_query.is_empty() {
        return Err(SearchError::invalid_request(
            "Search query cannot be empty.",
        ));
    }

    let mut operators = Vec::new();
    if let Some(domains) = query.domains.take() {
        if domains.is_empty() {
            return Err(SearchError::invalid_request(
                "At least one domain is required when domain filtering is used.",
            ));
        }
        if domains.len() > MAX_INCLUDED_DOMAINS {
            return Err(SearchError::invalid_request(
                "Too many domain filters were requested.",
            ));
        }
        let site_clauses = domains
            .into_iter()
            .map(|domain| Ok(format!("site:{}", normalize_domain(&domain)?)))
            .collect::<Result<Vec<_>, SearchError>>()?;
        operators.push(site_clauses.join(" OR "));
    }

    if let Some(days) = query.recency {
        let after_date = start_date_for_recency(days, today)?;
        operators.push(format!("after:{after_date}"));
    }

    let final_query = assemble_bounded_query(&base_query, &operators);
    Ok(DeepSeekSearchPayload {
        query: final_query,
        count,
        need_content: false,
    })
}

fn assemble_bounded_query(base_query: &str, operators: &[String]) -> String {
    if operators.is_empty() {
        return truncate_chars(base_query, MAX_QUERY_CHARS);
    }
    let suffix = operators.join(" ");
    let combined = format!("{base_query} {suffix}");
    if combined.chars().count() <= MAX_QUERY_CHARS {
        return combined;
    }
    let suffix_chars = suffix.chars().count();
    if suffix_chars + 2 <= MAX_QUERY_CHARS {
        let base_budget = MAX_QUERY_CHARS - 1 - suffix_chars;
        let truncated_base = truncate_chars(base_query, base_budget);
        if !truncated_base.is_empty() {
            return format!("{truncated_base} {suffix}");
        }
    }
    truncate_chars(&combined, MAX_QUERY_CHARS)
}

fn truncate_chars(value: &str, max_chars: usize) -> String {
    value
        .chars()
        .take(max_chars)
        .collect::<String>()
        .trim()
        .to_string()
}

fn start_date_for_recency(days: u64, today: NaiveDate) -> Result<String, SearchError> {
    if days == 0 {
        return Err(SearchError::invalid_request(
            "Recency must be at least one day.",
        ));
    }
    today
        .checked_sub_days(Days::new(days))
        .map(|date| date.to_string())
        .ok_or_else(|| SearchError::invalid_request("Recency is outside the supported date range."))
}

fn decode_search_response(
    body: &[u8],
    max_snippet_chars: usize,
) -> Result<SearchResponse, SearchError> {
    let response: DeepSeekSearchSuccess = serde_json::from_slice(body).map_err(|_| {
        SearchError::invalid_response("DeepSeek returned an invalid search response.")
    })?;
    let mut results = Vec::with_capacity(response.results.len());
    for result in response.results {
        validate_response_url(&result.url)?;
        let snippet = select_and_bound_snippet(result.snippet, result.summary, max_snippet_chars);
        results.push(SearchResult {
            title: result.title,
            url: result.url,
            snippet,
        });
    }
    Ok(SearchResponse { results })
}

fn select_and_bound_snippet(
    snippet: String,
    summary: String,
    max_chars: usize,
) -> Option<String> {
    let chosen = [snippet, summary]
        .into_iter()
        .map(|text| text.trim().to_string())
        .find(|text| !text.is_empty())?;
    if chosen.chars().count() <= max_chars {
        return Some(chosen);
    }
    let keep = max_chars.saturating_sub(3);
    let truncated = chosen.chars().take(keep).collect::<String>();
    Some(format!("{}...", truncated.trim_end()))
}

fn decode_fetch_response(requested_url: &str, body: &[u8]) -> Result<PageContent, SearchError> {
    let response: DeepSeekFetchSuccess = serde_json::from_slice(body).map_err(|_| {
        SearchError::invalid_response("DeepSeek returned an invalid fetch response.")
    })?;
    if response.content.trim().is_empty() {
        return Err(SearchError::page_extract_failed());
    }
    Ok(PageContent {
        url: requested_url.to_string(),
        title: Some(response.title).filter(|title| !title.trim().is_empty()),
        markdown: response.content,
    })
}

fn validate_response_url(value: &str) -> Result<(), SearchError> {
    let url = Url::parse(value)
        .map_err(|_| SearchError::invalid_response("DeepSeek returned an invalid result URL."))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(SearchError::invalid_response(
            "DeepSeek returned an unsupported result URL.",
        ));
    }
    Ok(())
}

fn validate_fetch_url(value: &str) -> Result<(), SearchError> {
    if value.len() > MAX_FETCH_URL_LEN {
        return Err(SearchError::invalid_request(
            "URL exceeds the maximum supported length.",
        ));
    }
    let url = Url::parse(value).map_err(|_| SearchError::invalid_request("Invalid URL."))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(SearchError::invalid_request(
            "Only HTTP(S) URLs can be opened.",
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(SearchError::invalid_request(
            "URLs with embedded credentials cannot be opened.",
        ));
    }
    Ok(())
}

fn map_transport_error(error: TransportError, is_fetch: bool) -> SearchError {
    match error {
        TransportError::Http { status, .. } => map_http_status(status, is_fetch),
        TransportError::RetryLimit => SearchError::rate_limited(),
        TransportError::Timeout => SearchError::timeout(),
        TransportError::Network(_)
        | TransportError::Connection(_)
        | TransportError::Build(_) => SearchError::backend_unavailable(),
    }
}

fn map_http_status(status: StatusCode, is_fetch: bool) -> SearchError {
    match status {
        StatusCode::UNAUTHORIZED => SearchError::credential_rejected(),
        StatusCode::PAYMENT_REQUIRED => SearchError::quota_exceeded(),
        StatusCode::FORBIDDEN | StatusCode::NOT_FOUND if is_fetch => {
            SearchError::page_extract_failed()
        }
        StatusCode::FORBIDDEN => SearchError::credential_rejected(),
        StatusCode::BAD_REQUEST | StatusCode::PAYLOAD_TOO_LARGE => {
            SearchError::invalid_request("DeepSeek search rejected the request parameters.")
        }
        StatusCode::REQUEST_TIMEOUT | StatusCode::GATEWAY_TIMEOUT => SearchError::timeout(),
        StatusCode::TOO_MANY_REQUESTS => SearchError::rate_limited(),
        _ => SearchError::backend_unavailable(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use codex_client::RequestBody;
    use http::HeaderMap;
    use serde_json::Value;
    use std::sync::Arc;
    use std::sync::Mutex;

    fn recording_transport(
        responses: Vec<Result<Response, TransportError>>,
    ) -> (
        HttpTransportHandle,
        Arc<Mutex<Vec<(Method, String, HeaderMap, Vec<u8>)>>>,
    ) {
        let responses = Arc::new(Mutex::new(responses));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let responses_for_exec = Arc::clone(&responses);
        let requests_for_exec = Arc::clone(&requests);
        let handle = HttpTransportHandle::new(
            move |request: Request| {
                let responses = Arc::clone(&responses_for_exec);
                let requests = Arc::clone(&requests_for_exec);
                async move {
                    let body = match request.body {
                        Some(RequestBody::Raw(bytes)) => bytes.to_vec(),
                        Some(RequestBody::Json(value)) => serde_json::to_vec(&value).unwrap(),
                        _ => Vec::new(),
                    };
                    requests
                        .lock()
                        .unwrap()
                        .push((request.method, request.url, request.headers, body));
                    responses.lock().unwrap().remove(0)
                }
            },
            |_request| async { Err(TransportError::Build("stream unused".to_string())) },
        );
        (handle, requests)
    }

    fn ok_json(body: Value) -> Result<Response, TransportError> {
        Ok(Response {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            body: Bytes::from(serde_json::to_vec(&body).unwrap()),
        })
    }

    #[tokio::test]
    async fn search_calls_deepseek_tools_search_prefers_concise_snippet_bounds_length_and_deduplicates_urls() {
        let huge_summary = "深度分析半导体行业周期与国产替代趋势。".repeat(40);
        let (transport, recorded) = recording_transport(vec![
            ok_json(serde_json::json!({
                "results": [
                    {
                        "title": "DeepSeek Docs",
                        "url": "https://api-docs.deepseek.com/zh-cn/guides/search/",
                        "snippet": "concise search snippet",
                        "summary": huge_summary
                    },
                    {
                        "title": "Fallback Summary",
                        "url": "https://www.deepseek.com/",
                        "snippet": "",
                        "summary": huge_summary
                    }
                ]
            })),
            ok_json(serde_json::json!({
                "results": [
                    {
                        "title": "DeepSeek Docs Duplicate",
                        "url": "https://api-docs.deepseek.com/zh-cn/guides/search/",
                        "snippet": "duplicate should be dropped",
                        "summary": ""
                    },
                    {
                        "title": "Unique Second Query Result",
                        "url": "https://platform.deepseek.com/",
                        "snippet": "second query snippet",
                        "summary": ""
                    }
                ]
            })),
        ]);
        let backend = DeepSeekSearchBackend::new(
            transport,
            "https://api.deepseek.test/",
            Duration::from_secs(10),
        );

        let response = backend
            .search(
                &SensitiveString::new("sk-test-secret".to_string()),
                SearchRequest {
                    queries: vec![
                        SearchQuery {
                            q: "DeepSeek search".to_string(),
                            domains: Some(vec![
                                "https://api-docs.deepseek.com/".to_string(),
                                "deepseek.com".to_string(),
                            ]),
                            recency: Some(7),
                            scope: None,
                        },
                        SearchQuery {
                            q: "DeepSeek platform".to_string(),
                            domains: None,
                            recency: None,
                            scope: None,
                        },
                    ],
                    response_length: SearchResponseLength::Short,
                },
            )
            .await
            .expect("search should succeed");

        assert_eq!(response.results.len(), 3);
        assert_eq!(
            response.results[0].snippet.as_deref(),
            Some("concise search snippet")
        );
        let fallback_snippet = response.results[1]
            .snippet
            .as_deref()
            .expect("fallback summary should produce snippet");
        assert!(fallback_snippet.ends_with("..."));
        assert!(fallback_snippet.chars().count() <= snippet_char_limit(SearchResponseLength::Short));
        assert_eq!(
            response.results[2].url,
            "https://platform.deepseek.com/"
        );
        assert_eq!(
            response.results[2].snippet.as_deref(),
            Some("second query snippet")
        );

        let requests = std::mem::take(&mut *recorded.lock().unwrap());
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0].0, Method::POST);
        assert_eq!(requests[0].1, "https://api.deepseek.test/v1/tools/search");
        assert_eq!(
            requests[0].2.get(http::header::AUTHORIZATION).unwrap(),
            "Bearer sk-test-secret"
        );
        let payload: Value = serde_json::from_slice(&requests[0].3).unwrap();
        assert_eq!(payload["count"], 3);
        assert_eq!(payload["need_content"], false);
        let query = payload["query"].as_str().unwrap();
        assert!(query.starts_with("DeepSeek search site:api-docs.deepseek.com OR site:deepseek.com after:"));
    }

    #[test]
    fn resolve_tools_url_avoids_duplicate_v1_prefix() {
        assert_eq!(
            resolve_tools_url("https://api.deepseek.com", "/v1/tools/search"),
            "https://api.deepseek.com/v1/tools/search"
        );
        assert_eq!(
            resolve_tools_url("https://proxy.example.com/v1/", "/v1/tools/search"),
            "https://proxy.example.com/v1/tools/search"
        );
        assert_eq!(
            resolve_tools_url("https://proxy.example.com/deepseek", "/v1/tools/fetch"),
            "https://proxy.example.com/deepseek/v1/tools/fetch"
        );
    }

    #[test]
    fn long_chinese_query_is_bounded_to_128_unicode_chars_preserving_operators() {
        let base = "深度求索".repeat(40);
        let payload = build_search_payload(
            SearchQuery {
                q: base,
                domains: Some(vec!["deepseek.com".to_string()]),
                recency: Some(30),
                scope: None,
            },
            5,
            NaiveDate::from_ymd_opt(2026, 12, 9).unwrap(),
        )
        .expect("payload should build");

        assert!(payload.query.chars().count() <= MAX_QUERY_CHARS);
        assert!(payload.query.ends_with("site:deepseek.com after:2026-11-09"));
    }

    #[tokio::test]
    async fn read_calls_deepseek_tools_fetch_and_maps_403_404_to_page_extract_failed() {
        let (transport, _recorded) = recording_transport(vec![
            ok_json(serde_json::json!({
                "title": "DeepSeek",
                "content": "# DeepSeek\n\nOfficial website."
            })),
            Ok(Response {
                status: StatusCode::FORBIDDEN,
                headers: HeaderMap::new(),
                body: Bytes::new(),
            }),
            Ok(Response {
                status: StatusCode::NOT_FOUND,
                headers: HeaderMap::new(),
                body: Bytes::new(),
            }),
            Ok(Response {
                status: StatusCode::PAYMENT_REQUIRED,
                headers: HeaderMap::new(),
                body: Bytes::new(),
            }),
        ]);
        let backend = DeepSeekSearchBackend::new(
            transport,
            "https://api.deepseek.test",
            Duration::from_secs(10),
        );
        let credential = SensitiveString::new("sk-test-secret".to_string());

        let page = backend
            .read(
                &credential,
                ReadRequest {
                    url: "https://www.deepseek.com".to_string(),
                },
            )
            .await
            .expect("fetch should succeed");
        assert_eq!(page.title.as_deref(), Some("DeepSeek"));
        assert_eq!(page.markdown, "# DeepSeek\n\nOfficial website.");

        let forbidden = backend
            .read(
                &credential,
                ReadRequest {
                    url: "https://blocked.example.com".to_string(),
                },
            )
            .await
            .expect_err("403 fetch should fail");
        assert_eq!(forbidden.code(), "SEARCH_PAGE_EXTRACT_FAILED");

        let not_found = backend
            .read(
                &credential,
                ReadRequest {
                    url: "https://missing.example.com".to_string(),
                },
            )
            .await
            .expect_err("404 fetch should fail");
        assert_eq!(not_found.code(), "SEARCH_PAGE_EXTRACT_FAILED");

        let quota = backend
            .read(
                &credential,
                ReadRequest {
                    url: "https://example.com".to_string(),
                },
            )
            .await
            .expect_err("402 fetch should fail");
        assert_eq!(quota.code(), "SEARCH_QUOTA_EXCEEDED");
    }
}

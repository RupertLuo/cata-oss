use crate::backend::SearchBackend;
use crate::backend::SearchBackendId;
use crate::types::PageContent;
use crate::types::ReadRequest;
use crate::types::SearchCapabilities;
use crate::types::SearchError;
use crate::types::SearchFuture;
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
use std::time::Duration;
use url::Url;
use zeroize::Zeroizing;

pub const TAVILY_API_BASE_URL: &str = "https://api.tavily.com";
const BASIC_DEPTH: &str = "basic";
const MARKDOWN_FORMAT: &str = "markdown";
const MAX_INCLUDED_DOMAINS: usize = 300;

#[derive(Clone, Debug)]
pub struct TavilySearchBackend {
    transport: HttpTransportHandle,
    base_url: String,
    id: SearchBackendId,
    timeout: Duration,
}

impl TavilySearchBackend {
    pub fn new(
        transport: HttpTransportHandle,
        base_url: impl Into<String>,
        timeout: Duration,
    ) -> Self {
        Self {
            transport,
            base_url: base_url.into().trim_end_matches('/').to_string(),
            id: SearchBackendId::new("tavily").expect("fixed Tavily backend ID is valid"),
            timeout,
        }
    }

    async fn post_json<T: Serialize>(
        &self,
        path: &str,
        body: &T,
        credential: &SensitiveString,
    ) -> Result<Response, SearchError> {
        let encoded = serde_json::to_vec(body)
            .map_err(|_| SearchError::invalid_request("Search request encoding failed."))?;
        let mut bearer = Zeroizing::new(String::from("Bearer "));
        bearer.push_str(credential.expose_secret());
        let mut authorization = HeaderValue::from_str(bearer.as_str())
            .map_err(|_| SearchError::credential_rejected())?;
        authorization.set_sensitive(true);
        let mut request = Request::new(Method::POST, format!("{}{path}", self.base_url))
            .with_raw_body(Bytes::from(encoded));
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
            .map_err(map_transport_error)?;
        if response.status.is_success() {
            Ok(response)
        } else {
            Err(map_http_status(response.status))
        }
    }
}

impl SearchBackend for TavilySearchBackend {
    fn id(&self) -> &SearchBackendId {
        &self.id
    }

    fn capabilities(&self) -> SearchCapabilities {
        SearchCapabilities {
            supports_domains: true,
            supports_recency: true,
            scopes: vec!["webpage".to_string()],
            max_queries: 4,
            max_results: 10,
            max_parallel_requests: 1,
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
            let max_results = result_limit(request.response_length);
            let today = Utc::now().date_naive();
            let mut payloads = Vec::with_capacity(request.queries.len());
            for query in request.queries {
                let scope = query.scope.as_deref().unwrap_or("webpage");
                if scope != "webpage" {
                    return Err(SearchError::invalid_request(
                        "This Tavily adapter currently supports webpage search only.",
                    ));
                }
                payloads.push(build_search_payload(query, max_results, today)?);
            }
            let mut results = Vec::new();
            for payload in payloads {
                let response = self.post_json("/search", &payload, credential).await?;
                results.extend(decode_search_response(&response.body)?.results);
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
            validate_request_url(&request.url)?;
            let response = self
                .post_json(
                    "/extract",
                    &TavilyExtractPayload {
                        urls: &request.url,
                        extract_depth: BASIC_DEPTH,
                        format: MARKDOWN_FORMAT,
                    },
                    credential,
                )
                .await?;
            decode_extract_response(&response.body)
        })
    }
}

#[derive(Debug, Serialize)]
struct TavilySearchPayload {
    query: String,
    search_depth: &'static str,
    max_results: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    include_domains: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    start_date: Option<String>,
}

#[derive(Debug, Serialize)]
struct TavilyExtractPayload<'a> {
    urls: &'a str,
    extract_depth: &'static str,
    format: &'static str,
}

#[derive(Debug, Deserialize)]
struct TavilySearchSuccess {
    results: Vec<TavilySearchResult>,
}

#[derive(Debug, Deserialize)]
struct TavilySearchResult {
    title: String,
    url: String,
    content: String,
}

#[derive(Deserialize)]
struct TavilyExtractSuccess {
    results: Vec<TavilyExtractResult>,
    #[serde(default)]
    failed_results: Vec<TavilyExtractFailure>,
}

#[derive(Debug, Deserialize)]
struct TavilyExtractResult {
    url: String,
    raw_content: String,
}

#[derive(Deserialize)]
struct TavilyExtractFailure {
    url: String,
    error: String,
}

fn result_limit(response_length: SearchResponseLength) -> usize {
    match response_length {
        SearchResponseLength::Short => 3,
        SearchResponseLength::Medium => 5,
        SearchResponseLength::Long => 10,
    }
}

fn build_search_payload(
    mut query: crate::types::SearchQuery,
    max_results: usize,
    today: NaiveDate,
) -> Result<TavilySearchPayload, SearchError> {
    let include_domains = query
        .domains
        .take()
        .map(|domains| {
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
            domains
                .into_iter()
                .map(|domain| {
                    let domain = domain.trim();
                    if domain.is_empty() {
                        Err(SearchError::invalid_request(
                            "Domain filters cannot be empty.",
                        ))
                    } else {
                        Ok(domain.to_string())
                    }
                })
                .collect::<Result<Vec<_>, _>>()
        })
        .transpose()?;
    let start_date = query
        .recency
        .map(|days| start_date_for_recency(days, today))
        .transpose()?;

    Ok(TavilySearchPayload {
        query: query.q,
        search_depth: BASIC_DEPTH,
        max_results,
        include_domains,
        start_date,
    })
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

fn decode_search_response(body: &[u8]) -> Result<SearchResponse, SearchError> {
    let response: TavilySearchSuccess = serde_json::from_slice(body).map_err(|_| {
        SearchError::invalid_response("Tavily returned an invalid search response.")
    })?;
    let mut results = Vec::with_capacity(response.results.len());
    for result in response.results {
        validate_response_url(&result.url)?;
        results.push(SearchResult {
            title: result.title,
            url: result.url,
            snippet: Some(result.content).filter(|content| !content.trim().is_empty()),
        });
    }
    Ok(SearchResponse { results })
}

fn decode_extract_response(body: &[u8]) -> Result<PageContent, SearchError> {
    let response: TavilyExtractSuccess = serde_json::from_slice(body).map_err(|_| {
        SearchError::invalid_response("Tavily returned an invalid extract response.")
    })?;
    let TavilyExtractSuccess {
        results,
        failed_results,
    } = response;

    if let Some(result) = results.into_iter().next() {
        validate_response_url(&result.url)?;
        if result.raw_content.trim().is_empty() {
            return Err(SearchError::invalid_response(
                "Tavily returned empty extracted page content.",
            ));
        }
        return Ok(PageContent {
            url: result.url,
            title: None,
            markdown: result.raw_content,
        });
    }

    if let Some(TavilyExtractFailure { url, error }) = failed_results.into_iter().next() {
        drop(url);
        drop(error);
        return Err(SearchError::page_extract_failed());
    }

    Err(SearchError::invalid_response(
        "Tavily returned neither extracted page content nor an explicit failure.",
    ))
}

fn validate_response_url(value: &str) -> Result<(), SearchError> {
    let url = Url::parse(value)
        .map_err(|_| SearchError::invalid_response("Tavily returned an invalid result URL."))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(SearchError::invalid_response(
            "Tavily returned an unsupported result URL.",
        ));
    }
    Ok(())
}

fn validate_request_url(value: &str) -> Result<(), SearchError> {
    let url = Url::parse(value).map_err(|_| SearchError::invalid_request("Invalid URL."))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(SearchError::invalid_request(
            "Only HTTP(S) URLs can be opened.",
        ));
    }
    Ok(())
}

fn map_transport_error(error: TransportError) -> SearchError {
    match error {
        TransportError::Http {
            status: StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN,
            ..
        } => SearchError::credential_rejected(),
        TransportError::Http {
            status: StatusCode::TOO_MANY_REQUESTS,
            ..
        }
        | TransportError::RetryLimit => SearchError::rate_limited(),
        TransportError::Timeout => SearchError::timeout(),
        TransportError::Http { .. }
        | TransportError::Network(_)
        | TransportError::Connection(_)
        | TransportError::Build(_) => SearchError::backend_unavailable(),
    }
}

fn map_http_status(status: StatusCode) -> SearchError {
    match status {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => SearchError::credential_rejected(),
        StatusCode::TOO_MANY_REQUESTS => SearchError::rate_limited(),
        _ => SearchError::backend_unavailable(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::SearchQuery;
    use bytes::Bytes;
    use codex_client::RequestBody;
    use codex_client::Response;
    use http::HeaderMap;
    use serde_json::Value;
    use std::sync::Arc;
    use std::sync::Mutex;

    const SEARCH_FIXTURE: &[u8] = include_bytes!("tests/fixtures/tavily/search.json");
    const EXTRACT_FIXTURE: &[u8] = include_bytes!("tests/fixtures/tavily/extract.json");
    const ERROR_FIXTURE: &[u8] = include_bytes!("tests/fixtures/tavily/error.json");

    #[test]
    fn fixtures_decode_normalized_results_and_page() {
        let response = decode_search_response(SEARCH_FIXTURE).unwrap();
        assert_eq!(response.results.len(), 1);
        assert_eq!(response.results[0].title, "Example Domain");
        assert_eq!(response.results[0].url, "https://example.com/");
        assert_eq!(
            response.results[0].snippet.as_deref(),
            Some("A deterministic public example.")
        );

        let page = decode_extract_response(EXTRACT_FIXTURE).unwrap();
        assert_eq!(page.title, None);
        assert_eq!(page.url, "https://example.com/");
        assert_eq!(page.markdown, "# Example Domain\n\nPublic sample content.");
    }

    #[test]
    fn explicit_extract_failures_are_normalized_without_provider_text() {
        let error = decode_extract_response(
            br#"{
                "results": [],
                "failed_results": [{
                    "url": "https://example.com/private",
                    "error": "Authorization: Bearer seeded-extract-secret"
                }]
            }"#,
        )
        .unwrap_err();

        assert_eq!(error.code(), "SEARCH_PAGE_EXTRACT_FAILED");
        assert_eq!(
            error.message(),
            "The search service could not extract this page."
        );
        assert_eq!(
            error.action(),
            Some("Try another search result or open a different URL.")
        );
        let rendered = format!("{error:?}\n{error}");
        assert!(!rendered.contains("seeded-extract-secret"));
        assert!(!rendered.contains("Authorization: Bearer"));
    }

    #[test]
    fn response_lengths_map_to_tavily_limits() {
        assert_eq!(result_limit(SearchResponseLength::Short), 3);
        assert_eq!(result_limit(SearchResponseLength::Medium), 5);
        assert_eq!(result_limit(SearchResponseLength::Long), 10);
    }

    #[test]
    fn capabilities_expose_native_domain_and_recency_filters() {
        let transport = HttpTransportHandle::new(
            |_request| async { Err(TransportError::Build("request is unexpected".to_string())) },
            |_request| async { Err(TransportError::Build("stream is unsupported".to_string())) },
        );
        let backend =
            TavilySearchBackend::new(transport, "https://example.test", Duration::from_secs(7));

        let capabilities = backend.capabilities();
        assert!(capabilities.supports_domains);
        assert!(capabilities.supports_recency);
        let schema = crate::schema::web_run_schema(&capabilities).unwrap();
        let query_properties = &schema["properties"]["search_query"]["items"]["properties"];
        assert!(query_properties.get("domains").is_some());
        assert!(query_properties.get("recency").is_some());
    }

    #[test]
    fn native_filters_map_to_tavily_payloads() {
        let today = chrono::NaiveDate::from_ymd_opt(2026, 7, 4).unwrap();
        let cases = [
            (
                search_query(Some(vec![" court.gov.cn ".to_string()]), None),
                serde_json::json!({
                    "query": "public example",
                    "search_depth": "basic",
                    "max_results": 5,
                    "include_domains": ["court.gov.cn"]
                }),
            ),
            (
                search_query(None, Some(7)),
                serde_json::json!({
                    "query": "public example",
                    "search_depth": "basic",
                    "max_results": 5,
                    "start_date": "2026-06-27"
                }),
            ),
            (
                search_query(
                    Some(vec!["npc.gov.cn".to_string(), "court.gov.cn".to_string()]),
                    Some(30),
                ),
                serde_json::json!({
                    "query": "public example",
                    "search_depth": "basic",
                    "max_results": 5,
                    "include_domains": ["npc.gov.cn", "court.gov.cn"],
                    "start_date": "2026-06-04"
                }),
            ),
        ];

        for (query, expected) in cases {
            let payload = build_search_payload(query, 5, today).unwrap();
            assert_eq!(serde_json::to_value(payload).unwrap(), expected);
        }
    }

    #[test]
    fn unfiltered_payload_omits_provider_filter_fields() {
        let today = chrono::NaiveDate::from_ymd_opt(2026, 7, 4).unwrap();
        let payload = build_search_payload(search_query(None, None), 3, today).unwrap();
        let value = serde_json::to_value(payload).unwrap();

        assert_eq!(value["query"], "public example");
        assert_eq!(value["search_depth"], "basic");
        assert_eq!(value["max_results"], 3);
        assert!(value.get("include_domains").is_none());
        assert!(value.get("start_date").is_none());
    }

    #[test]
    fn recency_uses_exact_utc_day_offsets() {
        let today = chrono::NaiveDate::from_ymd_opt(2026, 7, 4).unwrap();

        for (days, expected) in [(1, "2026-07-03"), (7, "2026-06-27"), (30, "2026-06-04")] {
            assert_eq!(start_date_for_recency(days, today).unwrap(), expected);
        }
    }

    #[test]
    fn invalid_native_filters_are_rejected() {
        let today = chrono::NaiveDate::from_ymd_opt(2026, 7, 4).unwrap();
        let too_many_domains = (0..=300)
            .map(|index| format!("{index}.example.com"))
            .collect();
        let invalid_queries = [
            search_query(Some(Vec::new()), None),
            search_query(Some(vec!["   ".to_string()]), None),
            search_query(Some(too_many_domains), None),
            search_query(None, Some(0)),
            search_query(None, Some(u64::MAX)),
        ];

        for query in invalid_queries {
            assert_eq!(
                build_search_payload(query, 5, today).unwrap_err().code(),
                "SEARCH_REQUEST_INVALID"
            );
        }
    }

    #[test]
    fn malformed_and_empty_payloads_have_a_stable_error_code() {
        for payload in [
            br#"{"results":[{"title":"Missing URL","content":"body"}]}"#.as_slice(),
            br#"{"results":[{"url":"https://example.com/"}]}"#.as_slice(),
            br#"{"results":[]}"#.as_slice(),
        ] {
            let error = if payload.windows(5).any(|window| window == b"title") {
                decode_search_response(payload).unwrap_err()
            } else {
                decode_extract_response(payload).unwrap_err()
            };
            assert_eq!(error.code(), "SEARCH_RESPONSE_INVALID");
        }
        assert_eq!(
            decode_extract_response(br#"{"results":[],"failed_results":[]}"#)
                .unwrap_err()
                .code(),
            "SEARCH_RESPONSE_INVALID"
        );
        assert!(
            decode_search_response(br#"{"results":[]}"#)
                .unwrap()
                .results
                .is_empty()
        );
    }

    #[test]
    fn transport_error_bodies_are_never_exposed() {
        let error = map_transport_error(TransportError::Http {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            url: Some("https://api.tavily.com/search".to_string()),
            headers: None,
            body: Some(String::from_utf8_lossy(ERROR_FIXTURE).to_string()),
        });
        let rendered = format!("{error:?}\n{error}");

        assert_eq!(error.code(), "SEARCH_BACKEND_UNAVAILABLE");
        assert!(!rendered.contains("seeded-secret-marker"));
        assert!(
            !rendered
                .to_ascii_lowercase()
                .contains("authorization: bearer")
        );
    }

    #[test]
    fn transport_and_http_statuses_have_stable_error_codes() {
        let transport_cases = [
            (
                TransportError::Http {
                    status: StatusCode::UNAUTHORIZED,
                    url: None,
                    headers: None,
                    body: None,
                },
                "SEARCH_CREDENTIAL_REJECTED",
            ),
            (
                TransportError::Http {
                    status: StatusCode::TOO_MANY_REQUESTS,
                    url: None,
                    headers: None,
                    body: None,
                },
                "SEARCH_RATE_LIMITED",
            ),
            (TransportError::Timeout, "SEARCH_TIMEOUT"),
            (
                TransportError::Network("connection reset".to_string()),
                "SEARCH_BACKEND_UNAVAILABLE",
            ),
        ];
        for (error, expected_code) in transport_cases {
            assert_eq!(map_transport_error(error).code(), expected_code);
        }
        assert_eq!(
            map_http_status(StatusCode::FORBIDDEN).code(),
            "SEARCH_CREDENTIAL_REJECTED"
        );
        assert_eq!(
            map_http_status(StatusCode::TOO_MANY_REQUESTS).code(),
            "SEARCH_RATE_LIMITED"
        );
        assert_eq!(
            map_http_status(StatusCode::SERVICE_UNAVAILABLE).code(),
            "SEARCH_BACKEND_UNAVAILABLE"
        );
    }

    #[tokio::test]
    async fn backend_builds_basic_search_and_extract_requests() {
        let captured = Arc::new(Mutex::new(Vec::<Request>::new()));
        let captured_requests = captured.clone();
        let transport = HttpTransportHandle::new(
            move |request| {
                let captured = captured_requests.clone();
                async move {
                    let body = if request.url.ends_with("/search") {
                        Bytes::from_static(SEARCH_FIXTURE)
                    } else if request.url.ends_with("/extract") {
                        Bytes::from_static(EXTRACT_FIXTURE)
                    } else {
                        return Err(TransportError::Build("unexpected endpoint".to_string()));
                    };
                    captured.lock().unwrap().push(request);
                    Ok(Response {
                        status: StatusCode::OK,
                        headers: HeaderMap::new(),
                        body,
                    })
                }
            },
            |_request| async { Err(TransportError::Build("stream is unsupported".to_string())) },
        );
        let backend =
            TavilySearchBackend::new(transport, "https://example.test", Duration::from_secs(7));
        let credential = SensitiveString::new("seeded-secret-marker".to_string());

        let search = backend
            .search(
                &credential,
                SearchRequest {
                    queries: vec![SearchQuery {
                        q: "public example".to_string(),
                        domains: None,
                        recency: None,
                        scope: None,
                    }],
                    response_length: SearchResponseLength::Short,
                },
            )
            .await
            .unwrap();
        let page = backend
            .read(
                &credential,
                ReadRequest {
                    url: search.results[0].url.clone(),
                },
            )
            .await
            .unwrap();

        assert_eq!(page.title, None);
        let requests = captured.lock().unwrap();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0].url, "https://example.test/search");
        assert_eq!(requests[1].url, "https://example.test/extract");
        assert!(
            requests
                .iter()
                .all(|request| request.method == Method::POST)
        );
        assert!(
            requests
                .iter()
                .all(|request| request.timeout == Some(Duration::from_secs(7)))
        );
        assert!(requests.iter().all(|request| {
            request
                .headers
                .get(http::header::AUTHORIZATION)
                .is_some_and(http::HeaderValue::is_sensitive)
        }));

        let search_body = request_json(&requests[0]);
        assert_eq!(search_body["query"], "public example");
        assert_eq!(search_body["search_depth"], "basic");
        assert_eq!(search_body["max_results"], 3);
        assert!(search_body.get("include_domains").is_none());
        assert!(search_body.get("start_date").is_none());
        let extract_body = request_json(&requests[1]);
        assert_eq!(extract_body["urls"], "https://example.com/");
        assert_eq!(extract_body["extract_depth"], "basic");
        assert_eq!(extract_body["format"], "markdown");
    }

    #[tokio::test]
    async fn backend_does_not_retry_billable_requests() {
        let calls = Arc::new(Mutex::new(0_u32));
        let execute_calls = calls.clone();
        let transport = HttpTransportHandle::new(
            move |_request| {
                let calls = execute_calls.clone();
                async move {
                    *calls.lock().unwrap() += 1;
                    Err(TransportError::Timeout)
                }
            },
            |_request| async { Err(TransportError::Build("stream is unsupported".to_string())) },
        );
        let backend =
            TavilySearchBackend::new(transport, "https://example.test", Duration::from_secs(7));
        let error = backend
            .search(
                &SensitiveString::new("seeded-secret-marker".to_string()),
                SearchRequest {
                    queries: vec![SearchQuery {
                        q: "public example".to_string(),
                        domains: None,
                        recency: None,
                        scope: None,
                    }],
                    response_length: SearchResponseLength::Short,
                },
            )
            .await
            .unwrap_err();

        assert_eq!(error.code(), "SEARCH_TIMEOUT");
        assert_eq!(*calls.lock().unwrap(), 1);
    }

    #[tokio::test]
    async fn backend_preserves_filters_for_each_query() {
        let captured = Arc::new(Mutex::new(Vec::<Request>::new()));
        let captured_requests = captured.clone();
        let transport = HttpTransportHandle::new(
            move |request| {
                let captured = captured_requests.clone();
                async move {
                    captured.lock().unwrap().push(request);
                    Ok(Response {
                        status: StatusCode::OK,
                        headers: HeaderMap::new(),
                        body: Bytes::from_static(SEARCH_FIXTURE),
                    })
                }
            },
            |_request| async { Err(TransportError::Build("stream is unsupported".to_string())) },
        );
        let backend =
            TavilySearchBackend::new(transport, "https://example.test", Duration::from_secs(7));

        let response = backend
            .search(
                &SensitiveString::new("seeded-secret-marker".to_string()),
                SearchRequest {
                    queries: vec![
                        SearchQuery {
                            q: "first query".to_string(),
                            domains: Some(vec!["first.example".to_string()]),
                            recency: None,
                            scope: None,
                        },
                        SearchQuery {
                            q: "second query".to_string(),
                            domains: Some(vec!["second.example".to_string()]),
                            recency: None,
                            scope: None,
                        },
                    ],
                    response_length: SearchResponseLength::Medium,
                },
            )
            .await
            .unwrap();

        assert_eq!(response.results.len(), 2);
        let requests = captured.lock().unwrap();
        assert_eq!(requests.len(), 2);
        let first = request_json(&requests[0]);
        let second = request_json(&requests[1]);
        assert_eq!(first["query"], "first query");
        assert_eq!(
            first["include_domains"],
            serde_json::json!(["first.example"])
        );
        assert_eq!(second["query"], "second query");
        assert_eq!(
            second["include_domains"],
            serde_json::json!(["second.example"])
        );
    }

    #[tokio::test]
    async fn invalid_filters_fail_before_transport() {
        let calls = Arc::new(Mutex::new(0_u32));
        let execute_calls = calls.clone();
        let transport = HttpTransportHandle::new(
            move |_request| {
                let calls = execute_calls.clone();
                async move {
                    *calls.lock().unwrap() += 1;
                    Ok(Response {
                        status: StatusCode::OK,
                        headers: HeaderMap::new(),
                        body: Bytes::from_static(SEARCH_FIXTURE),
                    })
                }
            },
            |_request| async { Err(TransportError::Build("stream is unsupported".to_string())) },
        );
        let backend =
            TavilySearchBackend::new(transport, "https://example.test", Duration::from_secs(7));

        let error = backend
            .search(
                &SensitiveString::new("seeded-secret-marker".to_string()),
                SearchRequest {
                    queries: vec![
                        SearchQuery {
                            q: "valid first query".to_string(),
                            domains: None,
                            recency: None,
                            scope: None,
                        },
                        SearchQuery {
                            q: "invalid second query".to_string(),
                            domains: Some(Vec::new()),
                            recency: None,
                            scope: None,
                        },
                    ],
                    response_length: SearchResponseLength::Short,
                },
            )
            .await
            .unwrap_err();

        assert_eq!(error.code(), "SEARCH_REQUEST_INVALID");
        assert_eq!(*calls.lock().unwrap(), 0);
    }

    fn request_json(request: &Request) -> Value {
        let Some(RequestBody::Raw(body)) = &request.body else {
            panic!("raw JSON request body expected");
        };
        serde_json::from_slice(body).unwrap()
    }

    fn search_query(domains: Option<Vec<String>>, recency: Option<u64>) -> SearchQuery {
        SearchQuery {
            q: "public example".to_string(),
            domains,
            recency,
            scope: None,
        }
    }
}

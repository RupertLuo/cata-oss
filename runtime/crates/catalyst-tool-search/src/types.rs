use serde::Deserialize;
use serde::Serialize;
use std::fmt;
use std::future::Future;
use std::pin::Pin;

pub type SearchFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, SearchError>> + Send + 'a>>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SearchCapabilities {
    pub supports_domains: bool,
    pub supports_recency: bool,
    pub scopes: Vec<String>,
    pub max_queries: usize,
    pub max_results: usize,
    pub max_parallel_requests: usize,
}

impl Default for SearchCapabilities {
    fn default() -> Self {
        Self {
            supports_domains: false,
            supports_recency: false,
            scopes: Vec::new(),
            max_queries: 4,
            max_results: 10,
            max_parallel_requests: 4,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchResponseLength {
    Short,
    #[default]
    Medium,
    Long,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SearchQuery {
    pub q: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domains: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recency: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OpenOperation {
    pub ref_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FindOperation {
    pub ref_id: String,
    pub pattern: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WebRunArguments {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search_query: Option<Vec<SearchQuery>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open: Option<Vec<OpenOperation>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub find: Option<Vec<FindOperation>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_length: Option<SearchResponseLength>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SearchRequest {
    pub queries: Vec<SearchQuery>,
    pub response_length: SearchResponseLength,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReadRequest {
    pub url: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchResult {
    pub title: String,
    pub url: String,
    pub snippet: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SearchResponse {
    pub results: Vec<SearchResult>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageContent {
    pub url: String,
    pub title: Option<String>,
    pub markdown: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SearchError {
    code: &'static str,
    message: String,
    action: Option<String>,
}

impl SearchError {
    pub fn new(code: &'static str, message: impl Into<String>, action: Option<String>) -> Self {
        Self {
            code,
            message: message.into(),
            action,
        }
    }

    pub fn invalid_request(message: impl Into<String>) -> Self {
        Self::new("SEARCH_REQUEST_INVALID", message, None)
    }

    pub fn invalid_registry(message: impl Into<String>) -> Self {
        Self::new("SEARCH_REGISTRY_INVALID", message, None)
    }

    pub fn reference_not_found(reference: &str) -> Self {
        Self::new(
            "SEARCH_REFERENCE_NOT_FOUND",
            format!("Search reference {reference} was not found."),
            Some("Run search_query again and use a returned reference.".to_string()),
        )
    }

    pub fn invalid_response(message: impl Into<String>) -> Self {
        Self::new("SEARCH_RESPONSE_INVALID", message, None)
    }

    pub fn page_extract_failed() -> Self {
        Self::new(
            "SEARCH_PAGE_EXTRACT_FAILED",
            "The search service could not extract this page.",
            Some("Try another search result or open a different URL.".to_string()),
        )
    }

    pub fn credential_rejected() -> Self {
        Self::new(
            "SEARCH_CREDENTIAL_REJECTED",
            "The search service credential was rejected.",
            Some("Check your DeepSeek API key in Settings and try again.".to_string()),
        )
    }

    pub fn credential_missing() -> Self {
        Self::new(
            "SEARCH_CREDENTIAL_MISSING",
            "No search service credential is configured.",
            Some("Configure your DeepSeek API key in Settings and try again.".to_string()),
        )
    }

    pub fn quota_exceeded() -> Self {
        Self::new(
            "SEARCH_QUOTA_EXCEEDED",
            "The DeepSeek account has insufficient balance for web search.",
            Some("Top up your DeepSeek API balance and try again.".to_string()),
        )
    }

    pub fn credential_store_unavailable() -> Self {
        Self::new(
            "SEARCH_CREDENTIAL_STORE_UNAVAILABLE",
            "The search credential store is unavailable.",
            Some("Check your system credential store and try again.".to_string()),
        )
    }

    pub fn page_not_opened(reference: &str) -> Self {
        Self::new(
            "SEARCH_PAGE_NOT_OPENED",
            format!("Search page {reference} has not been opened."),
            Some("Run open for this reference before using find.".to_string()),
        )
    }

    pub fn rate_limited() -> Self {
        Self::new(
            "SEARCH_RATE_LIMITED",
            "The search service rate limit was reached.",
            Some("Wait before searching again.".to_string()),
        )
    }

    pub fn timeout() -> Self {
        Self::new(
            "SEARCH_TIMEOUT",
            "The search service request timed out.",
            Some("Try again later.".to_string()),
        )
    }

    pub fn backend_unavailable() -> Self {
        Self::new(
            "SEARCH_BACKEND_UNAVAILABLE",
            "The search service is temporarily unavailable.",
            Some("Try again later.".to_string()),
        )
    }

    pub fn code(&self) -> &'static str {
        self.code
    }

    pub fn message(&self) -> &str {
        &self.message
    }

    pub fn action(&self) -> Option<&str> {
        self.action.as_deref()
    }
}

impl fmt::Display for SearchError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for SearchError {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_errors_have_stable_codes_without_backend_payloads() {
        let error = SearchError::invalid_request("A valid query is required.");

        assert_eq!(error.code(), "SEARCH_REQUEST_INVALID");
        assert_eq!(error.to_string(), "A valid query is required.");
    }
}

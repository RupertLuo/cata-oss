use crate::types::PageContent;
use crate::types::SearchError;
use crate::types::SearchResult;
use serde::Deserialize;
use serde::Serialize;
use std::collections::BTreeMap;
use std::collections::VecDeque;
use std::sync::Mutex;
use url::Url;

const REFERENCE_MAPPING_VERSION: u32 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SearchStateConfig {
    pub max_results: usize,
    pub max_pages: usize,
    pub max_page_bytes: usize,
}

impl Default for SearchStateConfig {
    fn default() -> Self {
        Self {
            max_results: 100,
            max_pages: 10,
            max_page_bytes: 100_000,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReferencedSearchResult {
    pub reference_id: String,
    pub result: SearchResult,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ResolvedOpenTarget {
    pub(crate) url: String,
    pub(crate) cached_title: Option<String>,
}

#[derive(Debug)]
pub struct SearchSessionState {
    config: SearchStateConfig,
    inner: Mutex<SearchStateInner>,
}

#[derive(Debug, Default)]
struct SearchStateInner {
    results: BTreeMap<String, SearchResult>,
    result_order: VecDeque<String>,
    pages: BTreeMap<String, PageContent>,
    page_order: VecDeque<String>,
    next_search_index: BTreeMap<u64, usize>,
    turn_indices: BTreeMap<String, u64>,
    next_turn_index: u64,
}

#[derive(Debug, Serialize, Deserialize)]
struct ReferenceMapping {
    version: u32,
    results: Vec<ReferencedSearchResult>,
    pages: Vec<StoredPage>,
}

#[derive(Debug, Serialize, Deserialize)]
struct StoredPage {
    reference_id: String,
    page: PageContent,
}

impl SearchSessionState {
    pub fn new(config: SearchStateConfig) -> Self {
        Self {
            config: SearchStateConfig {
                max_results: config.max_results.max(1),
                max_pages: config.max_pages.max(1),
                max_page_bytes: config.max_page_bytes.max(1),
            },
            inner: Mutex::new(SearchStateInner::default()),
        }
    }

    pub fn store_search_results(
        &self,
        turn_index: u64,
        results: Vec<SearchResult>,
    ) -> Vec<ReferencedSearchResult> {
        let mut inner = self.inner.lock().expect("search session state lock");
        inner.next_turn_index = inner.next_turn_index.max(turn_index.saturating_add(1));
        self.store_search_results_locked(&mut inner, turn_index, results)
    }

    pub fn store_search_results_for_turn(
        &self,
        turn_id: &str,
        results: Vec<SearchResult>,
    ) -> Vec<ReferencedSearchResult> {
        let mut inner = self.inner.lock().expect("search session state lock");
        let turn_index = match inner.turn_indices.get(turn_id).copied() {
            Some(turn_index) => turn_index,
            None => {
                let turn_index = inner.next_turn_index;
                inner.next_turn_index = inner.next_turn_index.saturating_add(1);
                inner.turn_indices.insert(turn_id.to_string(), turn_index);
                turn_index
            }
        };
        self.store_search_results_locked(&mut inner, turn_index, results)
    }

    pub fn restore_search_results(
        &self,
        results: Vec<ReferencedSearchResult>,
    ) -> Result<(), SearchError> {
        let mut inner = self.inner.lock().expect("search session state lock");
        for referenced in results {
            validate_http_url(&referenced.result.url)?;
            let (turn_index, search_index) = parse_reference(&referenced.reference_id)
                .ok_or_else(|| SearchError::invalid_response("Invalid search reference."))?;
            let next = inner.next_search_index.entry(turn_index).or_default();
            *next = (*next).max(search_index + 1);
            inner.next_turn_index = inner.next_turn_index.max(turn_index.saturating_add(1));
            if !inner.results.contains_key(&referenced.reference_id) {
                inner
                    .result_order
                    .push_back(referenced.reference_id.clone());
            }
            inner
                .results
                .insert(referenced.reference_id, referenced.result);
        }
        while inner.results.len() > self.config.max_results {
            let Some(reference_id) = inner.result_order.pop_front() else {
                break;
            };
            inner.results.remove(&reference_id);
        }
        Ok(())
    }

    fn store_search_results_locked(
        &self,
        inner: &mut SearchStateInner,
        turn_index: u64,
        results: Vec<SearchResult>,
    ) -> Vec<ReferencedSearchResult> {
        let mut next_index = inner
            .next_search_index
            .get(&turn_index)
            .copied()
            .unwrap_or(0);
        let mut referenced = Vec::with_capacity(results.len());
        for result in results {
            let reference_id = format!("turn{turn_index}search{next_index}");
            next_index += 1;
            inner.results.insert(reference_id.clone(), result.clone());
            inner.result_order.push_back(reference_id.clone());
            referenced.push(ReferencedSearchResult {
                reference_id,
                result,
            });
        }
        inner.next_search_index.insert(turn_index, next_index);
        while inner.results.len() > self.config.max_results {
            let Some(reference_id) = inner.result_order.pop_front() else {
                break;
            };
            inner.results.remove(&reference_id);
        }
        referenced
    }

    pub(crate) fn resolve_open_target(
        &self,
        reference_or_url: &str,
    ) -> Result<ResolvedOpenTarget, SearchError> {
        if let Some(result) = self
            .inner
            .lock()
            .expect("search session state lock")
            .results
            .get(reference_or_url)
            .cloned()
        {
            validate_http_url(&result.url)?;
            return Ok(ResolvedOpenTarget {
                url: result.url,
                cached_title: Some(result.title).filter(|title| !title.trim().is_empty()),
            });
        }
        if validate_http_url(reference_or_url).is_ok() {
            return Ok(ResolvedOpenTarget {
                url: reference_or_url.to_string(),
                cached_title: None,
            });
        }
        if Url::parse(reference_or_url).is_ok() {
            return Err(SearchError::invalid_request(
                "Only HTTP(S) URLs can be opened.",
            ));
        }
        Err(SearchError::reference_not_found(reference_or_url))
    }

    pub fn resolve_url(&self, reference_or_url: &str) -> Result<String, SearchError> {
        self.resolve_open_target(reference_or_url)
            .map(|target| target.url)
    }

    pub fn store_opened_page(
        &self,
        reference_id: &str,
        mut page: PageContent,
    ) -> Result<(), SearchError> {
        validate_http_url(&page.url)?;
        truncate_utf8(&mut page.markdown, self.config.max_page_bytes);
        let mut inner = self.inner.lock().expect("search session state lock");
        if inner.pages.insert(reference_id.to_string(), page).is_some() {
            inner.page_order.retain(|existing| existing != reference_id);
        }
        inner.page_order.push_back(reference_id.to_string());
        while inner.pages.len() > self.config.max_pages {
            let Some(reference_id) = inner.page_order.pop_front() else {
                break;
            };
            inner.pages.remove(&reference_id);
        }
        Ok(())
    }

    pub fn opened_page(&self, reference_id: &str) -> Option<PageContent> {
        let inner = self.inner.lock().expect("search session state lock");
        inner.pages.get(reference_id).cloned().or_else(|| {
            inner
                .pages
                .values()
                .find(|page| page.url == reference_id)
                .cloned()
        })
    }

    pub fn render_reference_mapping(&self) -> Result<String, SearchError> {
        let inner = self.inner.lock().expect("search session state lock");
        let mapping =
            ReferenceMapping {
                version: REFERENCE_MAPPING_VERSION,
                results: inner
                    .result_order
                    .iter()
                    .filter_map(|reference_id| {
                        inner.results.get(reference_id).cloned().map(|result| {
                            ReferencedSearchResult {
                                reference_id: reference_id.clone(),
                                result,
                            }
                        })
                    })
                    .collect(),
                pages: inner
                    .page_order
                    .iter()
                    .filter_map(|reference_id| {
                        inner
                            .pages
                            .get(reference_id)
                            .cloned()
                            .map(|page| StoredPage {
                                reference_id: reference_id.clone(),
                                page,
                            })
                    })
                    .collect(),
            };
        serde_json::to_string(&mapping)
            .map_err(|_| SearchError::invalid_response("Search reference mapping is invalid."))
    }

    pub fn from_reference_mapping(
        config: SearchStateConfig,
        rendered: &str,
    ) -> Result<Self, SearchError> {
        let mapping: ReferenceMapping = serde_json::from_str(rendered)
            .map_err(|_| SearchError::invalid_response("Search reference mapping is invalid."))?;
        if mapping.version != REFERENCE_MAPPING_VERSION {
            return Err(SearchError::invalid_response(
                "Search reference mapping version is unsupported.",
            ));
        }
        let state = Self::new(config);
        {
            let mut inner = state.inner.lock().expect("search session state lock");
            for referenced in mapping.results {
                validate_http_url(&referenced.result.url)?;
                let (turn_index, search_index) = parse_reference(&referenced.reference_id)
                    .ok_or_else(|| {
                        SearchError::invalid_response("Search reference mapping is invalid.")
                    })?;
                let next = inner.next_search_index.entry(turn_index).or_default();
                *next = (*next).max(search_index + 1);
                inner.next_turn_index = inner.next_turn_index.max(turn_index.saturating_add(1));
                inner
                    .result_order
                    .push_back(referenced.reference_id.clone());
                inner
                    .results
                    .insert(referenced.reference_id, referenced.result);
            }
            while inner.results.len() > state.config.max_results {
                let Some(reference_id) = inner.result_order.pop_front() else {
                    break;
                };
                inner.results.remove(&reference_id);
            }
            for mut stored in mapping.pages {
                validate_http_url(&stored.page.url)?;
                if parse_reference(&stored.reference_id).is_none()
                    && validate_http_url(&stored.reference_id).is_err()
                {
                    return Err(SearchError::invalid_response(
                        "Search reference mapping is invalid.",
                    ));
                }
                truncate_utf8(&mut stored.page.markdown, state.config.max_page_bytes);
                inner.page_order.push_back(stored.reference_id.clone());
                inner.pages.insert(stored.reference_id, stored.page);
            }
            while inner.pages.len() > state.config.max_pages {
                let Some(reference_id) = inner.page_order.pop_front() else {
                    break;
                };
                inner.pages.remove(&reference_id);
            }
        }
        Ok(state)
    }
}

fn validate_http_url(value: &str) -> Result<(), SearchError> {
    let url = Url::parse(value).map_err(|_| SearchError::invalid_request("Invalid URL."))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(SearchError::invalid_request(
            "Only HTTP(S) URLs can be opened.",
        ));
    }
    Ok(())
}

fn truncate_utf8(value: &mut String, max_bytes: usize) {
    if value.len() <= max_bytes {
        return;
    }
    let mut boundary = max_bytes;
    while !value.is_char_boundary(boundary) {
        boundary -= 1;
    }
    value.truncate(boundary);
}

fn parse_reference(reference_id: &str) -> Option<(u64, usize)> {
    let rest = reference_id.strip_prefix("turn")?;
    let (turn, search) = rest.split_once("search")?;
    Some((turn.parse().ok()?, search.parse().ok()?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::PageContent;
    use crate::types::SearchResult;

    fn result(url: &str, title: &str) -> SearchResult {
        SearchResult {
            title: title.to_string(),
            url: url.to_string(),
            snippet: Some(format!("{title} snippet")),
        }
    }

    fn config() -> SearchStateConfig {
        SearchStateConfig {
            max_results: 4,
            max_pages: 2,
            max_page_bytes: 32,
        }
    }

    #[test]
    fn references_are_isolated_per_thread_state() {
        let first = SearchSessionState::new(config());
        let second = SearchSessionState::new(config());
        let references =
            first.store_search_results(1, vec![result("https://example.com/one", "One")]);

        assert_eq!(references[0].reference_id, "turn1search0");
        assert_eq!(
            first.resolve_url("turn1search0").unwrap(),
            "https://example.com/one"
        );
        assert_eq!(
            second.resolve_url("turn1search0").unwrap_err().code(),
            "SEARCH_REFERENCE_NOT_FOUND"
        );
    }

    #[test]
    fn open_targets_preserve_reference_titles_but_not_literal_url_titles() {
        let state = SearchSessionState::new(config());
        state.store_search_results(1, vec![result("https://example.com/one", "Cached title")]);

        let referenced = state.resolve_open_target("turn1search0").unwrap();
        assert_eq!(referenced.url, "https://example.com/one");
        assert_eq!(referenced.cached_title.as_deref(), Some("Cached title"));

        let literal = state
            .resolve_open_target("https://example.com/literal")
            .unwrap();
        assert_eq!(literal.url, "https://example.com/literal");
        assert_eq!(literal.cached_title, None);
    }

    #[test]
    fn opaque_host_turn_ids_receive_stable_monotonic_reference_numbers() {
        let state = SearchSessionState::new(config());

        let first = state.store_search_results_for_turn(
            "0190f3f0-opaque-turn-a",
            vec![result("https://example.com/one", "One")],
        );
        let same_turn = state.store_search_results_for_turn(
            "0190f3f0-opaque-turn-a",
            vec![result("https://example.com/two", "Two")],
        );
        let next_turn = state.store_search_results_for_turn(
            "0190f3f0-opaque-turn-b",
            vec![result("https://example.com/three", "Three")],
        );

        assert_eq!(first[0].reference_id, "turn0search0");
        assert_eq!(same_turn[0].reference_id, "turn0search1");
        assert_eq!(next_turn[0].reference_id, "turn1search0");
    }

    #[test]
    fn literal_urls_are_limited_to_http_and_https() {
        let state = SearchSessionState::new(config());

        assert_eq!(
            state.resolve_url("https://example.com/docs").unwrap(),
            "https://example.com/docs"
        );
        assert_eq!(
            state.resolve_url("file:///etc/passwd").unwrap_err().code(),
            "SEARCH_REQUEST_INVALID"
        );
    }

    #[test]
    fn opened_pages_are_bounded_and_body_content_is_capped() {
        let state = SearchSessionState::new(SearchStateConfig {
            max_results: 1,
            max_pages: 1,
            max_page_bytes: 8,
        });
        let first = PageContent {
            url: "https://example.com/one".to_string(),
            title: Some("One".to_string()),
            markdown: "1234567890".to_string(),
        };
        let second = PageContent {
            url: "https://example.com/two".to_string(),
            title: Some("Two".to_string()),
            markdown: "abcdefghij".to_string(),
        };

        state.store_opened_page("turn1search0", first).unwrap();
        state.store_opened_page("turn1search1", second).unwrap();

        assert!(state.opened_page("turn1search0").is_none());
        assert_eq!(
            state.opened_page("turn1search1").unwrap().markdown,
            "abcdefgh"
        );
    }

    #[test]
    fn bounded_result_eviction_and_mapping_reconstruction_are_stable() {
        let state = SearchSessionState::new(SearchStateConfig {
            max_results: 1,
            ..config()
        });
        state.store_search_results(1, vec![result("https://example.com/one", "One")]);
        state.store_search_results(2, vec![result("https://example.com/two", "Two")]);

        assert!(state.resolve_url("turn1search0").is_err());
        let mapping = state.render_reference_mapping().unwrap();
        let restored = SearchSessionState::from_reference_mapping(config(), &mapping).unwrap();
        assert_eq!(
            restored.resolve_url("turn2search0").unwrap(),
            "https://example.com/two"
        );
    }

    #[test]
    fn reconstruction_rejects_malformed_reference_ids() {
        let mapping = serde_json::json!({
            "version": 1,
            "results": [{
                "reference_id": "../../not-a-reference",
                "result": {
                    "title": "Example",
                    "url": "https://example.com",
                    "snippet": null
                }
            }],
            "pages": []
        })
        .to_string();

        assert_eq!(
            SearchSessionState::from_reference_mapping(config(), &mapping)
                .unwrap_err()
                .code(),
            "SEARCH_RESPONSE_INVALID"
        );
    }
}

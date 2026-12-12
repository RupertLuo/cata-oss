use crate::types::PageContent;
use crate::types::ReadRequest;
use crate::types::SearchCapabilities;
use crate::types::SearchError;
use crate::types::SearchFuture;
use crate::types::SearchRequest;
use crate::types::SearchResponse;
use codex_utils_sensitive_string::SensitiveString;
use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct SearchBackendId(String);

impl SearchBackendId {
    pub fn new(value: impl Into<String>) -> Result<Self, SearchError> {
        let value = value.into();
        let valid = value.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
            && value
                .as_bytes()
                .last()
                .is_some_and(u8::is_ascii_alphanumeric)
            && value.as_bytes().iter().all(|byte| {
                byte.is_ascii_lowercase()
                    || byte.is_ascii_digit()
                    || matches!(byte, b'.' | b'_' | b'-')
            });
        if !valid {
            return Err(SearchError::invalid_registry(
                "Search backend identifiers must use lowercase ASCII components.",
            ));
        }
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for SearchBackendId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

pub trait SearchBackend: fmt::Debug + Send + Sync {
    fn id(&self) -> &SearchBackendId;

    fn capabilities(&self) -> SearchCapabilities;

    fn search<'a>(
        &'a self,
        credential: &'a SensitiveString,
        request: SearchRequest,
    ) -> SearchFuture<'a, SearchResponse>;

    fn read<'a>(
        &'a self,
        credential: &'a SensitiveString,
        request: ReadRequest,
    ) -> SearchFuture<'a, PageContent>;
}

#[derive(Debug)]
pub struct SearchProviderRegistry {
    backends: BTreeMap<SearchBackendId, Arc<dyn SearchBackend>>,
    active_backend_id: SearchBackendId,
}

impl SearchProviderRegistry {
    pub fn new(
        backends: Vec<Arc<dyn SearchBackend>>,
        active_backend_id: SearchBackendId,
    ) -> Result<Self, SearchError> {
        let mut backend_map = BTreeMap::new();
        for backend in backends {
            let id = backend.id().clone();
            if backend_map.insert(id, backend).is_some() {
                return Err(SearchError::invalid_registry(
                    "Duplicate search backend identifier.",
                ));
            }
        }
        if !backend_map.contains_key(&active_backend_id) {
            return Err(SearchError::invalid_registry(
                "The selected search backend is not registered.",
            ));
        }
        Ok(Self {
            backends: backend_map,
            active_backend_id,
        })
    }

    pub fn active(&self) -> Arc<dyn SearchBackend> {
        Arc::clone(
            self.backends
                .get(&self.active_backend_id)
                .expect("registry construction validates the active backend"),
        )
    }

    pub fn len(&self) -> usize {
        self.backends.len()
    }

    pub fn is_empty(&self) -> bool {
        self.backends.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::PageContent;
    use crate::types::ReadRequest;
    use crate::types::SearchCapabilities;
    use crate::types::SearchFuture;
    use crate::types::SearchRequest;
    use crate::types::SearchResponse;
    use codex_utils_sensitive_string::SensitiveString;
    use std::sync::Arc;

    #[derive(Debug)]
    struct FakeBackend {
        id: SearchBackendId,
    }

    impl FakeBackend {
        fn new(id: &str) -> Self {
            Self {
                id: SearchBackendId::new(id).unwrap(),
            }
        }
    }

    impl SearchBackend for FakeBackend {
        fn id(&self) -> &SearchBackendId {
            &self.id
        }

        fn capabilities(&self) -> SearchCapabilities {
            SearchCapabilities::default()
        }

        fn search<'a>(
            &'a self,
            _credential: &'a SensitiveString,
            _request: SearchRequest,
        ) -> SearchFuture<'a, SearchResponse> {
            Box::pin(async { Ok(SearchResponse { results: vec![] }) })
        }

        fn read<'a>(
            &'a self,
            _credential: &'a SensitiveString,
            request: ReadRequest,
        ) -> SearchFuture<'a, PageContent> {
            Box::pin(async move {
                Ok(PageContent {
                    url: request.url,
                    title: None,
                    markdown: String::new(),
                })
            })
        }
    }

    #[test]
    fn registry_rejects_duplicate_backend_ids() {
        let result = SearchProviderRegistry::new(
            vec![
                Arc::new(FakeBackend::new("tavily")),
                Arc::new(FakeBackend::new("tavily")),
            ],
            SearchBackendId::new("tavily").unwrap(),
        );

        assert_eq!(result.unwrap_err().code(), "SEARCH_REGISTRY_INVALID");
    }

    #[test]
    fn registry_requires_one_selected_backend() {
        let missing = SearchProviderRegistry::new(
            vec![Arc::new(FakeBackend::new("tavily"))],
            SearchBackendId::new("missing").unwrap(),
        );
        let empty =
            SearchProviderRegistry::new(Vec::new(), SearchBackendId::new("tavily").unwrap());

        assert_eq!(missing.unwrap_err().code(), "SEARCH_REGISTRY_INVALID");
        assert_eq!(empty.unwrap_err().code(), "SEARCH_REGISTRY_INVALID");
    }

    #[test]
    fn active_backend_is_fixed_by_registry_construction() {
        let registry = SearchProviderRegistry::new(
            vec![
                Arc::new(FakeBackend::new("future")),
                Arc::new(FakeBackend::new("tavily")),
            ],
            SearchBackendId::new("tavily").unwrap(),
        )
        .unwrap();

        assert_eq!(registry.active().id().as_str(), "tavily");
        assert_eq!(registry.len(), 2);
    }
}

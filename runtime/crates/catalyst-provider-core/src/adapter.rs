use crate::error::ADAPTER_NOT_AVAILABLE;
use crate::error::CatalystError;
use crate::error::CatalystResult;
use crate::error::REGISTRY_INVALID;
use crate::ids::AdapterId;
use crate::provider_registry::ModelSpec;
use crate::provider_registry::ProviderSpec;
use codex_client::Request;
use codex_client::Response;
use codex_client::StreamResponse;
use codex_client::TransportError;
use codex_utils_sensitive_string::SensitiveString;
use std::collections::BTreeMap;
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

pub struct RoutedModelRequest {
    pub model: ModelSpec,
    pub provider: ProviderSpec,
    pub credential: SensitiveString,
    pub codex_request: Request,
}

pub type AdapterFuture<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, TransportError>> + Send + 'a>>;

/// Marker contract shared by private provider adapters.
///
/// Network dispatch is added by each adapter without leaking provider-specific
/// protocol types into the public Codex fork.
pub trait ModelAdapter: Send + Sync + std::fmt::Debug {
    fn id(&self) -> &AdapterId;

    fn execute<'a>(&'a self, request: RoutedModelRequest) -> AdapterFuture<'a, Response>;

    fn stream<'a>(&'a self, request: RoutedModelRequest) -> AdapterFuture<'a, StreamResponse>;
}

#[derive(Clone)]
pub struct AdapterRegistry {
    adapters: BTreeMap<AdapterId, Arc<dyn ModelAdapter>>,
}

impl AdapterRegistry {
    pub fn new(adapters: Vec<Arc<dyn ModelAdapter>>) -> CatalystResult<Self> {
        let mut registered = BTreeMap::new();
        for adapter in adapters {
            if registered.insert(adapter.id().clone(), adapter).is_some() {
                return Err(CatalystError::new(
                    REGISTRY_INVALID,
                    "Duplicate runtime adapter identifier.",
                    Some("Fix the embedded runtime adapter registry.".to_string()),
                ));
            }
        }
        Ok(Self {
            adapters: registered,
        })
    }

    pub fn get(&self, id: &AdapterId) -> CatalystResult<Arc<dyn ModelAdapter>> {
        self.adapters.get(id).cloned().ok_or_else(|| {
            CatalystError::new(
                ADAPTER_NOT_AVAILABLE,
                "The selected model adapter is unavailable.",
                Some("Open /model and choose an available model.".to_string()),
            )
        })
    }
}

impl fmt::Debug for AdapterRegistry {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AdapterRegistry")
            .field("adapter_ids", &self.adapters.keys().collect::<Vec<_>>())
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ADAPTER_NOT_AVAILABLE;
    use crate::error::REGISTRY_INVALID;
    use codex_client::Response;
    use codex_client::StreamResponse;
    use codex_client::TransportError;
    use std::sync::Arc;

    #[derive(Debug)]
    struct FakeAdapter {
        id: AdapterId,
    }

    impl FakeAdapter {
        fn new(id: &str) -> Self {
            Self {
                id: AdapterId::new(id).unwrap(),
            }
        }
    }

    impl ModelAdapter for FakeAdapter {
        fn id(&self) -> &AdapterId {
            &self.id
        }

        fn execute<'a>(&'a self, _request: RoutedModelRequest) -> AdapterFuture<'a, Response> {
            Box::pin(async {
                Err(TransportError::Build(
                    "fake adapter should not execute".to_string(),
                ))
            })
        }

        fn stream<'a>(&'a self, _request: RoutedModelRequest) -> AdapterFuture<'a, StreamResponse> {
            Box::pin(async {
                Err(TransportError::Build(
                    "fake adapter should not stream".to_string(),
                ))
            })
        }
    }

    fn adapter(id: &str) -> Arc<dyn ModelAdapter> {
        Arc::new(FakeAdapter::new(id))
    }

    #[test]
    fn registers_and_resolves_adapters_by_id() {
        let registry = AdapterRegistry::new(vec![adapter("alpha"), adapter("beta")]).unwrap();

        assert_eq!(
            registry
                .get(&AdapterId::new("alpha").unwrap())
                .unwrap()
                .id()
                .as_str(),
            "alpha"
        );
        assert_eq!(
            registry
                .get(&AdapterId::new("beta").unwrap())
                .unwrap()
                .id()
                .as_str(),
            "beta"
        );
    }

    #[test]
    fn rejects_duplicate_adapter_ids() {
        let error =
            AdapterRegistry::new(vec![adapter("duplicate"), adapter("duplicate")]).unwrap_err();

        assert_eq!(error.code(), REGISTRY_INVALID);
    }

    #[test]
    fn unknown_adapter_fails_closed() {
        let registry = AdapterRegistry::new(vec![adapter("available")]).unwrap();

        let error = registry
            .get(&AdapterId::new("missing").unwrap())
            .unwrap_err();
        assert_eq!(error.code(), ADAPTER_NOT_AVAILABLE);
    }
}

use catalyst_provider_core::error::CatalystError;
use catalyst_provider_core::error::CatalystResult;
use catalyst_provider_core::error::DIRECT_RESPONSES_NOT_AVAILABLE;
use catalyst_provider_core::ids::DirectResponsesPolicyId;
use catalyst_provider_core::provider_registry::ModelSpec;
use catalyst_provider_core::provider_registry::ProviderSpec;
use codex_client::Request;
use codex_client::StreamResponse;
use codex_client::TransportError;
use codex_utils_sensitive_string::SensitiveString;
use std::collections::BTreeMap;
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

pub mod generic;
pub mod sse;

pub type DirectStreamFuture<'a> =
    Pin<Box<dyn Future<Output = Result<StreamResponse, TransportError>> + Send + 'a>>;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DirectFunctionTarget {
    pub namespace: String,
    pub name: String,
}

#[derive(Clone, Debug, Default)]
pub struct DirectResponsesStreamContext {
    pub function_aliases: BTreeMap<String, DirectFunctionTarget>,
}

#[derive(Debug)]
pub struct PreparedDirectResponsesRequest {
    pub request: Request,
    pub stream_context: DirectResponsesStreamContext,
}

#[derive(Debug)]
pub struct DirectResponsesRequest {
    pub model: ModelSpec,
    pub provider: ProviderSpec,
    pub credential: SensitiveString,
    pub codex_request: Request,
}

pub trait DirectResponsesPolicy: fmt::Debug + Send + Sync {
    fn id(&self) -> &DirectResponsesPolicyId;
    fn prepare(
        &self,
        request: DirectResponsesRequest,
    ) -> Result<PreparedDirectResponsesRequest, TransportError>;
    fn map_error(&self, error: TransportError) -> TransportError;
    fn guard_stream<'a>(
        &'a self,
        response: StreamResponse,
        context: DirectResponsesStreamContext,
    ) -> DirectStreamFuture<'a>;
}

#[derive(Clone, Debug)]
pub struct DirectResponsesRegistry {
    policies: BTreeMap<DirectResponsesPolicyId, Arc<dyn DirectResponsesPolicy>>,
}

impl DirectResponsesRegistry {
    pub fn new(policies: Vec<Arc<dyn DirectResponsesPolicy>>) -> CatalystResult<Self> {
        let mut policy_map = BTreeMap::new();
        for policy in policies {
            if policy_map.insert(policy.id().clone(), policy).is_some() {
                return Err(CatalystError::new(
                    catalyst_provider_core::error::REGISTRY_INVALID,
                    "Duplicate direct Responses policy identifier.",
                    Some("Fix the embedded direct Responses registry.".to_string()),
                ));
            }
        }
        Ok(Self {
            policies: policy_map,
        })
    }

    pub fn get(
        &self,
        id: &DirectResponsesPolicyId,
    ) -> CatalystResult<Arc<dyn DirectResponsesPolicy>> {
        self.policies.get(id).cloned().ok_or_else(|| {
            CatalystError::new(
                DIRECT_RESPONSES_NOT_AVAILABLE,
                format!("Direct Responses policy {id} is unavailable."),
                Some("Choose a model with an available transport.".to_string()),
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use catalyst_provider_core::ids::DirectResponsesPolicyId;
    use codex_client::Request;
    use codex_client::StreamResponse;
    use codex_client::TransportError;
    use http::Method;
    use std::sync::Arc;

    #[derive(Debug)]
    struct FakePolicy {
        id: DirectResponsesPolicyId,
    }

    impl DirectResponsesPolicy for FakePolicy {
        fn id(&self) -> &DirectResponsesPolicyId {
            &self.id
        }

        fn prepare(
            &self,
            mut request: DirectResponsesRequest,
        ) -> Result<PreparedDirectResponsesRequest, TransportError> {
            request.codex_request.url = "https://direct.example.test/v1/responses".to_string();
            Ok(PreparedDirectResponsesRequest {
                request: request.codex_request,
                stream_context: DirectResponsesStreamContext::default(),
            })
        }

        fn map_error(&self, error: TransportError) -> TransportError {
            error
        }

        fn guard_stream<'a>(
            &'a self,
            response: StreamResponse,
            _context: DirectResponsesStreamContext,
        ) -> DirectStreamFuture<'a> {
            Box::pin(async move { Ok(response) })
        }
    }

    #[test]
    fn registry_resolves_registered_policy_and_rejects_duplicates() {
        let policy: Arc<dyn DirectResponsesPolicy> = Arc::new(FakePolicy {
            id: DirectResponsesPolicyId::new("fake-responses").unwrap(),
        });
        let registry = DirectResponsesRegistry::new(vec![policy.clone()]).unwrap();
        assert!(
            registry
                .get(&DirectResponsesPolicyId::new("fake-responses").unwrap())
                .is_ok()
        );
        assert!(DirectResponsesRegistry::new(vec![policy.clone(), policy]).is_err());
    }

    #[test]
    fn policy_prepares_the_direct_request_without_an_adapter() {
        let policy = FakePolicy {
            id: DirectResponsesPolicyId::new("fake-responses").unwrap(),
        };
        let request = Request::new(Method::POST, "https://catalyst.invalid/v1/responses".into());
        let prepared = policy.prepare(test_direct_request(request)).unwrap();
        assert_eq!(
            prepared.request.url,
            "https://direct.example.test/v1/responses"
        );
    }

    fn test_direct_request(codex_request: Request) -> DirectResponsesRequest {
        use catalyst_provider_core::ids::ProductModelId;
        use catalyst_provider_core::ids::ProviderId;
        use catalyst_provider_core::provider_registry::CredentialValidationPolicy;
        use catalyst_provider_core::provider_registry::ModelCapabilities;
        use catalyst_provider_core::provider_registry::ModelSpec;
        use catalyst_provider_core::provider_registry::ProviderKind;
        use catalyst_provider_core::provider_registry::ProviderSpec;
        use catalyst_provider_core::provider_registry::ProviderTransport;
        use codex_protocol::openai_models::ReasoningEffort;

        DirectResponsesRequest {
            model: ModelSpec {
                id: ProductModelId::new("fake/model").unwrap(),
                display_name: "Fake".to_string(),
                description: "test".to_string(),
                provider_id: ProviderId::new("fake").unwrap(),
                upstream_model_id: "upstream".to_string(),
                is_default: true,
                capabilities: ModelCapabilities {
                    context_window: 1,
                    max_output_tokens: 1,
                    supports_images: false,
                    supports_parallel_tool_calls: false,
                    supports_search_tool: false,
                    supports_reasoning_summaries: false,
                    reasoning_efforts: vec![ReasoningEffort::None],
                    base_instructions: "test".to_string(),
                },
            },
            provider: ProviderSpec {
                id: ProviderId::new("fake").unwrap(),
                display_name: "Fake".to_string(),
                credential_env: "FAKE_API_KEY".to_string(),
                transport: ProviderTransport::DirectResponses {
                    policy_id: DirectResponsesPolicyId::new("fake-responses").unwrap(),
                },
                kind: ProviderKind::ModelProvider,
                validation_policy: CredentialValidationPolicy::Eager,
            },
            credential: SensitiveString::new("secret".to_string()),
            codex_request,
        }
    }
}

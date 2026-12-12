use crate::error::CatalystError;
use crate::error::CatalystResult;
use crate::error::MODEL_NOT_REGISTERED;
use crate::error::MODEL_UNAVAILABLE;
use crate::error::REGISTRY_INVALID;
use crate::ids::AdapterId;
use crate::ids::DirectResponsesPolicyId;
use crate::ids::ProductModelId;
use crate::ids::ProviderId;
use codex_protocol::openai_models::ReasoningEffort;
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProviderKind {
    ModelProvider,
    SearchService,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CredentialValidationPolicy {
    Eager,
    DeferredUntilUse,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProviderTransport {
    Adapter { adapter_id: AdapterId },
    DirectResponses { policy_id: DirectResponsesPolicyId },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProviderSpec {
    pub id: ProviderId,
    pub display_name: String,
    pub credential_env: String,
    pub transport: ProviderTransport,
    pub kind: ProviderKind,
    pub validation_policy: CredentialValidationPolicy,
}

/// Data used to compose one provider into the runtime.
///
/// Keeping the endpoint and models beside the provider metadata prevents a
/// caller from accidentally building a registry from one set of models and a
/// transport from another set of endpoints. The endpoint is optional because
/// adapter implementations may own their endpoint policy.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProviderDefinition {
    pub provider: ProviderSpec,
    pub endpoint: Option<String>,
    pub models: Vec<ModelSpec>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProviderCatalog {
    pub providers: Vec<ProviderDefinition>,
    pub adapters: Vec<AdapterRegistration>,
    pub direct_responses: Vec<DirectResponsesRegistration>,
    model_roles: BTreeMap<String, ProductModelId>,
}

impl ProviderCatalog {
    pub fn new(
        providers: Vec<ProviderDefinition>,
        adapters: Vec<AdapterRegistration>,
        direct_responses: Vec<DirectResponsesRegistration>,
    ) -> CatalystResult<Self> {
        for definition in &providers {
            if let Some(endpoint) = &definition.endpoint
                && (endpoint.trim().is_empty()
                    || (!endpoint.starts_with("http://") && !endpoint.starts_with("https://"))
                    || endpoint.chars().any(char::is_whitespace))
            {
                return Err(registry_invalid("Invalid provider endpoint."));
            }
            if matches!(
                definition.provider.transport,
                ProviderTransport::DirectResponses { .. }
            ) && definition.endpoint.is_none()
            {
                return Err(registry_invalid(
                    "Direct Responses provider is missing an endpoint.",
                ));
            }
            if definition
                .models
                .iter()
                .any(|model| model.provider_id != definition.provider.id)
            {
                return Err(registry_invalid(
                    "Provider definition contains a model owned by another provider.",
                ));
            }
        }
        let catalog = Self {
            providers,
            adapters,
            direct_responses,
            model_roles: BTreeMap::new(),
        };
        // Validate the complete data set at the catalog boundary, before any
        // runtime component is constructed from it.
        catalog.registry()?;
        Ok(catalog)
    }

    pub fn with_model_roles(
        mut self,
        model_roles: BTreeMap<String, ProductModelId>,
    ) -> CatalystResult<Self> {
        let registry = self.registry()?;
        if model_roles.iter().any(|(role, model_id)| {
            role.is_empty()
                || !role
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
                || registry.route(model_id).is_err()
        }) {
            return Err(registry_invalid(
                "Model role references an invalid or unavailable model.",
            ));
        }
        self.model_roles = model_roles;
        Ok(self)
    }

    pub fn registry(&self) -> CatalystResult<ProviderRegistry> {
        ProviderRegistry::new(
            self.providers
                .iter()
                .map(|definition| definition.provider.clone())
                .collect(),
            self.providers
                .iter()
                .flat_map(|definition| definition.models.iter().cloned())
                .collect(),
            self.adapters.clone(),
            self.direct_responses.clone(),
        )
    }

    pub fn endpoint(&self, provider: &ProviderId) -> Option<&str> {
        self.providers
            .iter()
            .find(|definition| definition.provider.id == *provider)
            .and_then(|definition| definition.endpoint.as_deref())
    }

    pub fn model_role(&self, role: &str) -> Option<&ProductModelId> {
        self.model_roles.get(role)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModelCapabilities {
    pub context_window: i64,
    pub max_output_tokens: u32,
    pub supports_images: bool,
    pub supports_parallel_tool_calls: bool,
    pub supports_search_tool: bool,
    /// Whether the upstream emits `response.reasoning_summary_*` events when the request asks for
    /// them. Core only sends `reasoning.summary` when this is set, and without it a high-effort turn
    /// streams nothing between `response.in_progress` and the first output token — the connection
    /// sits idle long enough to be culled, which surfaces as a reconnect loop.
    pub supports_reasoning_summaries: bool,
    pub reasoning_efforts: Vec<ReasoningEffort>,
    pub base_instructions: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModelSpec {
    pub id: ProductModelId,
    pub display_name: String,
    pub description: String,
    pub provider_id: ProviderId,
    pub upstream_model_id: String,
    pub is_default: bool,
    pub capabilities: ModelCapabilities,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdapterRegistration {
    pub id: AdapterId,
    pub production_ready: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DirectResponsesRegistration {
    pub id: DirectResponsesPolicyId,
    pub production_ready: bool,
}

#[derive(Clone, Debug)]
pub struct ProviderRegistry {
    providers: BTreeMap<ProviderId, ProviderSpec>,
    models: BTreeMap<ProductModelId, ModelSpec>,
    adapters: BTreeMap<AdapterId, AdapterRegistration>,
    direct_responses: BTreeMap<DirectResponsesPolicyId, DirectResponsesRegistration>,
}

#[derive(Clone, Copy, Debug)]
pub struct ModelRoute<'a> {
    pub model: &'a ModelSpec,
    pub provider: &'a ProviderSpec,
    pub transport: &'a ProviderTransport,
}

impl ProviderRegistry {
    pub fn new(
        providers: Vec<ProviderSpec>,
        models: Vec<ModelSpec>,
        adapters: Vec<AdapterRegistration>,
        direct_responses: Vec<DirectResponsesRegistration>,
    ) -> CatalystResult<Self> {
        let mut adapter_map = BTreeMap::new();
        for adapter in adapters {
            if adapter_map.insert(adapter.id.clone(), adapter).is_some() {
                return Err(registry_invalid("Duplicate adapter identifier."));
            }
        }

        let mut direct_responses_map = BTreeMap::new();
        for registration in direct_responses {
            if direct_responses_map
                .insert(registration.id.clone(), registration)
                .is_some()
            {
                return Err(registry_invalid(
                    "Duplicate direct Responses policy identifier.",
                ));
            }
        }

        let mut provider_map = BTreeMap::new();
        for provider in providers {
            if !valid_environment_name(&provider.credential_env) {
                return Err(registry_invalid(
                    "Invalid provider credential environment name.",
                ));
            }
            if provider_map.insert(provider.id.clone(), provider).is_some() {
                return Err(registry_invalid("Duplicate provider identifier."));
            }
        }

        let mut model_map = BTreeMap::new();
        for model in models {
            let Some(provider) = provider_map.get(&model.provider_id) else {
                return Err(registry_invalid("Model references an unknown provider."));
            };
            match &provider.transport {
                ProviderTransport::Adapter { adapter_id } => {
                    if !adapter_map.contains_key(adapter_id) {
                        return Err(registry_invalid(
                            "Provider references an unregistered adapter.",
                        ));
                    }
                }
                ProviderTransport::DirectResponses { policy_id } => {
                    if !direct_responses_map.contains_key(policy_id) {
                        return Err(registry_invalid(
                            "Provider references an unregistered direct Responses policy.",
                        ));
                    }
                }
            }
            if model.id.provider_namespace() != model.provider_id.as_str() {
                return Err(registry_invalid(
                    "Model namespace does not match its provider.",
                ));
            }
            if model.capabilities.context_window <= 0
                || model.capabilities.max_output_tokens == 0
                || model.capabilities.reasoning_efforts.is_empty()
            {
                return Err(registry_invalid(
                    "Model capabilities contain an invalid value.",
                ));
            }
            if model_map.insert(model.id.clone(), model).is_some() {
                return Err(registry_invalid("Duplicate product model identifier."));
            }
        }

        let registry = Self {
            providers: provider_map,
            models: model_map,
            adapters: adapter_map,
            direct_responses: direct_responses_map,
        };
        let active_count = registry.active_models().count();
        let active_default_count = registry
            .active_models()
            .filter(|model| model.is_default)
            .count();
        if active_count > 0 && active_default_count != 1 {
            return Err(registry_invalid(
                "Active model set must contain exactly one default.",
            ));
        }
        Ok(registry)
    }

    pub fn providers(&self) -> impl Iterator<Item = &ProviderSpec> {
        self.providers.values()
    }

    pub fn active_models(&self) -> impl Iterator<Item = &ModelSpec> {
        self.models.values().filter(|model| {
            let provider = self
                .providers
                .get(&model.provider_id)
                .expect("registry validation guarantees a model provider");
            match &provider.transport {
                ProviderTransport::Adapter { adapter_id } => self
                    .adapters
                    .get(adapter_id)
                    .is_some_and(|adapter| adapter.production_ready),
                ProviderTransport::DirectResponses { policy_id } => self
                    .direct_responses
                    .get(policy_id)
                    .is_some_and(|policy| policy.production_ready),
            }
        })
    }

    pub fn active_provider_models(&self) -> impl Iterator<Item = (&ProviderSpec, Vec<&ModelSpec>)> {
        self.providers.values().filter_map(move |provider| {
            let models = self
                .active_models()
                .filter(|model| model.provider_id == provider.id)
                .collect::<Vec<_>>();
            (!models.is_empty()).then_some((provider, models))
        })
    }

    pub fn default_model(&self) -> Option<&ModelSpec> {
        self.active_models().find(|model| model.is_default)
    }

    pub fn provider(&self, id: &ProviderId) -> Option<&ProviderSpec> {
        self.providers.get(id)
    }

    pub fn model(&self, id: &ProductModelId) -> Option<&ModelSpec> {
        self.models.get(id)
    }

    pub fn route(&self, id: &ProductModelId) -> CatalystResult<ModelRoute<'_>> {
        let Some(model) = self.model(id) else {
            return Err(CatalystError::new(
                MODEL_NOT_REGISTERED,
                format!("Model {id} is not registered."),
                Some("Open /model to choose an available model.".to_string()),
            ));
        };
        let provider = self
            .provider(&model.provider_id)
            .expect("registry validation guarantees a model provider");
        let production_ready = match &provider.transport {
            ProviderTransport::Adapter { adapter_id } => {
                self.adapters
                    .get(adapter_id)
                    .expect("registry validation guarantees a model adapter")
                    .production_ready
            }
            ProviderTransport::DirectResponses { policy_id } => {
                self.direct_responses
                    .get(policy_id)
                    .expect("registry validation guarantees a direct Responses policy")
                    .production_ready
            }
        };
        if !production_ready {
            return Err(CatalystError::new(
                MODEL_UNAVAILABLE,
                format!("Model {id} is not available."),
                Some("Open /model to choose an available model.".to_string()),
            ));
        }
        Ok(ModelRoute {
            model,
            provider,
            transport: &provider.transport,
        })
    }
}

fn valid_environment_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.first().is_some_and(u8::is_ascii_uppercase)
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || *byte == b'_')
}

fn registry_invalid(message: &str) -> CatalystError {
    CatalystError::new(
        REGISTRY_INVALID,
        message,
        Some("Fix the embedded provider registry.".to_string()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::MODEL_NOT_REGISTERED;
    use crate::error::MODEL_UNAVAILABLE;
    use crate::error::REGISTRY_INVALID;
    use crate::ids::AdapterId;
    use crate::ids::DirectResponsesPolicyId;
    use crate::ids::ProductModelId;
    use crate::ids::ProviderId;
    use codex_protocol::openai_models::ReasoningEffort;

    fn provider(id: &str, environment: &str, adapter: &str) -> ProviderSpec {
        ProviderSpec {
            id: ProviderId::new(id).unwrap(),
            display_name: format!("{id} provider"),
            credential_env: environment.to_string(),
            transport: ProviderTransport::Adapter {
                adapter_id: AdapterId::new(adapter).unwrap(),
            },
            kind: ProviderKind::ModelProvider,
            validation_policy: CredentialValidationPolicy::Eager,
        }
    }

    fn adapter(id: &str, production_ready: bool) -> AdapterRegistration {
        AdapterRegistration {
            id: AdapterId::new(id).unwrap(),
            production_ready,
        }
    }

    fn model(id: &str, provider_id: &str, _adapter_id: &str, is_default: bool) -> ModelSpec {
        ModelSpec {
            id: ProductModelId::new(id).unwrap(),
            display_name: id.to_string(),
            description: "test model".to_string(),
            provider_id: ProviderId::new(provider_id).unwrap(),
            upstream_model_id: "upstream-model".to_string(),
            is_default,
            capabilities: ModelCapabilities {
                context_window: 128_000,
                max_output_tokens: 16_384,
                supports_images: false,
                supports_parallel_tool_calls: true,
                supports_search_tool: false,
                supports_reasoning_summaries: false,
                reasoning_efforts: vec![ReasoningEffort::Medium],
                base_instructions: "test instructions".to_string(),
            },
        }
    }

    fn assert_invalid(result: Result<ProviderRegistry, crate::error::CatalystError>) {
        assert_eq!(result.unwrap_err().code(), REGISTRY_INVALID);
    }

    #[test]
    fn duplicate_provider_ids_are_rejected() {
        assert_invalid(ProviderRegistry::new(
            vec![
                provider("fake", "FAKE_API_KEY", "fake-adapter"),
                provider("fake", "OTHER_API_KEY", "fake-adapter"),
            ],
            vec![],
            vec![],
            vec![],
        ));
    }

    #[test]
    fn duplicate_model_ids_are_rejected() {
        assert_invalid(ProviderRegistry::new(
            vec![provider("fake", "FAKE_API_KEY", "fake-adapter")],
            vec![
                model("fake/model", "fake", "fake-adapter", true),
                model("fake/model", "fake", "fake-adapter", false),
            ],
            vec![adapter("fake-adapter", true)],
            vec![],
        ));
    }

    #[test]
    fn unknown_model_providers_are_rejected() {
        assert_invalid(ProviderRegistry::new(
            vec![provider("fake", "FAKE_API_KEY", "fake-adapter")],
            vec![model("ghost/model", "ghost", "ghost-adapter", true)],
            vec![adapter("ghost-adapter", true)],
            vec![],
        ));
    }

    #[test]
    fn model_namespace_mismatch_is_rejected() {
        assert_invalid(ProviderRegistry::new(
            vec![provider("fake", "FAKE_API_KEY", "fake-adapter")],
            vec![model("other/model", "fake", "fake-adapter", true)],
            vec![adapter("fake-adapter", true)],
            vec![],
        ));
    }

    #[test]
    fn invalid_or_empty_environment_names_are_rejected() {
        for environment in ["", "lowercase", "BAD-NAME", "9STARTS_WITH_DIGIT"] {
            assert_invalid(ProviderRegistry::new(
                vec![provider("fake", environment, "fake-adapter")],
                vec![],
                vec![],
                vec![],
            ));
        }
    }

    #[test]
    fn missing_adapter_registration_is_rejected() {
        assert_invalid(ProviderRegistry::new(
            vec![provider("fake", "FAKE_API_KEY", "fake-adapter")],
            vec![model("fake/model", "fake", "fake-adapter", true)],
            vec![],
            vec![],
        ));
    }

    #[test]
    fn active_models_require_exactly_one_default() {
        assert_invalid(ProviderRegistry::new(
            vec![provider("fake", "FAKE_API_KEY", "fake-adapter")],
            vec![model("fake/model", "fake", "fake-adapter", false)],
            vec![adapter("fake-adapter", true)],
            vec![],
        ));
        assert_invalid(ProviderRegistry::new(
            vec![provider("fake", "FAKE_API_KEY", "fake-adapter")],
            vec![
                model("fake/alpha", "fake", "fake-adapter", true),
                model("fake/beta", "fake", "fake-adapter", true),
            ],
            vec![adapter("fake-adapter", true)],
            vec![],
        ));
    }

    #[test]
    fn provider_only_registry_is_valid_but_not_activated() {
        let registry = ProviderRegistry::new(
            vec![provider("fake", "FAKE_API_KEY", "fake-adapter")],
            vec![],
            vec![],
            vec![],
        )
        .unwrap();
        assert_eq!(registry.active_models().count(), 0);
        assert!(registry.default_model().is_none());
    }

    #[test]
    fn routes_unknown_inactive_and_ready_models() {
        let registry = ProviderRegistry::new(
            vec![
                provider("cold", "COLD_API_KEY", "cold-adapter"),
                provider("fake", "FAKE_API_KEY", "fake-adapter"),
            ],
            vec![
                model("cold/model", "cold", "cold-adapter", false),
                model("fake/model", "fake", "fake-adapter", true),
            ],
            vec![
                adapter("cold-adapter", false),
                adapter("fake-adapter", true),
            ],
            vec![],
        )
        .unwrap();

        let unknown = registry
            .route(&ProductModelId::new("fake/missing").unwrap())
            .unwrap_err();
        assert_eq!(unknown.code(), MODEL_NOT_REGISTERED);

        let inactive = registry
            .route(&ProductModelId::new("cold/model").unwrap())
            .unwrap_err();
        assert_eq!(inactive.code(), MODEL_UNAVAILABLE);

        let ready = registry
            .route(&ProductModelId::new("fake/model").unwrap())
            .unwrap();
        assert_eq!(ready.model.id.as_str(), "fake/model");
        assert_eq!(ready.provider.id.as_str(), "fake");
        assert_eq!(
            ready.transport,
            &ProviderTransport::Adapter {
                adapter_id: AdapterId::new("fake-adapter").unwrap()
            }
        );
    }

    #[test]
    fn direct_responses_routes_require_a_ready_registered_policy() {
        let provider = ProviderSpec {
            id: ProviderId::new("qwen").unwrap(),
            display_name: "Qwen".to_string(),
            credential_env: "CATALYST_QWEN_API_KEY".to_string(),
            transport: ProviderTransport::DirectResponses {
                policy_id: DirectResponsesPolicyId::new("qwen-openai-responses").unwrap(),
            },
            kind: ProviderKind::ModelProvider,
            validation_policy: CredentialValidationPolicy::Eager,
        };
        let model = ModelSpec {
            id: ProductModelId::new("qwen/qwen3.8-max").unwrap(),
            display_name: "Qwen3.8 Max".to_string(),
            description: "test model".to_string(),
            provider_id: ProviderId::new("qwen").unwrap(),
            upstream_model_id: "qwen3.8-max".to_string(),
            is_default: true,
            capabilities: ModelCapabilities {
                context_window: 272_000,
                max_output_tokens: 65_536,
                supports_images: true,
                supports_parallel_tool_calls: false,
                supports_search_tool: false,
                supports_reasoning_summaries: false,
                reasoning_efforts: vec![ReasoningEffort::High],
                base_instructions: "test instructions".to_string(),
            },
        };
        let policy_id = DirectResponsesPolicyId::new("qwen-openai-responses").unwrap();

        assert_invalid(ProviderRegistry::new(
            vec![provider.clone()],
            vec![model.clone()],
            vec![],
            vec![],
        ));
        let inactive = ProviderRegistry::new(
            vec![provider.clone()],
            vec![model.clone()],
            vec![],
            vec![DirectResponsesRegistration {
                id: policy_id.clone(),
                production_ready: false,
            }],
        )
        .unwrap();
        assert_eq!(
            inactive.route(&model.id).unwrap_err().code(),
            MODEL_UNAVAILABLE
        );

        let ready = ProviderRegistry::new(
            vec![provider],
            vec![model.clone()],
            vec![],
            vec![DirectResponsesRegistration {
                id: policy_id.clone(),
                production_ready: true,
            }],
        )
        .unwrap();
        let route = ready.route(&model.id).unwrap();
        assert_eq!(
            route.transport,
            &ProviderTransport::DirectResponses { policy_id }
        );
    }

    #[test]
    fn catalog_routes_arbitrary_provider_models_without_provider_code() {
        let provider = provider("arbitrary", "ARBITRARY_API_KEY", "arbitrary-adapter");
        let first = model("arbitrary/alpha", "arbitrary", "arbitrary-adapter", true);
        let second = model("arbitrary/beta", "arbitrary", "arbitrary-adapter", false);
        let catalog = ProviderCatalog::new(
            vec![ProviderDefinition {
                provider,
                endpoint: Some("https://provider.example.test/v1".to_string()),
                models: vec![first.clone(), second.clone()],
            }],
            vec![adapter("arbitrary-adapter", true)],
            vec![],
        )
        .unwrap();

        let registry = catalog.registry().unwrap();
        let route = registry.route(&second.id).unwrap();
        assert_eq!(route.model.upstream_model_id, "upstream-model");
        assert_eq!(
            catalog.endpoint(&ProviderId::new("arbitrary").unwrap()),
            Some("https://provider.example.test/v1")
        );
    }
}

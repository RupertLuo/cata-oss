//! Pure TOML parsing and catalog invariant validation.

use super::COMPACT_MODEL_ROLE;
use super::SCHEDULE_TEXT_MODEL_ROLE;
use super::SCHEDULE_VISION_MODEL_ROLE;
use super::TITLE_MODEL_ROLE;
use super::invalid_catalog;
use super::schema::LocalCatalogFile;
use super::schema::LocalModel;
use super::schema::LocalProviderKind;
use super::schema::LocalTransport;
use catalyst_provider_core::error::CatalystResult;
use catalyst_provider_core::ids::AdapterId;
use catalyst_provider_core::ids::DirectResponsesPolicyId;
use catalyst_provider_core::ids::ProductModelId;
use catalyst_provider_core::ids::ProviderId;
use catalyst_provider_core::provider_registry::AdapterRegistration;
use catalyst_provider_core::provider_registry::CredentialValidationPolicy;
use catalyst_provider_core::provider_registry::DirectResponsesRegistration;
use catalyst_provider_core::provider_registry::ModelCapabilities;
use catalyst_provider_core::provider_registry::ModelSpec;
use catalyst_provider_core::provider_registry::ProviderCatalog;
use catalyst_provider_core::provider_registry::ProviderDefinition;
use catalyst_provider_core::provider_registry::ProviderKind;
use catalyst_provider_core::provider_registry::ProviderSpec;
use catalyst_provider_core::provider_registry::ProviderTransport;
use codex_protocol::openai_models::ReasoningEffort;
use std::collections::BTreeMap;
use url::Url;

const CATALOG_VERSION: u32 = 2;
const MAX_USAGE_PROVIDER_ID_LEN: usize = 64;
const MAX_USAGE_MODEL_ID_LEN: usize = 128;

pub fn parse_provider_catalog_toml(
    contents: &str,
    base_instructions: &str,
) -> CatalystResult<ProviderCatalog> {
    let file = toml::from_str::<LocalCatalogFile>(contents).map_err(|_| invalid_catalog())?;
    if file.version != CATALOG_VERSION || file.providers.is_empty() {
        return Err(invalid_catalog());
    }

    let model_roles = BTreeMap::from([
        (
            COMPACT_MODEL_ROLE.to_string(),
            parse_model_id(file.model_roles.compact)?,
        ),
        (
            TITLE_MODEL_ROLE.to_string(),
            parse_model_id(file.model_roles.title)?,
        ),
        (
            SCHEDULE_TEXT_MODEL_ROLE.to_string(),
            parse_model_id(file.model_roles.schedule_text)?,
        ),
        (
            SCHEDULE_VISION_MODEL_ROLE.to_string(),
            parse_model_id(file.model_roles.schedule_vision)?,
        ),
    ]);
    let mut definitions = Vec::with_capacity(file.providers.len());
    let mut adapters = Vec::new();
    let mut direct_responses = Vec::new();
    for local in file.providers {
        if local.id.len() > MAX_USAGE_PROVIDER_ID_LEN {
            return Err(invalid_catalog());
        }
        let provider_id = ProviderId::new(local.id).map_err(|_| invalid_catalog())?;
        let transport = match local.transport {
            LocalTransport::Responses => {
                if local.adapter_id.is_some() {
                    return Err(invalid_catalog());
                }
                let policy_id = local
                    .policy_id
                    .unwrap_or_else(|| format!("{}-responses", provider_id.as_str()));
                let policy_id =
                    DirectResponsesPolicyId::new(policy_id).map_err(|_| invalid_catalog())?;
                direct_responses.push(DirectResponsesRegistration {
                    id: policy_id.clone(),
                    production_ready: local.production_ready,
                });
                ProviderTransport::DirectResponses { policy_id }
            }
            LocalTransport::Adapter => {
                if local.policy_id.is_some() {
                    return Err(invalid_catalog());
                }
                let adapter_id = AdapterId::new(local.adapter_id.ok_or_else(invalid_catalog)?)
                    .map_err(|_| invalid_catalog())?;
                adapters.push(AdapterRegistration {
                    id: adapter_id.clone(),
                    production_ready: local.production_ready,
                });
                ProviderTransport::Adapter { adapter_id }
            }
        };
        let endpoint = match local.base_url {
            Some(base_url) => Some(validate_endpoint(base_url)?),
            None if matches!(transport, ProviderTransport::DirectResponses { .. }) => {
                return Err(invalid_catalog());
            }
            None => None,
        };
        let models = local
            .models
            .into_iter()
            .map(|model| parse_model(model, &provider_id, base_instructions))
            .collect::<CatalystResult<Vec<_>>>()?;
        definitions.push(ProviderDefinition {
            provider: ProviderSpec {
                id: provider_id,
                display_name: local.display_name,
                credential_env: local.credential_env,
                transport,
                kind: match local.kind {
                    LocalProviderKind::ModelProvider => ProviderKind::ModelProvider,
                    LocalProviderKind::SearchService => ProviderKind::SearchService,
                },
                validation_policy: match local.kind {
                    LocalProviderKind::ModelProvider => CredentialValidationPolicy::Eager,
                    LocalProviderKind::SearchService => {
                        CredentialValidationPolicy::DeferredUntilUse
                    }
                },
            },
            endpoint,
            models,
        });
    }
    ProviderCatalog::new(definitions, adapters, direct_responses)?.with_model_roles(model_roles)
}

fn parse_model_id(value: String) -> CatalystResult<ProductModelId> {
    if value.len() > MAX_USAGE_MODEL_ID_LEN {
        return Err(invalid_catalog());
    }
    ProductModelId::new(value).map_err(|_| invalid_catalog())
}

fn parse_model(
    local: LocalModel,
    provider_id: &ProviderId,
    base_instructions: &str,
) -> CatalystResult<ModelSpec> {
    if local.id.len() > MAX_USAGE_MODEL_ID_LEN {
        return Err(invalid_catalog());
    }
    let id = ProductModelId::new(local.id).map_err(|_| invalid_catalog())?;
    let reasoning_efforts = local
        .capabilities
        .reasoning_efforts
        .into_iter()
        .map(parse_reasoning_effort)
        .collect::<CatalystResult<Vec<_>>>()?;
    Ok(ModelSpec {
        id,
        display_name: local.display_name,
        description: local.description,
        provider_id: provider_id.clone(),
        upstream_model_id: local.upstream_model_id,
        is_default: local.is_default,
        capabilities: ModelCapabilities {
            context_window: local.capabilities.context_window,
            max_output_tokens: local.capabilities.max_output_tokens,
            supports_images: local.capabilities.supports_images,
            supports_parallel_tool_calls: local.capabilities.supports_parallel_tool_calls,
            supports_search_tool: local.capabilities.supports_search_tool,
            supports_reasoning_summaries: local.capabilities.supports_reasoning_summaries,
            reasoning_efforts,
            base_instructions: base_instructions.to_string(),
        },
    })
}

fn parse_reasoning_effort(value: String) -> CatalystResult<ReasoningEffort> {
    match value.as_str() {
        "none" => Ok(ReasoningEffort::None),
        "minimal" => Ok(ReasoningEffort::Minimal),
        "low" => Ok(ReasoningEffort::Low),
        "medium" => Ok(ReasoningEffort::Medium),
        "high" => Ok(ReasoningEffort::High),
        "xhigh" => Ok(ReasoningEffort::XHigh),
        value
            if value
                .strip_prefix("custom:")
                .is_some_and(|value| !value.is_empty()) =>
        {
            Ok(ReasoningEffort::Custom(
                value.strip_prefix("custom:").unwrap().to_string(),
            ))
        }
        _ => Err(invalid_catalog()),
    }
}

fn validate_endpoint(value: String) -> CatalystResult<String> {
    let parsed = Url::parse(&value).map_err(|_| invalid_catalog())?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || parsed.username() != ""
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || value.chars().any(char::is_whitespace)
    {
        return Err(invalid_catalog());
    }
    Ok(value.trim_end_matches('/').to_string())
}

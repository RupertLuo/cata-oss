use crate::deepseek;
use crate::direct_responses::DirectResponsesPolicy;
use crate::direct_responses::generic::GenericDirectResponsesPolicy;
use crate::direct_responses::generic::HeaderForwarding;
use crate::openai;
use crate::qwen;
use catalyst_credentials::redaction::MODEL_SERVICE;
use catalyst_provider_core::error::CatalystError;
use catalyst_provider_core::error::CatalystResult;
use catalyst_provider_core::error::DIRECT_RESPONSES_NOT_AVAILABLE;
use catalyst_provider_core::provider_registry::ProviderCatalog;
use catalyst_provider_core::provider_registry::ProviderTransport;

/// Compose direct Responses policies from the catalog. Named policies retain their measured
/// compatibility behavior; a standard catalog entry needs no provider-specific Rust module.
pub fn direct_responses_policies(
    catalog: &ProviderCatalog,
) -> CatalystResult<Vec<std::sync::Arc<dyn DirectResponsesPolicy>>> {
    direct_responses_policies_with_overrides(catalog, None)
}

pub fn direct_responses_policies_with_overrides(
    catalog: &ProviderCatalog,
    deepseek_base_url_resolver: Option<std::sync::Arc<dyn Fn() -> String + Send + Sync>>,
) -> CatalystResult<Vec<std::sync::Arc<dyn DirectResponsesPolicy>>> {
    catalog
        .direct_responses
        .iter()
        .map(|registration| {
            let definition = catalog
                .providers
                .iter()
                .find(|definition| {
                    matches!(
                        &definition.provider.transport,
                        ProviderTransport::DirectResponses { policy_id }
                            if policy_id == &registration.id
                    )
                })
                .ok_or_else(|| {
                    CatalystError::new(
                        DIRECT_RESPONSES_NOT_AVAILABLE,
                        format!(
                            "Direct Responses policy {} has no provider.",
                            registration.id
                        ),
                        Some("Fix the local provider catalog.".to_string()),
                    )
                })?;
            let endpoint = definition.endpoint.as_deref().ok_or_else(|| {
                CatalystError::new(
                    DIRECT_RESPONSES_NOT_AVAILABLE,
                    format!(
                        "Direct Responses policy {} has no endpoint.",
                        registration.id
                    ),
                    Some("Fix the local provider catalog.".to_string()),
                )
            })?;
            let policy: std::sync::Arc<dyn DirectResponsesPolicy> = match registration.id.as_str() {
                deepseek::POLICY_ID => match &deepseek_base_url_resolver {
                    Some(resolver) => std::sync::Arc::new(
                        deepseek::policy::DeepSeekPolicy::new_dynamic(resolver.clone()),
                    ),
                    None => std::sync::Arc::new(deepseek::policy::DeepSeekPolicy::new(endpoint)),
                },
                qwen::POLICY_ID => std::sync::Arc::new(qwen::policy::QwenPolicy::new(endpoint)),
                openai::POLICY_ID => {
                    std::sync::Arc::new(openai::policy::OpenAiPolicy::new(endpoint))
                }
                _ => std::sync::Arc::new(GenericDirectResponsesPolicy::new(
                    registration.id.clone(),
                    endpoint,
                    MODEL_SERVICE,
                    HeaderForwarding::AllSafe,
                    None,
                )),
            };
            Ok(policy)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use catalyst_provider_core::ids::DirectResponsesPolicyId;

    #[test]
    fn catalog_entries_select_named_and_generic_policies() {
        let catalog = crate::catalog::parse_provider_catalog_toml(
            include_str!("../../../../example.toml"),
            "instructions",
        )
        .unwrap();
        let policies = direct_responses_policies(&catalog).unwrap();
        assert_eq!(policies.len(), 1);
        assert!(policies.iter().any(|policy| {
            policy.id() == &DirectResponsesPolicyId::new(crate::deepseek::POLICY_ID).unwrap()
        }));
    }
}

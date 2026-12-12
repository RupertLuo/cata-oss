use std::collections::BTreeSet;

use catalyst_protocol::ProviderListResponse;

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct CanonicalModelCatalog {
    pub(super) pairs: BTreeSet<(String, String)>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct ModelIdentity {
    pub(super) provider_id: String,
    pub(super) model_id: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct UsageDetailCapabilities {
    pub(super) cache: bool,
    pub(super) reasoning: bool,
}

const USAGE_DETAIL_PROVIDERS: &[&str] = &["qwen", "openai"];

impl UsageDetailCapabilities {
    pub(super) fn for_provider(provider_id: &str) -> Self {
        let details_available = USAGE_DETAIL_PROVIDERS.contains(&provider_id);
        Self {
            cache: details_available,
            reasoning: details_available,
        }
    }
}

impl CanonicalModelCatalog {
    pub fn from_provider_list(response: &ProviderListResponse) -> Self {
        let pairs = response
            .model_providers
            .iter()
            .flat_map(|provider| {
                provider
                    .models
                    .iter()
                    .map(|model| (provider.id.clone(), model.id.clone()))
            })
            .collect();
        Self { pairs }
    }

    fn contains(&self, identity: &ModelIdentity) -> bool {
        self.pairs
            .contains(&(identity.provider_id.clone(), identity.model_id.clone()))
    }

    pub(super) fn resolve(&self, identity: &ModelIdentity) -> Option<ModelIdentity> {
        if self.contains(identity) {
            return Some(identity.clone());
        }
        let mut matches = self
            .pairs
            .iter()
            .filter(|(_, model_id)| *model_id == identity.model_id);
        let (provider_id, model_id) = matches.next()?;
        if matches.next().is_some() {
            return None;
        }
        Some(ModelIdentity {
            provider_id: provider_id.clone(),
            model_id: model_id.clone(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::UsageDetailCapabilities;

    #[test]
    fn provider_usage_detail_capabilities_follow_policy() {
        let cases = [
            ("openai", true),
            ("qwen", true),
            ("deepseek", false),
            ("unknown-provider", false),
        ];

        for (provider_id, expected) in cases {
            assert_eq!(
                UsageDetailCapabilities::for_provider(provider_id),
                UsageDetailCapabilities {
                    cache: expected,
                    reasoning: expected,
                },
                "provider {provider_id}"
            );
        }
    }
}

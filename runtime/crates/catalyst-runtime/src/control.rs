use std::collections::BTreeMap;
use std::sync::Arc;

use codex_utils_sensitive_string::SensitiveString;

use crate::credential_resolver::PrivateCredentialStatus;
use crate::credential_validation::CredentialMutationResult;
use crate::credential_validation::CredentialService;
use crate::error::CatalystError;
use crate::error::CatalystResult;
use crate::error::MODEL_UNAVAILABLE;
use crate::error::PROVIDER_UNAVAILABLE;
use crate::ids::ProviderId;
use crate::provider_registry::ProviderKind;
use crate::provider_registry::ProviderRegistry;
use crate::provider_registry::ProviderSpec;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelSnapshot {
    pub id: String,
    pub display_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelProviderSnapshot {
    pub id: String,
    pub display_name: String,
    pub environment_variable: String,
    pub selectable: bool,
    pub credential_status: PrivateCredentialStatus,
    pub models: Vec<ModelSnapshot>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchServiceSnapshot {
    pub id: String,
    pub display_name: String,
    pub credential_status: PrivateCredentialStatus,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderSnapshot {
    pub default_model: String,
    pub model_providers: Vec<ModelProviderSnapshot>,
    pub search_services: Vec<SearchServiceSnapshot>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CredentialSnapshot {
    pub provider_id: String,
    pub display_name: String,
    pub group: ProviderKind,
    pub environment_variable: String,
    pub status: PrivateCredentialStatus,
    pub base_url: Option<String>,
    pub default_base_url: Option<String>,
}

#[derive(Debug)]
pub struct CatalystControlService {
    registry: Arc<ProviderRegistry>,
    credentials: Arc<CredentialService>,
    default_endpoints: BTreeMap<ProviderId, String>,
}

impl CatalystControlService {
    pub fn new(registry: Arc<ProviderRegistry>, credentials: Arc<CredentialService>) -> Self {
        Self {
            registry,
            credentials,
            default_endpoints: BTreeMap::new(),
        }
    }

    pub fn with_default_endpoints(
        mut self,
        default_endpoints: BTreeMap<ProviderId, String>,
    ) -> Self {
        self.default_endpoints = default_endpoints;
        self
    }

    pub fn provider_snapshot(&self) -> CatalystResult<ProviderSnapshot> {
        let default_model = self
            .registry
            .default_model()
            .map(|model| model.id.to_string())
            .ok_or_else(|| {
                CatalystError::new(
                    MODEL_UNAVAILABLE,
                    "The Catalyst model catalog is unavailable.",
                    Some("Enable at least one production provider adapter.".to_string()),
                )
            })?;
        let mut model_providers = Vec::new();
        let mut search_services = Vec::new();

        for provider in self.registry.providers() {
            let credential_status = self.credentials.credential_status(provider)?;
            match provider.kind {
                ProviderKind::ModelProvider => {
                    let models = self
                        .registry
                        .active_models()
                        .filter(|model| model.provider_id == provider.id)
                        .map(|model| ModelSnapshot {
                            id: model.id.to_string(),
                            display_name: model.display_name.clone(),
                        })
                        .collect::<Vec<_>>();
                    model_providers.push(ModelProviderSnapshot {
                        id: provider.id.to_string(),
                        display_name: provider.display_name.clone(),
                        environment_variable: provider.credential_env.clone(),
                        selectable: !models.is_empty(),
                        credential_status,
                        models,
                    });
                }
                ProviderKind::SearchService => {
                    search_services.push(SearchServiceSnapshot {
                        id: provider.id.to_string(),
                        display_name: provider.display_name.clone(),
                        credential_status,
                    });
                }
            }
        }

        Ok(ProviderSnapshot {
            default_model,
            model_providers,
            search_services,
        })
    }

    pub fn credential_snapshot(&self) -> CatalystResult<Vec<CredentialSnapshot>> {
        self.registry
            .providers()
            .map(|provider| {
                Ok(CredentialSnapshot {
                    provider_id: provider.id.to_string(),
                    display_name: provider.display_name.clone(),
                    group: provider.kind,
                    environment_variable: provider.credential_env.clone(),
                    status: self.credentials.credential_status(provider)?,
                    base_url: self.credentials.stored_base_url(provider)?,
                    default_base_url: self.default_endpoints.get(&provider.id).cloned(),
                })
            })
            .collect()
    }

    pub fn status(&self, provider_id: &str) -> CatalystResult<PrivateCredentialStatus> {
        let provider = self.provider(provider_id)?;
        self.credentials.credential_status(provider)
    }

    pub async fn store_credential(
        &self,
        provider_id: &str,
        value: SensitiveString,
    ) -> CatalystResult<CredentialMutationResult> {
        self.store_credential_with_base_url(provider_id, value, None)
            .await
    }

    pub async fn store_credential_with_base_url(
        &self,
        provider_id: &str,
        value: SensitiveString,
        base_url: Option<String>,
    ) -> CatalystResult<CredentialMutationResult> {
        let provider = self.provider(provider_id)?;
        self.credentials
            .store_credential_with_base_url(provider, value, base_url)
            .await
    }

    pub async fn revalidate_credential(
        &self,
        provider_id: &str,
    ) -> CatalystResult<CredentialMutationResult> {
        let provider = self.provider(provider_id)?;
        self.credentials.revalidate_credential(provider).await
    }

    pub async fn delete_credential(&self, provider_id: &str) -> CatalystResult<()> {
        let provider = self.provider(provider_id)?;
        self.credentials.delete_credential(provider).await
    }

    fn provider(&self, provider_id: &str) -> CatalystResult<&ProviderSpec> {
        let provider_id = ProviderId::new(provider_id).ok();
        provider_id
            .as_ref()
            .and_then(|provider_id| self.registry.provider(provider_id))
            .ok_or_else(|| {
                CatalystError::new(
                    PROVIDER_UNAVAILABLE,
                    "The selected credential provider is unavailable.",
                    Some("Refresh the provider list and try again.".to_string()),
                )
            })
    }
}

#[cfg(test)]
mod tests {
    use crate::credential_resolver::PrivateCredentialStatus;
    use crate::test_support::test_control_service;
    use codex_utils_sensitive_string::SensitiveString;

    fn sensitive(value: &str) -> SensitiveString {
        SensitiveString::new(value.to_string())
    }

    #[test]
    fn provider_snapshot_groups_active_models_and_tavily() {
        let service = test_control_service();

        let snapshot = service.provider_snapshot().unwrap();

        assert_eq!(snapshot.default_model, "deepseek/deepseek-v4-pro");
        assert!(
            snapshot
                .model_providers
                .iter()
                .any(|provider| { provider.id == "qwen" && provider.selectable })
        );
        assert!(
            snapshot
                .model_providers
                .iter()
                .any(|provider| { provider.id == "deepseek" && provider.selectable })
        );
        assert!(
            snapshot
                .search_services
                .iter()
                .any(|service| service.id == "tavily")
        );
    }

    #[test]
    fn credential_snapshot_contains_status_but_no_value() {
        let service = test_control_service();

        let snapshot = service.credential_snapshot().unwrap();
        let debug = format!("{snapshot:?}");

        assert!(!debug.contains("secret-value"));
    }

    #[tokio::test]
    async fn credential_mutations_are_provider_scoped() {
        let service = test_control_service();

        service
            .store_credential("deepseek", sensitive("new-key"))
            .await
            .unwrap();
        service.delete_credential("deepseek").await.unwrap();

        assert_eq!(
            service.status("qwen").unwrap(),
            PrivateCredentialStatus::Verified
        );
    }
}

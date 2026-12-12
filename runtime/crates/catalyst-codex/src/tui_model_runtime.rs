use crate::control::CatalystControlService;
use crate::control::CredentialSnapshot;
use crate::credential_resolver::PrivateCredentialStatus;
use crate::credential_validation::CredentialMutationResult;
use crate::error::CatalystError;
use crate::ids::ProductModelId;
use crate::provider_registry::ProviderKind;
use crate::provider_registry::ProviderRegistry;
use crate::provider_registry::ProviderSpec;
use crate::tui_credential_status::credential_status;
use codex_tui::CredentialEntry;
use codex_tui::CredentialGroup;
use codex_tui::CredentialMutation;
use codex_tui::ModelReadiness;
use codex_tui::ModelRuntimeError;
use codex_tui::ModelRuntimeFuture;
use codex_tui::OnboardingProvider;
use codex_tui::TuiModelRuntime;
use codex_utils_sensitive_string::SensitiveString;
use std::sync::Arc;

#[derive(Debug)]
pub struct CatalystTuiModelRuntime {
    registry: Arc<ProviderRegistry>,
    control: Arc<CatalystControlService>,
}

impl CatalystTuiModelRuntime {
    pub fn new(registry: Arc<ProviderRegistry>, control: Arc<CatalystControlService>) -> Self {
        Self { registry, control }
    }
}

impl TuiModelRuntime for CatalystTuiModelRuntime {
    fn list_onboarding_providers(
        &self,
    ) -> ModelRuntimeFuture<Result<Vec<OnboardingProvider>, ModelRuntimeError>> {
        let control = self.control.clone();
        Box::pin(async move {
            let snapshot = control.provider_snapshot().map_err(public_error)?;
            Ok(snapshot
                .model_providers
                .into_iter()
                .filter(|provider| provider.selectable)
                .map(|provider| OnboardingProvider {
                    credential: CredentialEntry {
                        id: provider.id.clone(),
                        display_name: provider.display_name.clone(),
                        environment_variable: provider.environment_variable,
                        status: credential_status(provider.credential_status),
                        group: CredentialGroup::ModelProviders,
                    },
                    id: provider.id,
                    display_name: provider.display_name,
                    model_ids: provider.models.into_iter().map(|model| model.id).collect(),
                })
                .collect())
        })
    }

    fn list_credentials(
        &self,
    ) -> ModelRuntimeFuture<Result<Vec<CredentialEntry>, ModelRuntimeError>> {
        let control = self.control.clone();
        Box::pin(async move {
            control
                .credential_snapshot()
                .map(|entries| entries.into_iter().map(credential_entry).collect())
                .map_err(public_error)
        })
    }

    fn model_readiness(
        &self,
        model_id: String,
    ) -> ModelRuntimeFuture<Result<ModelReadiness, ModelRuntimeError>> {
        let registry = self.registry.clone();
        let control = self.control.clone();
        Box::pin(async move {
            let model_id = ProductModelId::new(model_id).map_err(public_error)?;
            let route = registry.route(&model_id).map_err(public_error)?;
            let status = control
                .status(route.provider.id.as_str())
                .map_err(public_error)?;
            match status {
                PrivateCredentialStatus::EnvironmentOverride
                | PrivateCredentialStatus::Managed
                | PrivateCredentialStatus::Verified
                | PrivateCredentialStatus::Unverified => Ok(ModelReadiness::Ready),
                PrivateCredentialStatus::Missing => Ok(ModelReadiness::MissingCredential(
                    credential_entry_for_provider(route.provider, status),
                )),
            }
        })
    }

    fn store_credential(
        &self,
        credential_id: String,
        value: SensitiveString,
    ) -> ModelRuntimeFuture<Result<CredentialMutation, ModelRuntimeError>> {
        let control = self.control.clone();
        Box::pin(async move {
            control
                .store_credential(&credential_id, value)
                .await
                .map(mutation_result)
                .map_err(public_error)
        })
    }

    fn revalidate_credential(
        &self,
        credential_id: String,
    ) -> ModelRuntimeFuture<Result<CredentialMutation, ModelRuntimeError>> {
        let control = self.control.clone();
        Box::pin(async move {
            control
                .revalidate_credential(&credential_id)
                .await
                .map(mutation_result)
                .map_err(public_error)
        })
    }

    fn delete_credential(
        &self,
        credential_id: String,
    ) -> ModelRuntimeFuture<Result<(), ModelRuntimeError>> {
        let control = self.control.clone();
        Box::pin(async move {
            control
                .delete_credential(&credential_id)
                .await
                .map_err(public_error)
        })
    }
}

fn credential_entry(snapshot: CredentialSnapshot) -> CredentialEntry {
    CredentialEntry {
        id: snapshot.provider_id,
        display_name: snapshot.display_name,
        environment_variable: snapshot.environment_variable,
        status: credential_status(snapshot.status),
        group: match snapshot.group {
            ProviderKind::ModelProvider => CredentialGroup::ModelProviders,
            ProviderKind::SearchService => CredentialGroup::SearchServices,
        },
    }
}

fn credential_entry_for_provider(
    provider: &ProviderSpec,
    status: PrivateCredentialStatus,
) -> CredentialEntry {
    credential_entry(CredentialSnapshot {
        provider_id: provider.id.to_string(),
        display_name: provider.display_name.clone(),
        group: provider.kind,
        environment_variable: provider.credential_env.clone(),
        status,
    })
}

fn mutation_result(result: CredentialMutationResult) -> CredentialMutation {
    match result {
        CredentialMutationResult::Verified => CredentialMutation::Verified,
        CredentialMutationResult::SavedUnverified { warning } => {
            CredentialMutation::SavedUnverified { warning }
        }
    }
}

fn public_error(error: CatalystError) -> ModelRuntimeError {
    ModelRuntimeError::new(
        error.code(),
        error.message(),
        error.action().map(str::to_string),
    )
}

#[cfg(test)]
#[path = "tui_model_runtime_tests.rs"]
mod tests;

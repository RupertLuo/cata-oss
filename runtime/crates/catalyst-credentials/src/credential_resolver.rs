use crate::credential_store::CredentialRecordStore;
use crate::credential_store::StoredCredential;
use crate::credential_store::VerificationState;
use crate::managed_credentials::ManagedCredentialCache;
use catalyst_provider_core::error::CatalystResult;
use catalyst_provider_core::provider_registry::ProviderSpec;
use chrono::DateTime;
use chrono::Utc;
use codex_utils_sensitive_string::SensitiveString;
use secrecy::ExposeSecret;
use std::fmt;
use std::sync::Arc;
use tokio::sync::OwnedRwLockReadGuard;

pub trait EnvironmentSource: fmt::Debug + Send + Sync {
    fn value(&self, name: &str) -> Option<String>;
}

#[derive(Debug)]
pub struct ProcessEnvironment;

impl EnvironmentSource for ProcessEnvironment {
    fn value(&self, name: &str) -> Option<String> {
        std::env::var(name)
            .ok()
            .filter(|value| !value.trim().is_empty())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CredentialSource {
    EnvironmentOverride,
    Managed,
    Keychain,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PrivateCredentialStatus {
    EnvironmentOverride,
    Managed,
    Verified,
    Unverified,
    Missing,
}

pub struct ResolvedCredential {
    pub secret: SensitiveString,
    pub source: CredentialSource,
    pub verification_state: Option<VerificationState>,
    pub last_verified_at: Option<DateTime<Utc>>,
}

impl fmt::Debug for ResolvedCredential {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ResolvedCredential")
            .field("secret", &"[REDACTED]")
            .field("source", &self.source)
            .field("verification_state", &self.verification_state)
            .field("last_verified_at", &self.last_verified_at)
            .finish()
    }
}

#[derive(Clone, Debug)]
pub struct CredentialResolver {
    environment: Arc<dyn EnvironmentSource>,
    store: Arc<dyn CredentialRecordStore>,
    managed: Arc<ManagedCredentialCache>,
}

impl CredentialResolver {
    pub fn new(
        environment: Arc<dyn EnvironmentSource>,
        store: Arc<dyn CredentialRecordStore>,
    ) -> Self {
        Self {
            environment,
            store,
            managed: Arc::new(ManagedCredentialCache::default()),
        }
    }

    pub fn with_managed_cache(
        environment: Arc<dyn EnvironmentSource>,
        store: Arc<dyn CredentialRecordStore>,
        managed: Arc<ManagedCredentialCache>,
    ) -> Self {
        Self {
            environment,
            store,
            managed,
        }
    }

    pub fn has_environment_override(&self, provider: &ProviderSpec) -> bool {
        let Some(value) = self
            .environment
            .value(&provider.credential_env)
            .filter(|value| !value.trim().is_empty())
        else {
            return false;
        };
        drop(SensitiveString::new(value));
        true
    }

    pub(crate) async fn managed_mutation_guard(&self) -> OwnedRwLockReadGuard<()> {
        self.managed.mutation_guard().await
    }

    pub(crate) fn has_managed_credential(&self, provider: &ProviderSpec) -> CatalystResult<bool> {
        self.managed
            .get(provider.id.as_str())
            .map(|credential| credential.is_some())
            .map_err(|_| {
                catalyst_provider_core::error::CatalystError::new(
                    catalyst_provider_core::error::CREDENTIAL_STORE_UNAVAILABLE,
                    "Managed credential state is unavailable.",
                    None,
                )
            })
    }

    pub fn resolve(&self, provider: &ProviderSpec) -> CatalystResult<Option<ResolvedCredential>> {
        if let Some(value) = self
            .environment
            .value(&provider.credential_env)
            .filter(|value| !value.trim().is_empty())
        {
            return Ok(Some(ResolvedCredential {
                secret: SensitiveString::new(value),
                source: CredentialSource::EnvironmentOverride,
                verification_state: None,
                last_verified_at: None,
            }));
        }
        if let Some(value) = self.managed.get(provider.id.as_str()).map_err(|_| {
            catalyst_provider_core::error::CatalystError::new(
                catalyst_provider_core::error::CREDENTIAL_STORE_UNAVAILABLE,
                "Managed credential state is unavailable.",
                None,
            )
        })? {
            return Ok(Some(ResolvedCredential {
                secret: SensitiveString::new(value.expose_secret().to_string()),
                source: CredentialSource::Managed,
                verification_state: None,
                last_verified_at: None,
            }));
        }
        let Some(stored) = self.store.load(provider)? else {
            return Ok(None);
        };
        let StoredCredential {
            api_key,
            verification_state,
            last_verified_at,
            base_url: _,
        } = stored;
        Ok(Some(ResolvedCredential {
            secret: api_key,
            source: CredentialSource::Keychain,
            verification_state: Some(verification_state),
            last_verified_at,
        }))
    }

    pub fn status(&self, provider: &ProviderSpec) -> CatalystResult<PrivateCredentialStatus> {
        let Some(resolved) = self.resolve(provider)? else {
            return Ok(PrivateCredentialStatus::Missing);
        };
        Ok(match (resolved.source, resolved.verification_state) {
            (CredentialSource::EnvironmentOverride, _) => {
                PrivateCredentialStatus::EnvironmentOverride
            }
            (CredentialSource::Managed, _) => PrivateCredentialStatus::Managed,
            (CredentialSource::Keychain, Some(VerificationState::Verified)) => {
                PrivateCredentialStatus::Verified
            }
            (CredentialSource::Keychain, Some(VerificationState::Unverified)) => {
                PrivateCredentialStatus::Unverified
            }
            (CredentialSource::Keychain, None) => PrivateCredentialStatus::Missing,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credential_store::KeychainCredentialStore;
    use crate::credential_store::StoredCredential;
    use crate::credential_store::VerificationState;
    use catalyst_provider_core::ids::AdapterId;
    use catalyst_provider_core::ids::ProviderId;
    use catalyst_provider_core::provider_registry::ProviderSpec;
    use codex_keyring_store::tests::MockKeyringStore;
    use codex_utils_sensitive_string::SensitiveString;
    use secrecy::SecretString;
    use std::collections::BTreeMap;
    use std::sync::Arc;

    #[derive(Debug)]
    struct FakeEnvironment(BTreeMap<String, String>);

    impl EnvironmentSource for FakeEnvironment {
        fn value(&self, name: &str) -> Option<String> {
            self.0.get(name).cloned()
        }
    }

    fn glm_provider() -> ProviderSpec {
        ProviderSpec {
            id: ProviderId::new("glm").unwrap(),
            display_name: "GLM".to_string(),
            credential_env: "CATALYST_GLM_API_KEY".to_string(),
            transport: catalyst_provider_core::provider_registry::ProviderTransport::Adapter {
                adapter_id: AdapterId::new("glm-responses").unwrap(),
            },
            kind: catalyst_provider_core::provider_registry::ProviderKind::ModelProvider,
            validation_policy:
                catalyst_provider_core::provider_registry::CredentialValidationPolicy::Eager,
        }
    }

    fn resolver_with_env(
        values: impl IntoIterator<Item = (&'static str, &'static str)>,
    ) -> (CredentialResolver, Arc<KeychainCredentialStore>) {
        let environment = Arc::new(FakeEnvironment(
            values
                .into_iter()
                .map(|(name, value)| (name.to_string(), value.to_string()))
                .collect(),
        ));
        let store = Arc::new(KeychainCredentialStore::new(Arc::new(
            MockKeyringStore::default(),
        )));
        (CredentialResolver::new(environment, store.clone()), store)
    }

    fn verified_record(secret: &str) -> StoredCredential {
        StoredCredential {
            api_key: SensitiveString::new(secret.to_string()),
            verification_state: VerificationState::Verified,
            last_verified_at: None,
            base_url: None,
        }
    }

    #[test]
    fn non_empty_environment_value_wins_over_keychain() {
        let (resolver, store) = resolver_with_env([("CATALYST_GLM_API_KEY", "env-secret")]);
        store
            .save(&glm_provider(), &verified_record("keychain-secret"))
            .unwrap();
        let resolved = resolver.resolve(&glm_provider()).unwrap().unwrap();
        assert_eq!(resolved.source, CredentialSource::EnvironmentOverride);
        assert_eq!(resolved.secret.expose_secret(), "env-secret");
        assert_eq!(
            resolver.status(&glm_provider()).unwrap(),
            PrivateCredentialStatus::EnvironmentOverride
        );
    }

    #[test]
    fn empty_environment_value_falls_back_to_keychain() {
        let (resolver, store) = resolver_with_env([("CATALYST_GLM_API_KEY", "   ")]);
        store
            .save(&glm_provider(), &verified_record("keychain-secret"))
            .unwrap();
        let resolved = resolver.resolve(&glm_provider()).unwrap().unwrap();
        assert_eq!(resolved.source, CredentialSource::Keychain);
        assert_eq!(resolved.secret.expose_secret(), "keychain-secret");
        assert_eq!(
            resolver.status(&glm_provider()).unwrap(),
            PrivateCredentialStatus::Verified
        );
    }

    #[test]
    fn deleting_keychain_value_results_in_missing_status() {
        let (resolver, store) = resolver_with_env([]);
        let provider = glm_provider();
        store
            .save(&provider, &verified_record("keychain-secret"))
            .unwrap();
        assert!(store.delete(&provider).unwrap());
        assert!(resolver.resolve(&provider).unwrap().is_none());
        assert_eq!(
            resolver.status(&provider).unwrap(),
            PrivateCredentialStatus::Missing
        );
    }

    #[test]
    fn environment_wins_over_managed_and_managed_wins_over_keychain() {
        let environment = Arc::new(FakeEnvironment(BTreeMap::new()));
        let store = Arc::new(KeychainCredentialStore::new(Arc::new(
            MockKeyringStore::default(),
        )));
        store
            .save(&glm_provider(), &verified_record("keychain-secret"))
            .unwrap();
        let managed = Arc::new(ManagedCredentialCache::default());
        managed
            .replace(BTreeMap::from([(
                "glm".to_string(),
                SecretString::from("managed-secret"),
            )]))
            .unwrap();
        let resolver = CredentialResolver::with_managed_cache(environment, store, managed);

        let resolved = resolver.resolve(&glm_provider()).unwrap().unwrap();
        assert_eq!(resolved.source, CredentialSource::Managed);
        assert_eq!(resolved.secret.expose_secret(), "managed-secret");
        assert_eq!(
            resolver.status(&glm_provider()).unwrap(),
            PrivateCredentialStatus::Managed
        );
    }
}

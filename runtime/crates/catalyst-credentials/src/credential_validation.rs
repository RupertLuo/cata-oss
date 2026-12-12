use crate::credential_resolver::CredentialResolver;
use crate::credential_resolver::CredentialSource;
use crate::credential_resolver::PrivateCredentialStatus;
use crate::credential_store::CredentialRecordStore;
use crate::credential_store::StoredCredential;
use crate::credential_store::VerificationState;
use crate::credential_store::normalize_custom_base_url;
use catalyst_provider_core::error::ADAPTER_NOT_AVAILABLE;
use catalyst_provider_core::error::CREDENTIAL_MISSING;
use catalyst_provider_core::error::CREDENTIAL_REJECTED;
use catalyst_provider_core::error::CREDENTIAL_VALIDATION_FAILED;
use catalyst_provider_core::error::CatalystError;
use catalyst_provider_core::error::CatalystResult;
use catalyst_provider_core::ids::ProviderId;
use catalyst_provider_core::provider_registry::CredentialValidationPolicy;
use catalyst_provider_core::provider_registry::ProviderSpec;
use chrono::DateTime;
use chrono::Utc;
use codex_utils_sensitive_string::SensitiveString;
use std::collections::BTreeMap;
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::RwLock;

pub const DEEPSEEK_BASE_URL_ENV: &str = "CATALYST_DEEPSEEK_BASE_URL";

pub type ValidationFuture<'a> = Pin<Box<dyn Future<Output = ValidationOutcome> + Send + 'a>>;
const DEFERRED_VERIFICATION_WARNING: &str =
    "Credential saved; it will be verified by the first search.";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ValidationOutcome {
    Valid,
    AuthenticationRejected,
    TransientUnavailable { warning: String },
    Deferred { warning: String },
    InvalidValidationResponse,
}

pub trait CredentialValidator: fmt::Debug + Send + Sync {
    fn validate<'a>(
        &'a self,
        provider: &'a ProviderSpec,
        credential: &'a SensitiveString,
    ) -> ValidationFuture<'a>;

    fn validate_with_base_url<'a>(
        &'a self,
        provider: &'a ProviderSpec,
        credential: &'a SensitiveString,
        _base_url: Option<&'a str>,
    ) -> ValidationFuture<'a> {
        self.validate(provider, credential)
    }
}

pub trait Clock: fmt::Debug + Send + Sync {
    fn now(&self) -> DateTime<Utc>;
}

#[derive(Debug)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> DateTime<Utc> {
        Utc::now()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CredentialMutationResult {
    Verified,
    SavedUnverified { warning: String },
}

#[derive(Debug)]
pub struct CredentialService {
    resolver: Arc<CredentialResolver>,
    store: Arc<dyn CredentialRecordStore>,
    validators: BTreeMap<ProviderId, Arc<dyn CredentialValidator>>,
    clock: Arc<dyn Clock>,
    endpoint_overrides: Arc<RwLock<BTreeMap<ProviderId, String>>>,
}

impl CredentialService {
    pub fn new(
        resolver: Arc<CredentialResolver>,
        store: Arc<dyn CredentialRecordStore>,
        validators: BTreeMap<ProviderId, Arc<dyn CredentialValidator>>,
        clock: Arc<dyn Clock>,
    ) -> Self {
        Self {
            resolver,
            store,
            validators,
            clock,
            endpoint_overrides: Arc::new(RwLock::new(BTreeMap::new())),
        }
    }

    /// Loads any persisted custom base URL from the credential store into the live in-memory map.
    pub fn seed_base_url(&self, provider: &ProviderSpec) {
        if let Ok(Some(stored)) = self.store.load(provider)
            && let Ok(Some(normalized)) = normalize_custom_base_url(stored.base_url.as_deref())
        {
            self.set_endpoint_override(&provider.id, Some(normalized));
        }
    }

    pub fn stored_base_url(&self, provider: &ProviderSpec) -> CatalystResult<Option<String>> {
        if provider.id.as_str() == "deepseek"
            && let Ok(env_value) = std::env::var(DEEPSEEK_BASE_URL_ENV)
            && let Ok(Some(normalized)) = normalize_custom_base_url(Some(&env_value))
        {
            return Ok(Some(normalized));
        }
        if let Some(stored) = self.store.load(provider)? {
            return normalize_custom_base_url(stored.base_url.as_deref());
        }
        Ok(None)
    }

    pub fn effective_base_url(&self, provider_id: &ProviderId, default_base_url: &str) -> String {
        if provider_id.as_str() == "deepseek"
            && let Ok(env_value) = std::env::var(DEEPSEEK_BASE_URL_ENV)
            && let Ok(Some(normalized)) = normalize_custom_base_url(Some(&env_value))
        {
            return normalized;
        }
        if let Ok(overrides) = self.endpoint_overrides.read()
            && let Some(custom) = overrides.get(provider_id)
        {
            return custom.clone();
        }
        default_base_url.trim_end_matches('/').to_string()
    }

    fn set_endpoint_override(&self, provider_id: &ProviderId, base_url: Option<String>) {
        if let Ok(mut overrides) = self.endpoint_overrides.write() {
            match base_url {
                Some(url) => {
                    overrides.insert(provider_id.clone(), url);
                }
                None => {
                    overrides.remove(provider_id);
                }
            }
        }
    }

    pub async fn store_credential(
        &self,
        provider: &ProviderSpec,
        credential: SensitiveString,
    ) -> CatalystResult<CredentialMutationResult> {
        self.store_credential_with_base_url(provider, credential, None)
            .await
    }

    pub async fn store_credential_with_base_url(
        &self,
        provider: &ProviderSpec,
        credential: SensitiveString,
        base_url: Option<String>,
    ) -> CatalystResult<CredentialMutationResult> {
        let _ownership = self.ensure_keychain_managed(provider).await?;
        let normalized_base_url = normalize_custom_base_url(base_url.as_deref())?;
        match provider.validation_policy {
            CredentialValidationPolicy::Eager => {
                self.validate_and_store(provider, credential, normalized_base_url)
                    .await
            }
            CredentialValidationPolicy::DeferredUntilUse => {
                self.store_deferred(provider, credential, normalized_base_url)
            }
        }
    }

    pub fn credential_status(
        &self,
        provider: &ProviderSpec,
    ) -> CatalystResult<PrivateCredentialStatus> {
        self.resolver.status(provider)
    }

    pub async fn revalidate_credential(
        &self,
        provider: &ProviderSpec,
    ) -> CatalystResult<CredentialMutationResult> {
        let _ownership = self.ensure_keychain_managed(provider).await?;
        let Some(resolved) = self.resolver.resolve(provider)? else {
            return Err(CatalystError::new(
                CREDENTIAL_MISSING,
                format!("No credential is stored for provider {}.", provider.id),
                Some("Open /credentials to add one.".to_string()),
            ));
        };
        if resolved.source == CredentialSource::EnvironmentOverride {
            return Err(environment_override_error(provider));
        }
        let stored_base_url = self.stored_base_url(provider)?;
        match provider.validation_policy {
            CredentialValidationPolicy::Eager => {
                self.validate_and_store(provider, resolved.secret, stored_base_url)
                    .await
            }
            CredentialValidationPolicy::DeferredUntilUse => {
                self.store_deferred(provider, resolved.secret, stored_base_url)
            }
        }
    }

    pub async fn delete_credential(&self, provider: &ProviderSpec) -> CatalystResult<()> {
        let _ownership = self.ensure_keychain_managed(provider).await?;
        self.store.delete(provider)?;
        self.set_endpoint_override(&provider.id, None);
        Ok(())
    }

    pub fn mark_credential_verified(&self, provider: &ProviderSpec) -> CatalystResult<()> {
        self.update_keychain_verification(
            provider,
            VerificationState::Verified,
            Some(self.clock.now()),
        )
    }

    pub fn mark_credential_rejected(&self, provider: &ProviderSpec) -> CatalystResult<()> {
        self.update_keychain_verification(provider, VerificationState::Unverified, None)
    }

    async fn ensure_keychain_managed(
        &self,
        provider: &ProviderSpec,
    ) -> CatalystResult<tokio::sync::OwnedRwLockReadGuard<()>> {
        let ownership = self.resolver.managed_mutation_guard().await;
        if self.resolver.has_environment_override(provider) {
            return Err(environment_override_error(provider));
        }
        if self.resolver.has_managed_credential(provider)? {
            return Err(managed_credential_error(provider));
        }
        Ok(ownership)
    }

    fn store_deferred(
        &self,
        provider: &ProviderSpec,
        credential: SensitiveString,
        base_url: Option<String>,
    ) -> CatalystResult<CredentialMutationResult> {
        let stored = StoredCredential {
            api_key: credential,
            verification_state: VerificationState::Unverified,
            last_verified_at: None,
            base_url: base_url.clone(),
        };
        self.store.save(provider, &stored)?;
        self.set_endpoint_override(&provider.id, base_url);
        Ok(CredentialMutationResult::SavedUnverified {
            warning: DEFERRED_VERIFICATION_WARNING.to_string(),
        })
    }

    fn update_keychain_verification(
        &self,
        provider: &ProviderSpec,
        verification_state: VerificationState,
        last_verified_at: Option<DateTime<Utc>>,
    ) -> CatalystResult<()> {
        if self.resolver.has_environment_override(provider) {
            return Ok(());
        }
        let Some(mut stored) = self.store.load(provider)? else {
            return Err(missing_credential_error(provider));
        };
        stored.verification_state = verification_state;
        stored.last_verified_at = last_verified_at;
        self.store.save(provider, &stored)
    }

    async fn validate_and_store(
        &self,
        provider: &ProviderSpec,
        credential: SensitiveString,
        base_url: Option<String>,
    ) -> CatalystResult<CredentialMutationResult> {
        let validator = self.validators.get(&provider.id).cloned().ok_or_else(|| {
            CatalystError::new(
                ADAPTER_NOT_AVAILABLE,
                format!(
                    "Credential validation is unavailable for provider {}.",
                    provider.id
                ),
                Some("Choose a model with an available adapter.".to_string()),
            )
        })?;
        match validator
            .validate_with_base_url(provider, &credential, base_url.as_deref())
            .await
        {
            ValidationOutcome::Valid => {
                let stored = StoredCredential {
                    api_key: credential,
                    verification_state: VerificationState::Verified,
                    last_verified_at: Some(self.clock.now()),
                    base_url: base_url.clone(),
                };
                self.store.save(provider, &stored)?;
                self.set_endpoint_override(&provider.id, base_url);
                Ok(CredentialMutationResult::Verified)
            }
            ValidationOutcome::TransientUnavailable { warning }
            | ValidationOutcome::Deferred { warning } => {
                let warning = safe_validation_warning(warning, &credential);
                let stored = StoredCredential {
                    api_key: credential,
                    verification_state: VerificationState::Unverified,
                    last_verified_at: None,
                    base_url: base_url.clone(),
                };
                self.store.save(provider, &stored)?;
                self.set_endpoint_override(&provider.id, base_url);
                Ok(CredentialMutationResult::SavedUnverified { warning })
            }
            ValidationOutcome::AuthenticationRejected => Err(CatalystError::new(
                CREDENTIAL_REJECTED,
                format!("The credential for provider {} was rejected.", provider.id),
                Some("Check the credential and try again.".to_string()),
            )),
            ValidationOutcome::InvalidValidationResponse => Err(CatalystError::new(
                CREDENTIAL_VALIDATION_FAILED,
                format!("Credential validation failed for provider {}.", provider.id),
                Some("Try again later.".to_string()),
            )),
        }
    }
}

fn safe_validation_warning(warning: String, credential: &SensitiveString) -> String {
    let secret = credential.expose_secret();
    let warning = if secret.is_empty() {
        warning
    } else {
        warning.replace(secret, crate::redaction::PLACEHOLDER)
    };
    crate::redaction::sanitize_external_diagnostic_text(&warning)
}

fn environment_override_error(provider: &ProviderSpec) -> CatalystError {
    CatalystError::new(
        CREDENTIAL_REJECTED,
        format!(
            "Credential for provider {} is managed by the environment.",
            provider.id
        ),
        Some(format!("Unset {} and retry.", provider.credential_env)),
    )
}

fn managed_credential_error(provider: &ProviderSpec) -> CatalystError {
    CatalystError::new(
        CREDENTIAL_REJECTED,
        format!(
            "Credential for provider {} is managed by the Catalyst account.",
            provider.id
        ),
        Some("Update the managed credential source and retry.".to_string()),
    )
}

fn missing_credential_error(provider: &ProviderSpec) -> CatalystError {
    CatalystError::new(
        CREDENTIAL_MISSING,
        format!("No credential is stored for provider {}.", provider.id),
        Some("Open /credentials to add one.".to_string()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credential_resolver::CredentialResolver;
    use crate::credential_resolver::EnvironmentSource;
    use crate::credential_store::CredentialRecordStore;
    use crate::credential_store::KeychainCredentialStore;
    use crate::credential_store::StoredCredential;
    use crate::credential_store::VerificationState;
    use catalyst_provider_core::error::ADAPTER_NOT_AVAILABLE;
    use catalyst_provider_core::error::CREDENTIAL_MISSING;
    use catalyst_provider_core::error::CREDENTIAL_REJECTED;
    use catalyst_provider_core::error::CREDENTIAL_STORE_UNAVAILABLE;
    use catalyst_provider_core::ids::ProviderId;
    use catalyst_provider_core::provider_registry::ProviderKind;
    use catalyst_provider_core::provider_registry::ProviderSpec;
    use chrono::TimeZone;
    use codex_keyring_store::tests::MockKeyringStore;
    use codex_utils_sensitive_string::SensitiveString;
    use std::collections::BTreeMap;
    use std::collections::VecDeque;
    use std::sync::Arc;
    use std::sync::Mutex;
    use tokio::sync::Notify;

    fn deferred_search_provider() -> ProviderSpec {
        ProviderSpec {
            id: ProviderId::new("tavily").unwrap(),
            display_name: "Tavily".to_string(),
            credential_env: "CATALYST_TAVILY_API_KEY".to_string(),
            transport: catalyst_provider_core::provider_registry::ProviderTransport::Adapter {
                adapter_id: catalyst_provider_core::ids::AdapterId::new("tavily-search").unwrap(),
            },
            kind: ProviderKind::SearchService,
            validation_policy: CredentialValidationPolicy::DeferredUntilUse,
        }
    }

    #[derive(Debug)]
    struct FakeEnvironment(BTreeMap<String, String>);

    impl EnvironmentSource for FakeEnvironment {
        fn value(&self, name: &str) -> Option<String> {
            self.0.get(name).cloned()
        }
    }

    #[derive(Debug)]
    struct QueuedValidator {
        outcomes: Mutex<VecDeque<ValidationOutcome>>,
    }

    impl CredentialValidator for QueuedValidator {
        fn validate<'a>(
            &'a self,
            _provider: &'a ProviderSpec,
            _credential: &'a SensitiveString,
        ) -> ValidationFuture<'a> {
            Box::pin(async move {
                self.outcomes
                    .lock()
                    .unwrap()
                    .pop_front()
                    .expect("queued validation outcome")
            })
        }
    }

    #[derive(Debug)]
    struct BlockingValidator {
        started: Arc<Notify>,
        release: Arc<Notify>,
    }

    impl CredentialValidator for BlockingValidator {
        fn validate<'a>(
            &'a self,
            _provider: &'a ProviderSpec,
            _credential: &'a SensitiveString,
        ) -> ValidationFuture<'a> {
            Box::pin(async move {
                self.started.notify_one();
                self.release.notified().await;
                ValidationOutcome::Valid
            })
        }
    }

    #[derive(Debug)]
    struct FixedClock;

    impl Clock for FixedClock {
        fn now(&self) -> chrono::DateTime<chrono::Utc> {
            fixed_now()
        }
    }

    #[derive(Debug)]
    struct FailingSaveStore {
        inner: Arc<KeychainCredentialStore>,
    }

    impl CredentialRecordStore for FailingSaveStore {
        fn load(
            &self,
            provider: &ProviderSpec,
        ) -> catalyst_provider_core::error::CatalystResult<Option<StoredCredential>> {
            self.inner.load(provider)
        }

        fn save(
            &self,
            _provider: &ProviderSpec,
            _credential: &StoredCredential,
        ) -> catalyst_provider_core::error::CatalystResult<()> {
            Err(catalyst_provider_core::error::CatalystError::new(
                CREDENTIAL_STORE_UNAVAILABLE,
                "Credential storage is unavailable.",
                None,
            ))
        }

        fn delete(
            &self,
            provider: &ProviderSpec,
        ) -> catalyst_provider_core::error::CatalystResult<bool> {
            self.inner.delete(provider)
        }
    }

    struct Harness {
        service: CredentialService,
        keychain: Arc<KeychainCredentialStore>,
        provider: ProviderSpec,
    }

    impl Harness {
        fn seed(&self, secret: &str, state: VerificationState) {
            self.keychain
                .save(
                    &self.provider,
                    &StoredCredential {
                        api_key: SensitiveString::new(secret.to_string()),
                        verification_state: state,
                        last_verified_at: None,
                        base_url: None,
                    },
                )
                .unwrap();
        }

        fn load(&self) -> StoredCredential {
            self.keychain
                .load(&self.provider)
                .unwrap()
                .expect("stored credential")
        }
    }

    fn fixed_now() -> chrono::DateTime<chrono::Utc> {
        chrono::Utc
            .with_ymd_and_hms(2026, 6, 30, 8, 30, 0)
            .single()
            .unwrap()
    }

    fn harness(
        outcomes: impl IntoIterator<Item = ValidationOutcome>,
        environment_override: Option<&str>,
        fail_save: bool,
        install_validator: bool,
    ) -> Harness {
        let provider = ProviderSpec {
            id: ProviderId::new("glm").unwrap(),
            display_name: "GLM".to_string(),
            credential_env: "CATALYST_GLM_API_KEY".to_string(),
            transport: catalyst_provider_core::provider_registry::ProviderTransport::Adapter {
                adapter_id: catalyst_provider_core::ids::AdapterId::new("glm-responses").unwrap(),
            },
            kind: ProviderKind::ModelProvider,
            validation_policy: CredentialValidationPolicy::Eager,
        };
        let keychain = Arc::new(KeychainCredentialStore::new(Arc::new(
            MockKeyringStore::default(),
        )));
        let store: Arc<dyn CredentialRecordStore> = if fail_save {
            Arc::new(FailingSaveStore {
                inner: keychain.clone(),
            })
        } else {
            keychain.clone()
        };
        let environment = Arc::new(FakeEnvironment(
            environment_override
                .map(|value| [(provider.credential_env.clone(), value.to_string())].into())
                .unwrap_or_default(),
        ));
        let resolver = Arc::new(CredentialResolver::new(environment, store.clone()));
        let mut validators: BTreeMap<ProviderId, Arc<dyn CredentialValidator>> = BTreeMap::new();
        if install_validator {
            validators.insert(
                provider.id.clone(),
                Arc::new(QueuedValidator {
                    outcomes: Mutex::new(outcomes.into_iter().collect()),
                }),
            );
        }
        let service = CredentialService::new(resolver, store, validators, Arc::new(FixedClock));
        Harness {
            service,
            keychain,
            provider,
        }
    }

    #[tokio::test]
    async fn valid_candidate_replaces_old_record_as_verified() {
        let harness = harness([ValidationOutcome::Valid], None, false, true);
        harness.seed("old-secret", VerificationState::Verified);
        let result = harness
            .service
            .store_credential(
                &harness.provider,
                SensitiveString::new("new-secret".to_string()),
            )
            .await
            .unwrap();
        assert_eq!(result, CredentialMutationResult::Verified);
        let stored = harness.load();
        assert_eq!(stored.api_key.expose_secret(), "new-secret");
        assert_eq!(stored.verification_state, VerificationState::Verified);
        assert_eq!(stored.last_verified_at, Some(fixed_now()));
    }

    #[tokio::test]
    async fn deferred_credentials_skip_validation_and_transition_after_real_use() {
        let provider = deferred_search_provider();
        let keychain = Arc::new(KeychainCredentialStore::new(Arc::new(
            MockKeyringStore::default(),
        )));
        let store: Arc<dyn CredentialRecordStore> = keychain.clone();
        let resolver = Arc::new(CredentialResolver::new(
            Arc::new(FakeEnvironment(BTreeMap::new())),
            store.clone(),
        ));
        let validators: BTreeMap<ProviderId, Arc<dyn CredentialValidator>> = [(
            provider.id.clone(),
            Arc::new(QueuedValidator {
                outcomes: Mutex::new(VecDeque::new()),
            }) as Arc<dyn CredentialValidator>,
        )]
        .into();
        let service = CredentialService::new(resolver, store, validators, Arc::new(FixedClock));

        let result = service
            .store_credential(&provider, SensitiveString::new("tavily-secret".to_string()))
            .await
            .unwrap();
        assert_eq!(
            result,
            CredentialMutationResult::SavedUnverified {
                warning: "Credential saved; it will be verified by the first search.".to_string(),
            }
        );
        let stored = keychain.load(&provider).unwrap().unwrap();
        assert_eq!(stored.verification_state, VerificationState::Unverified);
        assert_eq!(stored.api_key.expose_secret(), "tavily-secret");

        service.mark_credential_verified(&provider).unwrap();
        let stored = keychain.load(&provider).unwrap().unwrap();
        assert_eq!(stored.verification_state, VerificationState::Verified);
        assert_eq!(stored.last_verified_at, Some(fixed_now()));
        assert_eq!(stored.api_key.expose_secret(), "tavily-secret");

        service.mark_credential_rejected(&provider).unwrap();
        let stored = keychain.load(&provider).unwrap().unwrap();
        assert_eq!(stored.verification_state, VerificationState::Unverified);
        assert_eq!(stored.last_verified_at, None);
        assert_eq!(stored.api_key.expose_secret(), "tavily-secret");
    }

    #[test]
    fn verification_transitions_do_not_rewrite_environment_overrides() {
        let provider = deferred_search_provider();
        let keychain = Arc::new(KeychainCredentialStore::new(Arc::new(
            MockKeyringStore::default(),
        )));
        keychain
            .save(
                &provider,
                &StoredCredential {
                    api_key: SensitiveString::new("shadowed-keychain-secret".to_string()),
                    verification_state: VerificationState::Unverified,
                    last_verified_at: None,
                    base_url: None,
                },
            )
            .unwrap();
        let store: Arc<dyn CredentialRecordStore> = keychain.clone();
        let resolver = Arc::new(CredentialResolver::new(
            Arc::new(FakeEnvironment(
                [(
                    provider.credential_env.clone(),
                    "environment-secret".to_string(),
                )]
                .into(),
            )),
            store.clone(),
        ));
        let service =
            CredentialService::new(resolver, store, BTreeMap::new(), Arc::new(FixedClock));

        service.mark_credential_verified(&provider).unwrap();

        let stored = keychain.load(&provider).unwrap().unwrap();
        assert_eq!(stored.verification_state, VerificationState::Unverified);
        assert_eq!(stored.last_verified_at, None);
        assert_eq!(stored.api_key.expose_secret(), "shadowed-keychain-secret");
    }

    #[tokio::test]
    async fn authentication_rejection_preserves_old_record() {
        let harness = harness(
            [ValidationOutcome::AuthenticationRejected],
            None,
            false,
            true,
        );
        harness.seed("old-secret", VerificationState::Verified);
        let error = harness
            .service
            .store_credential(
                &harness.provider,
                SensitiveString::new("seeded-secret-marker-7f3c".to_string()),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code(), CREDENTIAL_REJECTED);
        let rendered = format!("{error}\n{error:?}");
        assert!(!rendered.contains("seeded-secret-marker-7f3c"));
        assert!(
            !rendered
                .to_ascii_lowercase()
                .contains("authorization: bearer")
        );
        assert_eq!(harness.load().api_key.expose_secret(), "old-secret");
    }

    #[tokio::test]
    async fn transient_candidate_replaces_old_record_as_unverified() {
        let harness = harness(
            [ValidationOutcome::TransientUnavailable {
                warning: "Provider validation is temporarily unavailable.".to_string(),
            }],
            None,
            false,
            true,
        );
        harness.seed("old-secret", VerificationState::Verified);
        let result = harness
            .service
            .store_credential(
                &harness.provider,
                SensitiveString::new("new-secret".to_string()),
            )
            .await
            .unwrap();
        assert_eq!(
            result,
            CredentialMutationResult::SavedUnverified {
                warning: "Provider validation is temporarily unavailable.".to_string(),
            }
        );
        let stored = harness.load();
        assert_eq!(stored.api_key.expose_secret(), "new-secret");
        assert_eq!(stored.verification_state, VerificationState::Unverified);
        assert_eq!(stored.last_verified_at, None);
    }

    #[tokio::test]
    async fn deferred_metadata_validation_saves_the_candidate_as_unverified() {
        let harness = harness(
            [ValidationOutcome::Deferred {
                warning: "Provider metadata validation is unsupported.".to_string(),
            }],
            None,
            false,
            true,
        );
        let result = harness
            .service
            .store_credential(
                &harness.provider,
                SensitiveString::new("new-secret".to_string()),
            )
            .await
            .unwrap();
        assert_eq!(
            result,
            CredentialMutationResult::SavedUnverified {
                warning: "Provider metadata validation is unsupported.".to_string(),
            }
        );
        assert_eq!(
            harness.load().verification_state,
            VerificationState::Unverified
        );
    }

    #[tokio::test]
    async fn transient_warning_cannot_render_the_candidate_secret_or_auth_header() {
        const SEEDED_SECRET: &str = "seeded-secret-marker-7f3c";
        let harness = harness(
            [ValidationOutcome::TransientUnavailable {
                warning: format!(
                    "Provider validation failed at /v1/models: Authorization: Bearer {SEEDED_SECRET}"
                ),
            }],
            None,
            false,
            true,
        );
        let result = harness
            .service
            .store_credential(
                &harness.provider,
                SensitiveString::new(SEEDED_SECRET.to_string()),
            )
            .await
            .unwrap();
        let rendered = format!("{result:?}\n{:?}", harness.load());
        assert!(!rendered.contains(SEEDED_SECRET));
        assert!(rendered.contains("Provider validation failed at /v1/models"));
        assert!(rendered.contains("Authorization: Bearer [REDACTED]"));
    }

    #[tokio::test]
    async fn invalid_validation_response_preserves_old_record() {
        let harness = harness(
            [ValidationOutcome::InvalidValidationResponse],
            None,
            false,
            true,
        );
        harness.seed("old-secret", VerificationState::Verified);
        let error = harness
            .service
            .store_credential(
                &harness.provider,
                SensitiveString::new("new-secret".to_string()),
            )
            .await
            .unwrap_err();
        assert_eq!(
            error.code(),
            catalyst_provider_core::error::CREDENTIAL_VALIDATION_FAILED
        );
        assert_eq!(harness.load().api_key.expose_secret(), "old-secret");
    }

    #[tokio::test]
    async fn save_failure_preserves_old_record() {
        let harness = harness([ValidationOutcome::Valid], None, true, true);
        harness.seed("old-secret", VerificationState::Verified);
        let error = harness
            .service
            .store_credential(
                &harness.provider,
                SensitiveString::new("new-secret".to_string()),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code(), CREDENTIAL_STORE_UNAVAILABLE);
        assert_eq!(harness.load().api_key.expose_secret(), "old-secret");
    }

    #[tokio::test]
    async fn revalidate_updates_timestamp_and_delete_removes_record() {
        let harness = harness([ValidationOutcome::Valid], None, false, true);
        harness.seed("existing-secret", VerificationState::Unverified);
        assert_eq!(
            harness
                .service
                .revalidate_credential(&harness.provider)
                .await
                .unwrap(),
            CredentialMutationResult::Verified
        );
        assert_eq!(harness.load().last_verified_at, Some(fixed_now()));
        harness
            .service
            .delete_credential(&harness.provider)
            .await
            .unwrap();
        assert!(harness.keychain.load(&harness.provider).unwrap().is_none());
    }

    #[tokio::test]
    async fn environment_override_rejects_mutations() {
        let harness = harness([], Some("seeded-secret-marker-7f3c"), false, true);
        harness.seed("old-secret", VerificationState::Verified);
        let store_error = harness
            .service
            .store_credential(
                &harness.provider,
                SensitiveString::new("candidate-secret".to_string()),
            )
            .await
            .unwrap_err();
        let revalidate_error = harness
            .service
            .revalidate_credential(&harness.provider)
            .await
            .unwrap_err();
        let delete_error = harness
            .service
            .delete_credential(&harness.provider)
            .await
            .unwrap_err();
        for error in [store_error, revalidate_error, delete_error] {
            assert_eq!(error.code(), CREDENTIAL_REJECTED);
            assert_eq!(
                error.action(),
                Some("Unset CATALYST_GLM_API_KEY and retry.")
            );
            let rendered = format!("{error}\n{error:?}");
            assert!(!rendered.contains("seeded-secret-marker-7f3c"));
            assert!(
                !rendered
                    .to_ascii_lowercase()
                    .contains("authorization: bearer")
            );
        }
        assert_eq!(harness.load().api_key.expose_secret(), "old-secret");
    }

    #[tokio::test]
    async fn managed_credentials_reject_every_keychain_mutation() {
        let provider = ProviderSpec {
            id: ProviderId::new("glm").unwrap(),
            display_name: "GLM".to_string(),
            credential_env: "CATALYST_GLM_API_KEY".to_string(),
            transport: catalyst_provider_core::provider_registry::ProviderTransport::Adapter {
                adapter_id: catalyst_provider_core::ids::AdapterId::new("glm-responses").unwrap(),
            },
            kind: ProviderKind::ModelProvider,
            validation_policy: CredentialValidationPolicy::Eager,
        };
        let store = Arc::new(KeychainCredentialStore::new(Arc::new(
            MockKeyringStore::default(),
        )));
        let record_store: Arc<dyn CredentialRecordStore> = store;
        let managed = Arc::new(crate::managed_credentials::ManagedCredentialCache::default());
        managed
            .replace(BTreeMap::from([(
                provider.id.to_string(),
                secrecy::SecretString::from("managed-secret"),
            )]))
            .unwrap();
        let resolver = Arc::new(CredentialResolver::with_managed_cache(
            Arc::new(FakeEnvironment(BTreeMap::new())),
            record_store.clone(),
            managed,
        ));
        let service = CredentialService::new(
            resolver,
            record_store,
            BTreeMap::new(),
            Arc::new(FixedClock),
        );

        let store_error = service
            .store_credential(&provider, SensitiveString::new("candidate".to_string()))
            .await
            .unwrap_err();
        let revalidate_error = service.revalidate_credential(&provider).await.unwrap_err();
        let delete_error = service.delete_credential(&provider).await.unwrap_err();

        for error in [store_error, revalidate_error, delete_error] {
            assert_eq!(error.code(), CREDENTIAL_REJECTED);
            assert_eq!(
                error.action(),
                Some("Update the managed credential source and retry.")
            );
            assert!(!format!("{error:?}").contains("managed-secret"));
        }
    }

    #[tokio::test]
    async fn managed_state_transition_waits_for_an_in_flight_keychain_mutation() {
        let provider = ProviderSpec {
            id: ProviderId::new("glm").unwrap(),
            display_name: "GLM".to_string(),
            credential_env: "CATALYST_GLM_API_KEY".to_string(),
            transport: catalyst_provider_core::provider_registry::ProviderTransport::Adapter {
                adapter_id: catalyst_provider_core::ids::AdapterId::new("glm-responses").unwrap(),
            },
            kind: ProviderKind::ModelProvider,
            validation_policy: CredentialValidationPolicy::Eager,
        };
        let store = Arc::new(KeychainCredentialStore::new(Arc::new(
            MockKeyringStore::default(),
        )));
        let record_store: Arc<dyn CredentialRecordStore> = store;
        let managed = Arc::new(crate::managed_credentials::ManagedCredentialCache::default());
        let resolver = Arc::new(CredentialResolver::with_managed_cache(
            Arc::new(FakeEnvironment(BTreeMap::new())),
            record_store.clone(),
            Arc::clone(&managed),
        ));
        let started = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let validators: BTreeMap<ProviderId, Arc<dyn CredentialValidator>> = [(
            provider.id.clone(),
            Arc::new(BlockingValidator {
                started: Arc::clone(&started),
                release: Arc::clone(&release),
            }) as Arc<dyn CredentialValidator>,
        )]
        .into();
        let service = Arc::new(CredentialService::new(
            resolver,
            record_store,
            validators,
            Arc::new(FixedClock),
        ));

        let mutation = tokio::spawn({
            let service = Arc::clone(&service);
            let provider = provider.clone();
            async move {
                service
                    .store_credential(&provider, SensitiveString::new("candidate".to_string()))
                    .await
            }
        });
        started.notified().await;
        let transition = tokio::spawn({
            let managed = Arc::clone(&managed);
            let provider_id = provider.id.to_string();
            async move {
                managed
                    .replace_authoritatively(BTreeMap::from([(
                        provider_id,
                        secrecy::SecretString::from("managed-secret"),
                    )]))
                    .await
            }
        });
        tokio::task::yield_now().await;
        assert!(
            !transition.is_finished(),
            "managed ownership must not change in the middle of a mutation"
        );

        release.notify_one();
        assert_eq!(
            mutation.await.unwrap().unwrap(),
            CredentialMutationResult::Verified
        );
        transition.await.unwrap().unwrap();
        assert_eq!(
            service
                .delete_credential(&provider)
                .await
                .unwrap_err()
                .code(),
            CREDENTIAL_REJECTED
        );
    }

    #[tokio::test]
    async fn missing_validator_and_missing_credential_have_stable_codes() {
        let no_validator = harness([], None, false, false);
        let error = no_validator
            .service
            .store_credential(
                &no_validator.provider,
                SensitiveString::new("candidate".to_string()),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code(), ADAPTER_NOT_AVAILABLE);

        let missing = harness([], None, false, true);
        let error = missing
            .service
            .revalidate_credential(&missing.provider)
            .await
            .unwrap_err();
        assert_eq!(error.code(), CREDENTIAL_MISSING);
    }
}

use super::*;
use crate::credential_resolver::CredentialResolver;
use crate::credential_resolver::EnvironmentSource;
use crate::credential_resolver::PrivateCredentialStatus;
use crate::credential_store::CredentialRecordStore;
use crate::credential_store::KeychainCredentialStore;
use crate::credential_store::StoredCredential;
use crate::credential_store::VerificationState;
use crate::credential_validation::Clock;
use crate::credential_validation::CredentialService;
use crate::credential_validation::CredentialValidator;
use crate::credential_validation::ValidationFuture;
use crate::credential_validation::ValidationOutcome;
use crate::error::MODEL_NOT_REGISTERED;
use crate::error::MODEL_UNAVAILABLE;
use crate::error::PROVIDER_UNAVAILABLE;
use crate::ids::AdapterId;
use crate::ids::DirectResponsesPolicyId;
use crate::ids::ProductModelId;
use crate::ids::ProviderId;
use crate::provider_registry::AdapterRegistration;
use crate::provider_registry::DirectResponsesRegistration;
use crate::provider_registry::ModelCapabilities;
use crate::provider_registry::ModelSpec;
use crate::provider_registry::ProviderRegistry;
use crate::provider_registry::ProviderSpec;
use chrono::Utc;
use codex_keyring_store::tests::MockKeyringStore;
use codex_protocol::openai_models::ReasoningEffort;
use codex_tui::CredentialMutation;
use codex_tui::CredentialStatus;
use codex_tui::ModelReadiness;
use codex_tui::TuiModelRuntime;
use codex_utils_sensitive_string::SensitiveString;
use std::collections::BTreeMap;
use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::Mutex;

#[derive(Debug)]
struct FakeEnvironment(BTreeMap<String, String>);

impl EnvironmentSource for FakeEnvironment {
    fn value(&self, name: &str) -> Option<String> {
        self.0.get(name).cloned()
    }
}

#[derive(Debug)]
struct QueuedValidator(Mutex<VecDeque<ValidationOutcome>>);

impl CredentialValidator for QueuedValidator {
    fn validate<'a>(
        &'a self,
        _provider: &'a ProviderSpec,
        _credential: &'a SensitiveString,
    ) -> ValidationFuture<'a> {
        Box::pin(async move {
            self.0
                .lock()
                .unwrap()
                .pop_front()
                .expect("queued validation outcome")
        })
    }
}

#[derive(Debug)]
struct TestClock;

impl Clock for TestClock {
    fn now(&self) -> chrono::DateTime<Utc> {
        Utc::now()
    }
}

fn provider(id: &str, display_name: &str, environment: &str, adapter: &str) -> ProviderSpec {
    ProviderSpec {
        id: ProviderId::new(id).unwrap(),
        display_name: display_name.to_string(),
        credential_env: environment.to_string(),
        transport: crate::provider_registry::ProviderTransport::Adapter {
            adapter_id: AdapterId::new(adapter).unwrap(),
        },
        kind: crate::provider_registry::ProviderKind::ModelProvider,
        validation_policy: crate::provider_registry::CredentialValidationPolicy::Eager,
    }
}

fn direct_provider(id: &str, display_name: &str, environment: &str, policy: &str) -> ProviderSpec {
    ProviderSpec {
        id: ProviderId::new(id).unwrap(),
        display_name: display_name.to_string(),
        credential_env: environment.to_string(),
        transport: crate::provider_registry::ProviderTransport::DirectResponses {
            policy_id: DirectResponsesPolicyId::new(policy).unwrap(),
        },
        kind: crate::provider_registry::ProviderKind::ModelProvider,
        validation_policy: crate::provider_registry::CredentialValidationPolicy::Eager,
    }
}

fn model(provider: &ProviderSpec, production_ready: bool) -> (ModelSpec, AdapterRegistration) {
    let adapter_id = match &provider.transport {
        crate::provider_registry::ProviderTransport::Adapter { adapter_id } => adapter_id.clone(),
        crate::provider_registry::ProviderTransport::DirectResponses { .. } => {
            panic!("test helper expects an adapter provider")
        }
    };
    (
        ModelSpec {
            id: ProductModelId::new(format!("{}/model", provider.id)).unwrap(),
            display_name: "Test Model".to_string(),
            description: "test model".to_string(),
            provider_id: provider.id.clone(),
            upstream_model_id: "upstream-model".to_string(),
            is_default: true,
            capabilities: ModelCapabilities {
                context_window: 64_000,
                max_output_tokens: 8_192,
                supports_images: false,
                supports_parallel_tool_calls: true,
                supports_search_tool: false,
                supports_reasoning_summaries: false,
                reasoning_efforts: vec![ReasoningEffort::Medium],
                base_instructions: "test".to_string(),
            },
        },
        AdapterRegistration {
            id: adapter_id,
            production_ready,
        },
    )
}

fn direct_model(
    provider: &ProviderSpec,
    production_ready: bool,
) -> (ModelSpec, DirectResponsesRegistration) {
    let policy_id = match &provider.transport {
        crate::provider_registry::ProviderTransport::DirectResponses { policy_id } => {
            policy_id.clone()
        }
        crate::provider_registry::ProviderTransport::Adapter { .. } => {
            panic!("test helper expects a direct Responses provider")
        }
    };
    (
        ModelSpec {
            id: ProductModelId::new(format!("{}/model", provider.id)).unwrap(),
            display_name: "Test Model".to_string(),
            description: "test model".to_string(),
            provider_id: provider.id.clone(),
            upstream_model_id: "upstream-model".to_string(),
            is_default: true,
            capabilities: ModelCapabilities {
                context_window: 64_000,
                max_output_tokens: 8_192,
                supports_images: false,
                supports_parallel_tool_calls: true,
                supports_search_tool: false,
                supports_reasoning_summaries: false,
                reasoning_efforts: vec![ReasoningEffort::Medium],
                base_instructions: "test".to_string(),
            },
        },
        DirectResponsesRegistration {
            id: policy_id,
            production_ready,
        },
    )
}

fn runtime_parts(
    registry: ProviderRegistry,
    environment: BTreeMap<String, String>,
    validators: BTreeMap<ProviderId, Arc<dyn CredentialValidator>>,
) -> (CatalystTuiModelRuntime, Arc<KeychainCredentialStore>) {
    let store = Arc::new(KeychainCredentialStore::new(Arc::new(
        MockKeyringStore::default(),
    )));
    let record_store: Arc<dyn CredentialRecordStore> = store.clone();
    let resolver = Arc::new(CredentialResolver::new(
        Arc::new(FakeEnvironment(environment)),
        record_store.clone(),
    ));
    let service = Arc::new(CredentialService::new(
        resolver,
        record_store,
        validators,
        Arc::new(TestClock),
    ));
    let registry = Arc::new(registry);
    let control = Arc::new(CatalystControlService::new(registry.clone(), service));
    (CatalystTuiModelRuntime::new(registry, control), store)
}

fn seed(store: &KeychainCredentialStore, provider: &ProviderSpec, state: VerificationState) {
    store
        .save(
            provider,
            &StoredCredential {
                api_key: SensitiveString::new(format!("{}-secret", provider.id)),
                verification_state: state,
                last_verified_at: None,
                base_url: None,
            },
        )
        .unwrap();
}

#[tokio::test]
async fn credential_list_contains_every_provider_and_status() {
    let catalog =
        crate::catalog::parse_provider_catalog_toml(include_str!("../../../example.toml"), "")
            .unwrap();
    let registry = ProviderRegistry::new(
        catalog
            .providers
            .into_iter()
            .map(|definition| definition.provider)
            .collect(),
        vec![],
        vec![],
        vec![],
    )
    .unwrap();
    let environment = [("CATALYST_GLM_API_KEY".to_string(), "env-secret".to_string())]
        .into_iter()
        .collect();
    let providers = registry.providers().cloned().collect::<Vec<_>>();
    let (runtime, store) = runtime_parts(registry, environment, BTreeMap::new());
    let qwen = providers
        .iter()
        .find(|provider| provider.id.as_str() == "qwen")
        .unwrap();
    let minimax = providers
        .iter()
        .find(|provider| provider.id.as_str() == "minimax")
        .unwrap();
    seed(&store, qwen, VerificationState::Verified);
    seed(&store, minimax, VerificationState::Unverified);

    let entries = runtime.list_credentials().await.unwrap();
    assert_eq!(entries.len(), 6);
    assert_eq!(entries[0].display_name, "DeepSeek");
    let statuses = entries
        .iter()
        .map(|entry| (entry.id.as_str(), entry.status.clone()))
        .collect::<BTreeMap<_, _>>();
    assert_eq!(statuses["glm"], CredentialStatus::EnvironmentOverride);
    assert_eq!(statuses["qwen"], CredentialStatus::Verified);
    assert_eq!(statuses["minimax"], CredentialStatus::Unverified);
    assert_eq!(statuses["deepseek"], CredentialStatus::Missing);
    assert_eq!(statuses["tavily"], CredentialStatus::Missing);
    assert_eq!(statuses["openai"], CredentialStatus::Missing);
    assert_eq!(
        entries
            .iter()
            .find(|entry| entry.id == "tavily")
            .unwrap()
            .group,
        CredentialGroup::SearchServices
    );
    assert!(
        entries
            .iter()
            .filter(|entry| entry.id != "tavily")
            .all(|entry| entry.group == CredentialGroup::ModelProviders)
    );
}

#[tokio::test]
async fn onboarding_providers_include_only_active_models() {
    let deepseek = direct_provider(
        "deepseek",
        "DeepSeek",
        "CATALYST_DEEPSEEK_API_KEY",
        "deepseek-responses",
    );
    let glm = provider("glm", "GLM", "CATALYST_GLM_API_KEY", "glm-responses");
    let (deepseek_model, deepseek_direct) = direct_model(&deepseek, true);
    let (glm_model, glm_adapter) = model(&glm, false);
    let registry = ProviderRegistry::new(
        vec![deepseek.clone(), glm],
        vec![deepseek_model, glm_model],
        vec![glm_adapter],
        vec![deepseek_direct],
    )
    .unwrap();
    let (runtime, _) = runtime_parts(registry, BTreeMap::new(), BTreeMap::new());

    let providers = runtime.list_onboarding_providers().await.unwrap();

    assert_eq!(providers.len(), 1);
    assert_eq!(providers[0].id, "deepseek");
    assert_eq!(providers[0].display_name, "DeepSeek");
    assert_eq!(providers[0].credential.status, CredentialStatus::Missing);
    assert_eq!(providers[0].model_ids, vec!["deepseek/model"]);
}

#[tokio::test]
async fn model_readiness_resolves_provider_scope() {
    let provider = direct_provider(
        "deepseek",
        "DeepSeek",
        "CATALYST_DEEPSEEK_API_KEY",
        "deepseek-responses",
    );
    let (model, direct) = direct_model(&provider, true);
    let registry =
        ProviderRegistry::new(vec![provider], vec![model], vec![], vec![direct]).unwrap();
    let (runtime, _) = runtime_parts(registry, BTreeMap::new(), BTreeMap::new());
    let readiness = runtime
        .model_readiness("deepseek/model".to_string())
        .await
        .unwrap();
    let ModelReadiness::MissingCredential(entry) = readiness else {
        panic!("missing credential expected");
    };
    assert_eq!(entry.id, "deepseek");
    assert_eq!(entry.environment_variable, "CATALYST_DEEPSEEK_API_KEY");
}

#[tokio::test]
async fn ready_statuses_and_route_errors_are_mapped() {
    for private_status in [
        PrivateCredentialStatus::EnvironmentOverride,
        PrivateCredentialStatus::Verified,
        PrivateCredentialStatus::Unverified,
    ] {
        let provider = provider("fake", "Fake", "FAKE_API_KEY", "fake-adapter");
        let (model, adapter) = model(&provider, true);
        let registry =
            ProviderRegistry::new(vec![provider.clone()], vec![model], vec![adapter], vec![])
                .unwrap();
        let environment = if private_status == PrivateCredentialStatus::EnvironmentOverride {
            [("FAKE_API_KEY".to_string(), "env-secret".to_string())]
                .into_iter()
                .collect()
        } else {
            BTreeMap::new()
        };
        let (runtime, store) = runtime_parts(registry, environment, BTreeMap::new());
        if private_status == PrivateCredentialStatus::Verified {
            seed(&store, &provider, VerificationState::Verified);
        } else if private_status == PrivateCredentialStatus::Unverified {
            seed(&store, &provider, VerificationState::Unverified);
        }
        assert_eq!(
            runtime
                .model_readiness("fake/model".to_string())
                .await
                .unwrap(),
            ModelReadiness::Ready
        );
        let error = runtime
            .model_readiness("fake/missing".to_string())
            .await
            .unwrap_err();
        assert_eq!(error.code, MODEL_NOT_REGISTERED);
    }

    let provider = provider("cold", "Cold", "COLD_API_KEY", "cold-adapter");
    let (model, adapter) = model(&provider, false);
    let registry =
        ProviderRegistry::new(vec![provider], vec![model], vec![adapter], vec![]).unwrap();
    let (runtime, _) = runtime_parts(registry, BTreeMap::new(), BTreeMap::new());
    let error = runtime
        .model_readiness("cold/model".to_string())
        .await
        .unwrap_err();
    assert_eq!(error.code, MODEL_UNAVAILABLE);
}

#[tokio::test]
async fn mutations_map_results_and_redact_errors() {
    let provider = provider("glm", "GLM", "CATALYST_GLM_API_KEY", "glm-responses");
    let registry = ProviderRegistry::new(vec![provider.clone()], vec![], vec![], vec![]).unwrap();
    let validator: Arc<dyn CredentialValidator> = Arc::new(QueuedValidator(Mutex::new(
        [
            ValidationOutcome::Valid,
            ValidationOutcome::TransientUnavailable {
                warning: "Validation temporarily unavailable.".to_string(),
            },
            ValidationOutcome::AuthenticationRejected,
        ]
        .into(),
    )));
    let validators = [(provider.id.clone(), validator)].into_iter().collect();
    let (runtime, _) = runtime_parts(registry, BTreeMap::new(), validators);

    assert_eq!(
        runtime
            .store_credential(
                "glm".to_string(),
                SensitiveString::new("first-secret".to_string()),
            )
            .await
            .unwrap(),
        CredentialMutation::Verified
    );
    assert_eq!(
        runtime
            .revalidate_credential("glm".to_string())
            .await
            .unwrap(),
        CredentialMutation::SavedUnverified {
            warning: "Validation temporarily unavailable.".to_string(),
        }
    );
    let error = runtime
        .store_credential(
            "glm".to_string(),
            SensitiveString::new("seeded-secret-marker-7f3c".to_string()),
        )
        .await
        .unwrap_err();
    let rendered = format!("{error}\n{error:?}");
    assert!(!rendered.contains("seeded-secret-marker-7f3c"));

    let unknown = runtime
        .delete_credential("unknown".to_string())
        .await
        .unwrap_err();
    assert_eq!(unknown.code, PROVIDER_UNAVAILABLE);
    runtime.delete_credential("glm".to_string()).await.unwrap();
}

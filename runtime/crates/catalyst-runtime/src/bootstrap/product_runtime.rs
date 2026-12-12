//! Composition root for the shared product Runtime.
//!
//! Builders create and connect services for TUI and App Server. Credential and
//! Private Skill lifecycle policy remain in their owning service modules.

use crate::adapter::AdapterRegistry;
use crate::bootstrap::private_skill_runtime::build_plaintext_skill_runtime;
use crate::bootstrap::private_skill_runtime::build_private_skill_runtime;
#[cfg(debug_assertions)]
use crate::bootstrap::private_skill_runtime::build_private_skill_runtime_with_key_access;
use crate::browser::BrowserToolConfig;
use crate::browser::extension::CatalystBrowserExtension;
use crate::control::CatalystControlService;
use crate::credential_resolver::CredentialResolver;
use crate::credential_resolver::ProcessEnvironment;
use crate::credential_store::CredentialRecordStore;
use crate::credential_store::EphemeralCredentialStore;
use crate::credential_store::FileCredentialStore;
use crate::credential_validation::CredentialService;
use crate::credential_validation::CredentialValidator;
use crate::credential_validation::SystemClock;
use crate::deepseek;
use crate::direct_responses::DirectResponsesRegistry;
use crate::error::BROWSER_TOOL_UNAVAILABLE;
use crate::error::CatalystResult;
use crate::ids::ProviderId;
use crate::managed_credentials::ManagedCredentialCache;
use crate::model_catalog::build_model_catalog;
use crate::model_catalog::build_model_runtime_policies;
use crate::openai;
use crate::private_skills::PrivateSkillReadiness;
use crate::private_skills::PrivateSkillReleaseConfig;
use crate::private_skills::PrivateSkillRuntime;
#[cfg(debug_assertions)]
use crate::private_skills::load_development_private_skill_authorization;
use crate::prompts::CATALYST_BASE_INSTRUCTIONS;
use crate::provider_registry::CredentialValidationPolicy;
use crate::provider_registry::ProviderCatalog;
use crate::provider_registry::ProviderRegistry;
use crate::provider_registry::ProviderTransport;
use crate::qwen;
use crate::search::backend::SearchBackendId;
use crate::search::backend::SearchProviderRegistry;
use crate::search::deepseek::DEEPSEEK_SEARCH_API_BASE_URL;
use crate::search::deepseek::DeepSeekSearchBackend;
use crate::search::extension::CatalystSearchCredentialAccess;
use crate::search::extension::CatalystSearchExtension;
use crate::transport::CatalystTransport;
use catalyst_auth_client::CatalystAuthClient;
use catalyst_auth_client::ProductSessionStore;
use catalyst_providers::bootstrap::catalog_validation::validate_runtime_catalog;
use catalyst_providers::bootstrap::direct_responses::direct_responses_policies_with_overrides;
use catalyst_providers::catalog::COMPACT_MODEL_ROLE;
use catalyst_providers::catalog::SCHEDULE_TEXT_MODEL_ROLE;
use catalyst_providers::catalog::SCHEDULE_VISION_MODEL_ROLE;
use catalyst_providers::catalog::TITLE_MODEL_ROLE;
use catalyst_providers::catalog::local_file::load_provider_catalog;
use catalyst_providers::model_list_validator::StandardResponsesCredentialValidator;

use catalyst_document_runtime::DocumentRuntimeService;
use catalyst_private_skills::PrivateSkillProvider;
use catalyst_private_skills::PrivateSkillsExtension;
use catalyst_private_skills::SkillKeyAccess;
use codex_api::HttpTransportHandle;
use codex_api::ReqwestTransport;
use codex_keyring_store::CredentialStoreError;
use codex_keyring_store::KeyringStore;
use codex_login::default_client::build_reqwest_client;
use codex_protocol::openai_models::ModelsResponse;
use codex_skills_extension::SkillProviderSource;
use std::collections::BTreeMap;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use crate::private_skill_session::PrivateSkillSessionManager;

use crate::credential_coordination::ManagedCredentialCoordinator;
use crate::credential_coordination::sync_managed_credentials;

const DEFAULT_AUTH_BASE_URL: &str = "https://auth.wisetokenai.com/";
const DEFAULT_LEGACY_AUTH_BASE_URL: &str = "https://easybacktest.cn/catalyst-skill-auth/";
/// Optional explicit proxy override for the authorization service.
const AUTH_PROXY_ENV: &str = "CATALYST_AUTH_PROXY";
const LEGACY_AUTH_BASE_URL_ENV: &str = "CATALYST_LEGACY_AUTH_BASE_URL";
#[derive(Debug)]
pub struct ProductRuntime {
    pub auth_client: Arc<CatalystAuthClient>,
    pub base_instructions: &'static str,
    pub registry: Arc<ProviderRegistry>,
    pub control_service: Arc<CatalystControlService>,
    pub catalog: Option<ModelsResponse>,
    pub model_runtime_policies: std::collections::HashMap<String, codex_core::ModelRuntimePolicy>,
    pub compact_model: String,
    pub title_model: String,
    pub schedule_text_model: String,
    pub schedule_vision_model: String,
    pub http_transport: HttpTransportHandle,
    pub search_registry: Arc<SearchProviderRegistry>,
    pub search_extension: Arc<CatalystSearchExtension>,
    pub browser_extension: Option<Arc<CatalystBrowserExtension>>,
    pub document_runtime: Arc<DocumentRuntimeService>,
    pub private_skill_source: SkillProviderSource,
    pub private_skill_provider: Arc<PrivateSkillProvider>,
    pub private_skills_extension: Arc<PrivateSkillsExtension>,
    pub private_skill_readiness: PrivateSkillReadiness,
    pub session_manager: Arc<PrivateSkillSessionManager>,
    pub managed_credentials: Arc<ManagedCredentialCache>,
    pub managed_credentials_required: bool,
    pub credential_coordinator: ManagedCredentialCoordinator,
}

impl ProductRuntime {
    pub async fn initialize_private_skill_session(&self) -> CatalystResult<()> {
        self.session_manager.initialize_at_boot().await
    }

    pub fn private_skill_session_readiness(&self) -> PrivateSkillReadiness {
        self.session_manager.session_readiness()
    }

    pub async fn sync_managed_credentials(&self) -> CatalystResult<usize> {
        sync_managed_credentials(&self.auth_client, &self.managed_credentials).await
    }
}

pub fn build_product_runtime() -> CatalystResult<ProductRuntime> {
    build_product_runtime_with_plaintext_skills(None)
}

pub fn build_product_runtime_with_plaintext_skills(
    skills_dir: Option<PathBuf>,
) -> CatalystResult<ProductRuntime> {
    let auth_client = build_default_auth_client()?;
    let current_exe = std::env::current_exe().map_err(|_| document_runtime_error())?;
    let document_runtime = Arc::new(DocumentRuntimeService::new(document_runtime_root(
        &current_exe,
    )?));
    let private_skills = build_plaintext_skill_runtime(skills_dir, std::env::temp_dir())?;
    assemble_product_runtime(auth_client, document_runtime, private_skills, None)
}

pub fn build_product_runtime_with_private_skills(
    _private_skills_release: Option<PathBuf>,
) -> CatalystResult<ProductRuntime> {
    build_product_runtime_with_plaintext_skills(None)
}

/// Build the normally routed HTTP client for the Catalyst authorization service.
fn build_auth_http_client() -> reqwest::Client {
    crate::http_client::build_client(AUTH_PROXY_ENV, "authorization")
}

fn build_default_auth_client() -> CatalystResult<Arc<CatalystAuthClient>> {
    let configured_base_url = std::env::var("CATALYST_AUTH_BASE_URL").ok();
    let auth_base_url = resolve_auth_base_url(configured_base_url.clone())?;
    let legacy_auth_base_url =
        resolve_legacy_auth_base_url(std::env::var(LEGACY_AUTH_BASE_URL_ENV).ok())?;
    Ok(Arc::new(
        CatalystAuthClient::new_with_better_auth_base(
            legacy_auth_base_url,
            auth_base_url,
            build_auth_http_client(),
            ProductSessionStore::for_runtime(Arc::new(NoopKeyringStore)),
        )
        .map_err(|error| {
            crate::error::CatalystError::new(
                crate::error::AUTH_SERVER_UNAVAILABLE,
                error.message(),
                None,
            )
        })?,
    ))
}

#[cfg(debug_assertions)]
pub fn build_product_runtime_with_development_private_skills(
    private_skills_release: Option<PathBuf>,
    development_envelope: PathBuf,
) -> CatalystResult<ProductRuntime> {
    let auth_client = build_default_auth_client()?;
    let authorization = load_development_private_skill_authorization(&development_envelope)?;
    let (private_skill_release, key_access) =
        authorization.into_runtime_parts(private_skills_release);
    let current_exe = std::env::current_exe().map_err(|_| document_runtime_error())?;
    let document_runtime = Arc::new(DocumentRuntimeService::new(document_runtime_root(
        &current_exe,
    )?));
    build_product_runtime_with_auth_client_document_runtime_private_skills_and_key_access(
        auth_client,
        document_runtime,
        private_skill_release,
        Some(key_access),
        None,
    )
}

/// Serve private Skills straight from a plaintext source directory (e.g. the
/// repo's `skills/`), packed in-memory with a throwaway local key.
///
/// Dev-only entry point behind `--private-skills-source`. Unlike the signed
/// release path it needs no bundle, no signature, no release sequence and never
/// contacts the auth server, so editing a Skill and restarting is enough to see
/// it. Compiled out of release builds.
#[cfg(debug_assertions)]
pub fn build_product_runtime_with_source_private_skills(
    skills_dir: PathBuf,
) -> CatalystResult<ProductRuntime> {
    build_product_runtime_with_plaintext_skills(Some(skills_dir))
}

fn resolve_auth_base_url(configured: Option<String>) -> CatalystResult<url::Url> {
    url::Url::parse(configured.as_deref().unwrap_or(DEFAULT_AUTH_BASE_URL)).map_err(|_| {
        crate::error::CatalystError::new(
            crate::error::AUTH_SERVER_UNAVAILABLE,
            "CATALYST_AUTH_BASE_URL is invalid.",
            None,
        )
    })
}

fn resolve_legacy_auth_base_url(configured: Option<String>) -> CatalystResult<url::Url> {
    url::Url::parse(
        configured
            .as_deref()
            .unwrap_or(DEFAULT_LEGACY_AUTH_BASE_URL),
    )
    .map_err(|_| {
        crate::error::CatalystError::new(
            crate::error::AUTH_SERVER_UNAVAILABLE,
            "CATALYST_LEGACY_AUTH_BASE_URL is invalid.",
            None,
        )
    })
}

pub fn build_product_runtime_with_auth_client(
    auth_client: Arc<CatalystAuthClient>,
) -> CatalystResult<ProductRuntime> {
    build_product_runtime_with_auth_client_and_private_skills(
        auth_client,
        PrivateSkillReleaseConfig::production(None),
    )
}

/// Build a runtime with an explicitly supplied catalog. This keeps tests and embedded callers from
/// having to mutate the process environment while the normal product entry point remains fail-closed.
pub fn build_product_runtime_with_auth_client_and_provider_catalog(
    auth_client: Arc<CatalystAuthClient>,
    provider_catalog: ProviderCatalog,
) -> CatalystResult<ProductRuntime> {
    let current_exe = std::env::current_exe().map_err(|_| document_runtime_error())?;
    let document_runtime = Arc::new(DocumentRuntimeService::new(document_runtime_root(
        &current_exe,
    )?));
    build_product_runtime_with_auth_client_document_runtime_private_skills_and_key_access(
        auth_client,
        document_runtime,
        PrivateSkillReleaseConfig::production(None),
        None,
        Some(provider_catalog),
    )
}

fn build_product_runtime_with_auth_client_and_private_skills(
    auth_client: Arc<CatalystAuthClient>,
    private_skills: PrivateSkillReleaseConfig,
) -> CatalystResult<ProductRuntime> {
    let current_exe = std::env::current_exe().map_err(|_| document_runtime_error())?;
    let document_runtime = Arc::new(DocumentRuntimeService::new(document_runtime_root(
        &current_exe,
    )?));
    build_product_runtime_with_auth_client_document_runtime_and_private_skills(
        auth_client,
        document_runtime,
        private_skills,
    )
}

pub fn build_product_runtime_with_auth_client_and_document_runtime(
    auth_client: Arc<CatalystAuthClient>,
    document_runtime: Arc<DocumentRuntimeService>,
) -> CatalystResult<ProductRuntime> {
    build_product_runtime_with_auth_client_document_runtime_and_private_skills(
        auth_client,
        document_runtime,
        PrivateSkillReleaseConfig::production(None),
    )
}

pub fn build_product_runtime_with_auth_client_document_runtime_and_private_skills(
    auth_client: Arc<CatalystAuthClient>,
    document_runtime: Arc<DocumentRuntimeService>,
    private_skill_release: PrivateSkillReleaseConfig,
) -> CatalystResult<ProductRuntime> {
    build_product_runtime_with_auth_client_document_runtime_private_skills_and_key_access(
        auth_client,
        document_runtime,
        private_skill_release,
        None,
        None,
    )
}

fn build_product_runtime_with_auth_client_document_runtime_private_skills_and_key_access(
    auth_client: Arc<CatalystAuthClient>,
    document_runtime: Arc<DocumentRuntimeService>,
    private_skill_release: PrivateSkillReleaseConfig,
    #[cfg_attr(not(debug_assertions), allow(unused_variables))] development_key_access: Option<
        Arc<dyn SkillKeyAccess>,
    >,
    provider_catalog: Option<ProviderCatalog>,
) -> CatalystResult<ProductRuntime> {
    #[cfg(debug_assertions)]
    let private_skills = match development_key_access {
        Some(keys) => build_private_skill_runtime_with_key_access(
            private_skill_release,
            keys,
            std::env::temp_dir(),
        )?,
        None => build_private_skill_runtime(
            private_skill_release,
            auth_client.clone(),
            std::env::temp_dir(),
        )?,
    };
    #[cfg(not(debug_assertions))]
    let private_skills = build_private_skill_runtime(
        private_skill_release,
        auth_client.clone(),
        std::env::temp_dir(),
    )?;
    assemble_product_runtime(
        auth_client,
        document_runtime,
        private_skills,
        provider_catalog,
    )
}

fn assemble_product_runtime(
    auth_client: Arc<CatalystAuthClient>,
    document_runtime: Arc<DocumentRuntimeService>,
    private_skills: PrivateSkillRuntime,
    provider_catalog: Option<ProviderCatalog>,
) -> CatalystResult<ProductRuntime> {
    let provider_catalog = match provider_catalog {
        Some(provider_catalog) => provider_catalog,
        None => load_provider_catalog(CATALYST_BASE_INSTRUCTIONS)?,
    };
    validate_runtime_catalog(&provider_catalog)?;
    let registry = Arc::new(provider_catalog.registry()?);
    let role_model = |role| {
        provider_catalog
            .model_role(role)
            .expect("validated provider catalog includes required model roles")
            .to_string()
    };
    let compact_model = role_model(COMPACT_MODEL_ROLE);
    let title_model = role_model(TITLE_MODEL_ROLE);
    let schedule_text_model = role_model(SCHEDULE_TEXT_MODEL_ROLE);
    let schedule_vision_model = role_model(SCHEDULE_VISION_MODEL_ROLE);
    let store: Arc<dyn CredentialRecordStore> = runtime_credential_store();
    let managed_credentials = Arc::new(ManagedCredentialCache::default());
    let resolver = Arc::new(CredentialResolver::with_managed_cache(
        Arc::new(ProcessEnvironment),
        store.clone(),
        managed_credentials.clone(),
    ));
    let upstream =
        HttpTransportHandle::from_transport(ReqwestTransport::new(build_reqwest_client()));
    // This provider gets its own client so normal system routing applies unless `PROXY_ENV`
    // explicitly overrides it.
    let openai_upstream =
        HttpTransportHandle::from_transport(ReqwestTransport::new(openai::build_http_client()));
    let adapters = Arc::new(AdapterRegistry::new(Vec::new())?);
    let mut validators: BTreeMap<ProviderId, Arc<dyn CredentialValidator>> = BTreeMap::new();
    for definition in &provider_catalog.providers {
        if !matches!(
            definition.provider.validation_policy,
            CredentialValidationPolicy::Eager
        ) || !definition
            .models
            .iter()
            .any(|model| registry.active_models().any(|active| active.id == model.id))
        {
            continue;
        }
        let endpoint = provider_catalog
            .endpoint(&definition.provider.id)
            .ok_or_else(|| {
                crate::error::CatalystError::new(
                    crate::error::ADAPTER_NOT_AVAILABLE,
                    "An active provider is missing its endpoint.",
                    Some("Fix the local provider catalog.".to_string()),
                )
            })?
            .to_string();
        let validator: Arc<dyn CredentialValidator> = match &definition.provider.transport {
            ProviderTransport::DirectResponses { policy_id }
                if policy_id.as_str() == deepseek::POLICY_ID =>
            {
                Arc::new(deepseek::validator::DeepSeekCredentialValidator::new(
                    upstream.clone(),
                    endpoint,
                ))
            }
            ProviderTransport::DirectResponses { policy_id }
                if policy_id.as_str() == qwen::POLICY_ID =>
            {
                Arc::new(qwen::validator::QwenCredentialValidator::new(
                    upstream.clone(),
                    endpoint,
                ))
            }
            ProviderTransport::DirectResponses { policy_id }
                if policy_id.as_str() == openai::POLICY_ID =>
            {
                Arc::new(openai::validator::OpenAiCredentialValidator::new(
                    openai_upstream.clone(),
                    endpoint,
                ))
            }
            ProviderTransport::DirectResponses { .. } => Arc::new(
                StandardResponsesCredentialValidator::new(upstream.clone(), endpoint),
            ),
            ProviderTransport::Adapter { .. } => {
                return Err(crate::error::CatalystError::new(
                    crate::error::ADAPTER_NOT_AVAILABLE,
                    "An active provider adapter is unavailable.",
                    Some("Fix the local provider catalog.".to_string()),
                ));
            }
        };
        validators.insert(definition.provider.id.clone(), validator);
    }
    let service = Arc::new(CredentialService::new(
        resolver.clone(),
        store,
        validators,
        Arc::new(SystemClock),
    ));
    let deepseek_provider = registry
        .providers()
        .find(|provider| provider.id.as_str() == "deepseek")
        .cloned()
        .expect("validated provider catalog includes DeepSeek");
    service.seed_base_url(&deepseek_provider);
    let default_endpoints = provider_catalog
        .providers
        .iter()
        .filter_map(|definition| {
            definition
                .endpoint
                .as_ref()
                .map(|endpoint| (definition.provider.id.clone(), endpoint.clone()))
        })
        .collect::<BTreeMap<_, _>>();
    let control_service = Arc::new(
        CatalystControlService::new(registry.clone(), service.clone())
            .with_default_endpoints(default_endpoints),
    );
    let catalog = build_model_catalog(&registry)?;
    let model_runtime_policies = build_model_runtime_policies(&registry);
    let deepseek_default_base_url = provider_catalog
        .endpoint(&deepseek_provider.id)
        .unwrap_or(DEEPSEEK_SEARCH_API_BASE_URL)
        .to_string();
    let deepseek_base_url_resolver: Arc<dyn Fn() -> String + Send + Sync> = {
        let service = Arc::clone(&service);
        let provider_id = deepseek_provider.id.clone();
        let default_url = deepseek_default_base_url.clone();
        Arc::new(move || service.effective_base_url(&provider_id, &default_url))
    };
    let deepseek_search_backend = Arc::new(DeepSeekSearchBackend::new_dynamic(
        upstream.clone(),
        deepseek_base_url_resolver.clone(),
        Duration::from_secs(30),
    ));
    let search_registry = Arc::new(
        SearchProviderRegistry::new(
            vec![deepseek_search_backend],
            SearchBackendId::new("deepseek").expect("fixed DeepSeek backend ID is valid"),
        )
        .expect("fixed search backend registry is valid"),
    );
    let search_credentials = Arc::new(CatalystSearchCredentialAccess::new(
        deepseek_provider,
        resolver.clone(),
        service.clone(),
    ));
    let search_extension = Arc::new(CatalystSearchExtension::new(
        search_registry.clone(),
        search_credentials,
    ));
    let browser_extension = BrowserToolConfig::from_env()
        .and_then(|config| config.map(CatalystBrowserExtension::new).transpose())
        .map_err(|error| {
            crate::error::CatalystError::new(
                BROWSER_TOOL_UNAVAILABLE,
                error.to_string(),
                Some(
                    "Restart Catalyst Workbench to recreate the Electron browser capability."
                        .to_string(),
                ),
            )
        })?
        .map(Arc::new);
    let direct_responses = Arc::new(DirectResponsesRegistry::new(
        direct_responses_policies_with_overrides(
            &provider_catalog,
            Some(deepseek_base_url_resolver),
        )?,
    )?);
    let http_transport = CatalystTransport::new(
        registry.clone(),
        adapters,
        direct_responses,
        resolver,
        upstream,
    );
    let http_transport = if registry.provider(&ProviderId::new("openai")?).is_some() {
        http_transport
            .with_provider_upstream(ProviderId::new("openai")?, openai_upstream)
            .into_handle()
    } else {
        http_transport.into_handle()
    };
    let session_manager = Arc::new(PrivateSkillSessionManager::new(
        auth_client.clone(),
        private_skills.provider.clone(),
        private_skills.readiness.clone(),
    ));
    let credential_coordinator = ManagedCredentialCoordinator::disabled();
    Ok(ProductRuntime {
        auth_client,
        base_instructions: CATALYST_BASE_INSTRUCTIONS,
        registry,
        control_service,
        catalog,
        model_runtime_policies,
        compact_model,
        title_model,
        schedule_text_model,
        schedule_vision_model,
        http_transport,
        search_registry,
        search_extension,
        browser_extension,
        document_runtime,
        private_skill_source: private_skills.source,
        private_skill_provider: private_skills.provider.clone(),
        private_skills_extension: private_skills.extension,
        private_skill_readiness: private_skills.readiness.clone(),
        session_manager: session_manager.clone(),
        credential_coordinator,
        managed_credentials,
        managed_credentials_required: false,
    })
}

#[derive(Debug, Default)]
struct NoopKeyringStore;

impl KeyringStore for NoopKeyringStore {
    fn load(&self, _service: &str, _account: &str) -> Result<Option<String>, CredentialStoreError> {
        Ok(None)
    }

    fn save(&self, _service: &str, _account: &str, _value: &str) -> Result<(), CredentialStoreError> {
        Ok(())
    }

    fn delete(&self, _service: &str, _account: &str) -> Result<bool, CredentialStoreError> {
        Ok(false)
    }
}

fn runtime_credential_store() -> Arc<dyn CredentialRecordStore> {
    #[cfg(debug_assertions)]
    if std::env::var("CATALYST_E2E_EMPTY_KEYRING").as_deref() == Ok("1")
        || std::env::var("CATALYST_E2E_ACCOUNT_BYPASS").as_deref() == Ok("1")
    {
        return Arc::new(EphemeralCredentialStore::default());
    }
    if let Some(codex_home) = std::env::var_os("CODEX_HOME").filter(|value| !value.is_empty()) {
        return Arc::new(FileCredentialStore::new(
            PathBuf::from(codex_home).join("credentials.json"),
        ));
    }
    if let Some(home) = std::env::var_os("HOME").filter(|value| !value.is_empty()) {
        return Arc::new(FileCredentialStore::new(
            PathBuf::from(home)
                .join(".catalyst-oss")
                .join("credentials.json"),
        ));
    }
    Arc::new(EphemeralCredentialStore::default())
}

fn document_runtime_root(current_exe: &Path) -> CatalystResult<PathBuf> {
    current_exe
        .parent()
        .and_then(Path::parent)
        .map(|release_root| release_root.join("runtime"))
        .ok_or_else(document_runtime_error)
}

fn document_runtime_error() -> crate::error::CatalystError {
    crate::error::CatalystError::new(
        crate::error::SKILL_RUNTIME_UNAVAILABLE,
        "The managed document runtime location could not be resolved.",
        None,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn example_catalog() -> ProviderCatalog {
        crate::catalog::parse_provider_catalog_toml(
            include_str!("../../../../example.toml"),
            CATALYST_BASE_INSTRUCTIONS,
        )
        .unwrap()
    }

    #[test]
    fn production_auth_base_url_defaults_to_public_domain() {
        assert_eq!(
            resolve_auth_base_url(None).unwrap().as_str(),
            "https://auth.wisetokenai.com/"
        );
    }

    #[test]
    fn production_auth_base_url_allows_environment_override() {
        let url = resolve_auth_base_url(Some("http://127.0.0.1:9417/".to_string()))
            .expect("development auth URL should be valid");

        assert_eq!(url.as_str(), "http://127.0.0.1:9417/");
    }

    #[test]
    fn legacy_auth_base_url_is_isolated_from_the_better_auth_override() {
        assert_eq!(
            resolve_legacy_auth_base_url(None).unwrap().as_str(),
            "https://easybacktest.cn/catalyst-skill-auth/"
        );
        assert_eq!(
            resolve_legacy_auth_base_url(Some("http://127.0.0.1:9418/".to_string()))
                .unwrap()
                .as_str(),
            "http://127.0.0.1:9418/"
        );
    }

    #[test]
    fn production_runtime_activates_native_responses_providers_with_deepseek_pro_as_default() {
        let auth = Arc::new(
            CatalystAuthClient::new(
                url::Url::parse("http://127.0.0.1:9/").unwrap(),
                build_reqwest_client(),
                ProductSessionStore::new(Arc::new(NoopKeyringStore)),
            )
            .unwrap(),
        );
        let runtime =
            build_product_runtime_with_auth_client_and_provider_catalog(auth, example_catalog())
                .unwrap();
        let catalog = runtime.catalog.expect("verified catalog is active");
        assert_eq!(runtime.registry.active_models().count(), 7);
        assert_eq!(catalog.models.len(), 7);
        let snapshot = runtime.control_service.provider_snapshot().unwrap();
        let snapshot_models = snapshot
            .model_providers
            .into_iter()
            .flat_map(|provider| provider.models.into_iter().map(|model| model.id))
            .collect::<std::collections::BTreeSet<_>>();
        let catalog_models = catalog
            .models
            .iter()
            .map(|model| model.slug.clone())
            .collect::<std::collections::BTreeSet<_>>();
        assert_eq!(snapshot_models, catalog_models);
        assert_eq!(
            runtime
                .registry
                .active_models()
                .filter(|model| model.provider_id.as_str() == "openai")
                .count(),
            3
        );
        assert_eq!(
            runtime.registry.default_model().unwrap().id.as_str(),
            "deepseek/deepseek-flash"
        );
        assert_eq!(catalog.models[0].slug, "deepseek/deepseek-flash");
        assert_eq!(catalog.models[0].display_name, "DeepSeek V4.1 Flash");
        assert!(!catalog.models[0].supports_search_tool);
        assert_eq!(runtime.compact_model, "deepseek/deepseek-flash");
        assert_eq!(runtime.title_model, "deepseek/deepseek-flash");
        assert_eq!(runtime.schedule_text_model, "deepseek/deepseek-flash");
        assert_eq!(
            runtime.schedule_vision_model,
            "deepseek/deepseek-flash"
        );
        assert_eq!(runtime.search_registry.active().id().as_str(), "deepseek");
        assert_eq!(runtime.search_extension.backend_id(), "deepseek");
        let qwen = runtime
            .registry
            .route(&crate::ids::ProductModelId::new("qwen/qwen3.8-max").unwrap())
            .unwrap();
        assert!(matches!(
            qwen.transport,
            crate::provider_registry::ProviderTransport::DirectResponses { .. }
        ));
        let deepseek = runtime
            .registry
            .route(
                &crate::ids::ProductModelId::new("deepseek/deepseek-flash").unwrap(),
            )
            .unwrap();
        assert!(matches!(
            deepseek.transport,
            crate::provider_registry::ProviderTransport::DirectResponses { policy_id }
                if policy_id.as_str() == crate::deepseek::POLICY_ID
        ));
    }

    #[test]
    fn qwen_flash_routes_through_direct_responses() {
        let auth = Arc::new(
            CatalystAuthClient::new(
                url::Url::parse("http://127.0.0.1:9/").unwrap(),
                build_reqwest_client(),
                ProductSessionStore::new(Arc::new(NoopKeyringStore)),
            )
            .unwrap(),
        );
        let runtime =
            build_product_runtime_with_auth_client_and_provider_catalog(auth, example_catalog())
                .unwrap();
        let route = runtime
            .registry
            .route(&crate::ids::ProductModelId::new("qwen/qwen3.8-flash").unwrap())
            .expect("Qwen3.8 Flash should route through the Qwen provider");

        assert!(matches!(
            route.transport,
            crate::provider_registry::ProviderTransport::DirectResponses { policy_id }
                if policy_id.as_str() == crate::qwen::POLICY_ID
        ));
    }

    #[test]
    fn document_runtime_is_resolved_beside_the_release_bin_directory() {
        let executable = Path::new("release/bin/catalyst-app-server");

        assert_eq!(
            document_runtime_root(executable).unwrap(),
            PathBuf::from("release/runtime")
        );
    }
}

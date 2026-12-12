use std::collections::BTreeMap;
use std::collections::VecDeque;
use std::fs;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;

use bytes::Bytes;
use catalyst_auth_client::CatalystAuthClient;
use catalyst_auth_client::ProductSessionStore;
use catalyst_document_runtime::DocumentRuntimeService;
use catalyst_private_skills::BundleReader;
use catalyst_private_skills::PackRequest;
use catalyst_private_skills::PrivateSkillError;
use catalyst_private_skills::PrivateSkillProvider;
use catalyst_private_skills::PrivateSkillsExtension;
use catalyst_private_skills::PublishedSkillKey;
use catalyst_private_skills::ReleaseIdentity;
use catalyst_private_skills::SkillDataKey;
use catalyst_private_skills::SkillKeyAccess;
use catalyst_private_skills::SkillKeyFuture;
use catalyst_private_skills::pack_skills;
use chrono::TimeZone;
use chrono::Utc;
use codex_api::HttpTransportHandle;
use codex_client::RequestBody;
use codex_client::StreamResponse;
use codex_client::TransportError;
use codex_keyring_store::tests::MockKeyringStore;
use codex_skills_extension::SkillProviderSource;
use codex_skills_extension::catalog::SkillSourceKind;
use codex_utils_sensitive_string::SensitiveString;
use futures::stream;
use http::HeaderMap;
use http::StatusCode;

use crate::adapter::AdapterRegistry;
use crate::bootstrap::product_runtime::ProductRuntime;
use crate::control::CatalystControlService;
use crate::credential_resolver::CredentialResolver;
use crate::credential_resolver::EnvironmentSource;
use crate::credential_store::CredentialRecordStore;
use crate::credential_store::KeychainCredentialStore;
use crate::credential_store::StoredCredential;
use crate::credential_store::VerificationState;
use crate::credential_validation::Clock;
use crate::credential_validation::CredentialService;
use crate::credential_validation::CredentialValidator;
use crate::credential_validation::ValidationFuture;
use crate::credential_validation::ValidationOutcome;
use crate::ids::ProviderId;
use crate::image_generation::CatalystImageGenerationExtension;
use crate::managed_credentials::ManagedCredentialCache;
use crate::market_data::MarketDataExtension;
use crate::provider_registry::ProviderCatalog;
use crate::provider_registry::ProviderSpec;
use crate::search::backend::SearchBackend;
use crate::search::backend::SearchBackendId;
use crate::search::backend::SearchProviderRegistry;
use crate::search::extension::CatalystSearchCredentialAccess;
use crate::search::extension::CatalystSearchExtension;
use crate::search::types::PageContent;
use crate::search::types::ReadRequest;
use crate::search::types::SearchCapabilities;
use crate::search::types::SearchFuture;
use crate::search::types::SearchRequest;
use crate::search::types::SearchResponse;
use crate::search::types::SearchResult;
use crate::test_runtime_path::missing_document_runtime_root;
use crate::transport::CatalystTransport;

#[derive(Debug, Default)]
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
                .expect("validator queue lock")
                .pop_front()
                .expect("queued validation outcome")
        })
    }
}

#[derive(Debug)]
struct FixedClock;

impl Clock for FixedClock {
    fn now(&self) -> chrono::DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 7, 1, 0, 0, 0)
            .single()
            .expect("fixed test timestamp is valid")
    }
}

pub fn test_control_service() -> Arc<CatalystControlService> {
    let registry = Arc::new(
        test_provider_catalog()
            .registry()
            .expect("fixed test registry is valid"),
    );
    let store = Arc::new(KeychainCredentialStore::new(Arc::new(
        MockKeyringStore::default(),
    )));
    let record_store: Arc<dyn CredentialRecordStore> = store.clone();
    let resolver = Arc::new(CredentialResolver::new(
        Arc::new(FakeEnvironment::default()),
        record_store.clone(),
    ));
    let validator = || {
        Arc::new(QueuedValidator(Mutex::new(
            std::iter::repeat_n(ValidationOutcome::Valid, 32).collect(),
        ))) as Arc<dyn CredentialValidator>
    };
    let validators: BTreeMap<ProviderId, Arc<dyn CredentialValidator>> = [
        (
            ProviderId::new("deepseek").expect("fixed provider id"),
            validator(),
        ),
        (
            ProviderId::new("qwen").expect("fixed provider id"),
            validator(),
        ),
    ]
    .into_iter()
    .collect();
    let credentials = Arc::new(CredentialService::new(
        resolver,
        record_store,
        validators,
        Arc::new(FixedClock),
    ));

    let qwen = registry
        .providers()
        .find(|provider| provider.id.as_str() == "qwen")
        .expect("fixed registry includes Qwen");
    store
        .save(
            qwen,
            &StoredCredential {
                api_key: SensitiveString::new("secret-value".to_string()),
                verification_state: VerificationState::Verified,
                last_verified_at: Some(FixedClock.now()),
                base_url: None,
            },
        )
        .expect("seed Qwen credential");

    Arc::new(CatalystControlService::new(registry, credentials))
}

fn test_provider_catalog() -> ProviderCatalog {
    crate::catalog::parse_provider_catalog_toml(
        r#"
version = 2

[model_roles]
compact = "deepseek/deepseek-v4-pro"
title = "deepseek/deepseek-v4-pro"
schedule_text = "deepseek/deepseek-v4-pro"
schedule_vision = "qwen/qwen3.8-max"

[[providers]]
id = "deepseek"
display_name = "DeepSeek"
base_url = "https://deepseek.test"
credential_env = "CATALYST_DEEPSEEK_API_KEY"
transport = "responses"
policy_id = "deepseek-responses"

[[providers.models]]
id = "deepseek/deepseek-v4-pro"
display_name = "DeepSeek V4 Pro"
upstream_model_id = "deepseek-v4-pro"
is_default = true

[providers.models.capabilities]
context_window = 272000
max_output_tokens = 393216
reasoning_efforts = ["high", "custom:max"]

[[providers]]
id = "qwen"
display_name = "Qwen"
base_url = "https://qwen.test"
credential_env = "CATALYST_QWEN_API_KEY"
transport = "responses"
policy_id = "qwen-openai-responses"

[[providers.models]]
id = "qwen/qwen3.8-max"
display_name = "Qwen3.8 Max"
upstream_model_id = "qwen3.8-max"

[providers.models.capabilities]
context_window = 272000
max_output_tokens = 65536
supports_images = true
supports_parallel_tool_calls = false
reasoning_efforts = ["high"]

[[providers]]
id = "tavily"
display_name = "Tavily"
credential_env = "CATALYST_TAVILY_API_KEY"
transport = "adapter"
adapter_id = "tavily-search"
kind = "search_service"
models = []
"#,
        "",
    )
    .expect("TOML test catalog is valid")
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum FixtureProtocol {
    Responses,
}

#[derive(Debug)]
enum QueuedProviderStream {
    Text(String),
    Tool {
        call_id: String,
        namespace: String,
        name: String,
        arguments: serde_json::Value,
    },
    ReadInjectedSkill {
        resource: String,
    },
    ReadListedSkill {
        skill_name: String,
    },
    ReadListedPrivateSkill {
        skill_name: String,
    },
    ReadPrivateSkill {
        skill_name: String,
    },
    ReadForgedSkill {
        selected: String,
        forged: String,
    },
}

impl QueuedProviderStream {
    fn render(
        self,
        request: &serde_json::Value,
        protocol: FixtureProtocol,
    ) -> Result<String, TransportError> {
        match self {
            Self::Text(text) => Ok(render_text_stream(protocol, &text)),
            Self::Tool {
                call_id,
                namespace,
                name,
                arguments,
            } => Ok(render_tool_stream(
                protocol, &call_id, &namespace, &name, arguments,
            )),
            Self::ReadInjectedSkill { resource } => {
                let access = provider_resource_access(request)?;
                Ok(render_tool_stream(
                    protocol,
                    "call_injected_private_skill_read",
                    "skills",
                    "read",
                    serde_json::json!({
                        "authority": access["authority"].clone(),
                        "package": access["package"].clone(),
                        "resource": resource
                    }),
                ))
            }
            Self::ReadListedSkill { skill_name } => {
                let listed = provider_tool_result(request, "call_expert_skills_list")?;
                let catalog: serde_json::Value = serde_json::from_str(&listed).map_err(|_| {
                    TransportError::Build("skills.list fixture result is invalid".to_string())
                })?;
                let skill = catalog["skills"]
                    .as_array()
                    .and_then(|skills| {
                        skills
                            .iter()
                            .find(|skill| skill["name"].as_str() == Some(skill_name.as_str()))
                    })
                    .ok_or_else(|| {
                        TransportError::Build(format!("listed Skill `{skill_name}` is unavailable"))
                    })?;
                Ok(render_tool_stream(
                    protocol,
                    "call_expert_skill_read",
                    "skills",
                    "read",
                    serde_json::json!({
                        "authority": skill["authority"].clone(),
                        "package": skill["package"].clone(),
                        "resource": skill["main_resource"].clone()
                    }),
                ))
            }
            Self::ReadListedPrivateSkill { skill_name } => {
                let listed = provider_tool_result(request, "call_private_skills_list")?;
                let catalog: serde_json::Value = serde_json::from_str(&listed).map_err(|_| {
                    TransportError::Build("skills.list fixture result is invalid".to_string())
                })?;
                let skill = catalog["skills"]
                    .as_array()
                    .and_then(|skills| {
                        skills
                            .iter()
                            .find(|skill| skill["name"].as_str() == Some(skill_name.as_str()))
                    })
                    .ok_or_else(|| {
                        TransportError::Build(format!("listed Skill `{skill_name}` is unavailable"))
                    })?;
                Ok(render_tool_stream(
                    protocol,
                    private_skill_read_call_id(&skill_name),
                    "skills",
                    "read",
                    serde_json::json!({
                        "authority": skill["authority"].clone(),
                        "package": skill["package"].clone(),
                        "resource": skill["main_resource"].clone()
                    }),
                ))
            }
            Self::ReadPrivateSkill { skill_name } => Ok(render_tool_stream(
                protocol,
                private_skill_read_call_id(&skill_name),
                "skills",
                "read",
                serde_json::json!({
                    "authority": {"kind": "catalyst-private"},
                    "package": format!("private/{skill_name}"),
                    "resource": format!("skill://catalyst-private/{skill_name}/SKILL.md")
                }),
            )),
            Self::ReadForgedSkill { selected, forged } => {
                let prior = provider_tool_input(request, "call_expert_skill_read")?;
                let package = prior["package"]
                    .as_str()
                    .ok_or_else(|| {
                        TransportError::Build("allowed read package is missing".to_string())
                    })?
                    .replace(&selected, &forged);
                Ok(render_tool_stream(
                    protocol,
                    "call_expert_skill_forged_read",
                    "skills",
                    "read",
                    serde_json::json!({
                        "authority": prior["authority"].clone(),
                        "package": package,
                        "resource": prior["resource"].clone()
                    }),
                ))
            }
        }
    }
}

fn tool_fixture(
    call_id: &str,
    namespace: &str,
    name: &str,
    arguments: serde_json::Value,
) -> QueuedProviderStream {
    QueuedProviderStream::Tool {
        call_id: call_id.to_string(),
        namespace: namespace.to_string(),
        name: name.to_string(),
        arguments,
    }
}

#[derive(Debug)]
pub struct TestProductRuntime {
    pub runtime: ProductRuntime,
    queued_streams: Arc<Mutex<VecDeque<QueuedProviderStream>>>,
    adapters: Arc<Mutex<Vec<String>>>,
    search_calls: Arc<AtomicUsize>,
    provider_requests: Arc<Mutex<Vec<serde_json::Value>>>,
    private_skill_key_requests: Option<Arc<AtomicUsize>>,
    private_skill_key_releases: Option<Arc<Mutex<Vec<ReleaseIdentity>>>>,
}

impl std::ops::Deref for TestProductRuntime {
    type Target = ProductRuntime;

    fn deref(&self) -> &Self::Target {
        &self.runtime
    }
}

impl TestProductRuntime {
    pub fn enable_browser_extension(&mut self, config: crate::browser::BrowserToolConfig) {
        self.runtime.browser_extension = Some(Arc::new(
            crate::browser::extension::CatalystBrowserExtension::new(config)
                .expect("test browser extension"),
        ));
    }

    pub fn queue_text_turn(&self, text: &str) {
        self.queued_streams
            .lock()
            .expect("provider stream queue lock")
            .push_back(QueuedProviderStream::Text(text.to_string()));
    }

    pub fn queue_web_run_turn(&self, query: &str) {
        self.queue_web_run_turn_with_call_id(query, "call_web_1");
    }

    pub fn queue_web_run_turn_with_call_id(&self, query: &str, call_id: &str) {
        let mut streams = self
            .queued_streams
            .lock()
            .expect("provider stream queue lock");
        streams.push_back(tool_fixture(
            call_id,
            "catalyst_web",
            "run",
            serde_json::json!({"search_query": [{"q": query}]}),
        ));
        streams.push_back(QueuedProviderStream::Text("search complete".to_string()));
    }

    pub fn queue_private_skills_list_turn(&self) {
        let mut streams = self
            .queued_streams
            .lock()
            .expect("provider stream queue lock");
        streams.push_back(tool_fixture(
            "call_private_skills_list",
            "skills",
            "list",
            serde_json::json!({"authority": {"kind": "catalyst-private"}}),
        ));
        streams.push_back(QueuedProviderStream::Text(
            "private skills checked".to_string(),
        ));
    }

    pub fn queue_injected_private_skill_read_turn(&self, resource: &str) {
        let mut streams = self
            .queued_streams
            .lock()
            .expect("provider stream queue lock");
        streams.push_back(QueuedProviderStream::ReadInjectedSkill {
            resource: resource.to_string(),
        });
        streams.push_back(QueuedProviderStream::Text(
            "selected private Skill read complete".to_string(),
        ));
    }

    pub fn queue_private_skill_list_and_reads(&self, skill_names: &[&str]) {
        let mut streams = self
            .queued_streams
            .lock()
            .expect("provider stream queue lock");
        streams.push_back(tool_fixture(
            "call_private_skills_list",
            "skills",
            "list",
            serde_json::json!({"authority": {"kind": "catalyst-private"}}),
        ));
        streams.extend(skill_names.iter().map(|skill_name| {
            QueuedProviderStream::ReadListedPrivateSkill {
                skill_name: (*skill_name).to_string(),
            }
        }));
        streams.push_back(QueuedProviderStream::Text(
            "private Skill reads complete".to_string(),
        ));
    }

    pub fn queue_private_skill_reads(&self, skill_names: &[&str]) {
        let mut streams = self
            .queued_streams
            .lock()
            .expect("provider stream queue lock");
        streams.extend(skill_names.iter().map(|skill_name| {
            QueuedProviderStream::ReadPrivateSkill {
                skill_name: (*skill_name).to_string(),
            }
        }));
        streams.push_back(QueuedProviderStream::Text(
            "private Skill reads complete".to_string(),
        ));
    }

    pub fn queue_expert_skill_discovery_turn(&self, selected: &str, forged: &str) {
        let mut streams = self
            .queued_streams
            .lock()
            .expect("provider stream queue lock");
        streams.push_back(tool_fixture(
            "call_expert_skills_list",
            "skills",
            "list",
            serde_json::json!({"authority": {"kind": "catalyst-private"}}),
        ));
        streams.push_back(QueuedProviderStream::ReadListedSkill {
            skill_name: selected.to_string(),
        });
        streams.push_back(QueuedProviderStream::ReadForgedSkill {
            selected: selected.to_string(),
            forged: forged.to_string(),
        });
        streams.push_back(QueuedProviderStream::Text(
            "EXPERT_SKILL_DISCOVERY_OK".to_string(),
        ));
    }

    pub fn private_skill_key_requests(&self) -> usize {
        self.private_skill_key_requests
            .as_ref()
            .map_or(0, |requests| requests.load(Ordering::SeqCst))
    }

    pub fn private_skill_key_requests_for(&self, skill_id: &str) -> usize {
        self.private_skill_key_releases
            .as_ref()
            .map_or(0, |releases| {
                releases
                    .lock()
                    .expect("private Skill key release lock")
                    .iter()
                    .filter(|release| release.skill_id == skill_id)
                    .count()
            })
    }
}

pub fn recorded_adapters(runtime: &TestProductRuntime) -> Vec<String> {
    runtime
        .adapters
        .lock()
        .expect("adapter record lock")
        .clone()
}

pub fn fake_search_calls(runtime: &TestProductRuntime) -> usize {
    runtime.search_calls.load(Ordering::SeqCst)
}

pub fn recorded_provider_requests(runtime: &TestProductRuntime) -> Vec<serde_json::Value> {
    runtime
        .provider_requests
        .lock()
        .expect("provider request record lock")
        .clone()
}

pub fn test_product_runtime() -> TestProductRuntime {
    let registry = Arc::new(
        test_provider_catalog()
            .registry()
            .expect("fixed test registry is valid"),
    );
    let environment = registry
        .providers()
        .map(|provider| (provider.credential_env.clone(), "test-secret".to_string()))
        .collect();
    let store = Arc::new(KeychainCredentialStore::new(Arc::new(
        MockKeyringStore::default(),
    )));
    let record_store: Arc<dyn CredentialRecordStore> = store;
    let resolver = Arc::new(CredentialResolver::new(
        Arc::new(FakeEnvironment(environment)),
        record_store.clone(),
    ));
    let credentials = Arc::new(CredentialService::new(
        resolver.clone(),
        record_store,
        BTreeMap::new(),
        Arc::new(FixedClock),
    ));
    let control_service = Arc::new(CatalystControlService::new(
        registry.clone(),
        credentials.clone(),
    ));

    let queued_streams = Arc::new(Mutex::new(VecDeque::<QueuedProviderStream>::new()));
    let adapters = Arc::new(Mutex::new(Vec::new()));
    let provider_requests = Arc::new(Mutex::new(Vec::new()));
    let stream_queue = queued_streams.clone();
    let adapter_records = adapters.clone();
    let request_records = provider_requests.clone();
    let upstream = HttpTransportHandle::new(
        |_request| async {
            Err(TransportError::Build(
                "test provider only supports streaming".to_string(),
            ))
        },
        move |request| {
            let stream_queue = stream_queue.clone();
            let adapter_records = adapter_records.clone();
            let request_records = request_records.clone();
            async move {
                if let Some(body) = request.body.as_ref() {
                    let value = match body {
                        RequestBody::Json(value) => value.clone(),
                        RequestBody::EncodedJson(value) => serde_json::from_slice(value.as_bytes())
                            .expect("test provider request is valid JSON"),
                        RequestBody::Raw(value) => serde_json::from_slice(value.as_ref())
                            .expect("test provider raw request is valid JSON"),
                    };
                    request_records
                        .lock()
                        .expect("provider request record lock")
                        .push(value);
                }
                let (route, protocol) = if request.url.contains("deepseek.test") {
                    ("deepseek-responses", FixtureProtocol::Responses)
                } else if request.url.contains("qwen.test") {
                    ("qwen-responses", FixtureProtocol::Responses)
                } else {
                    return Err(TransportError::Build(
                        "unexpected test provider URL".to_string(),
                    ));
                };
                adapter_records
                    .lock()
                    .expect("adapter record lock")
                    .push(route.to_string());
                let stream = stream_queue
                    .lock()
                    .expect("provider stream queue lock")
                    .pop_front()
                    .ok_or_else(|| {
                        TransportError::Build("no queued provider stream".to_string())
                    })?;
                let body = stream.render(
                    request_records
                        .lock()
                        .expect("provider request record lock")
                        .last()
                        .expect("current provider request is recorded"),
                    protocol,
                )?;
                Ok(StreamResponse {
                    status: StatusCode::OK,
                    headers: HeaderMap::new(),
                    bytes: Box::pin(stream::once(async move { Ok(Bytes::from(body)) })),
                })
            }
        },
    );
    let runtime_adapters =
        Arc::new(AdapterRegistry::new(Vec::new()).expect("test adapters are unique"));
    let direct_responses = Arc::new(
        crate::direct_responses::DirectResponsesRegistry::new(vec![
            Arc::new(crate::deepseek::policy::DeepSeekPolicy::new(
                "https://deepseek.test",
            )),
            Arc::new(crate::qwen::policy::QwenPolicy::new("https://qwen.test")),
        ])
        .expect("test direct Responses policies are unique"),
    );
    let http_transport = CatalystTransport::new(
        registry.clone(),
        runtime_adapters,
        direct_responses,
        resolver.clone(),
        upstream,
    )
    .into_handle();

    let search_calls = Arc::new(AtomicUsize::new(0));
    let search_backend = Arc::new(FakeSearchBackend {
        id: SearchBackendId::new("tavily").expect("fixed search id"),
        calls: search_calls.clone(),
    });
    let search_registry = Arc::new(
        SearchProviderRegistry::new(
            vec![search_backend],
            SearchBackendId::new("tavily").expect("fixed search id"),
        )
        .expect("test search registry is valid"),
    );
    let tavily = registry
        .providers()
        .find(|provider| provider.id.as_str() == "tavily")
        .cloned()
        .expect("fixed registry includes Tavily");
    let search_credentials = Arc::new(CatalystSearchCredentialAccess::new(
        tavily,
        resolver,
        credentials,
    ));
    let search_extension = Arc::new(CatalystSearchExtension::new(
        search_registry.clone(),
        search_credentials,
    ));
    let catalog = crate::model_catalog::build_model_catalog(&registry)
        .expect("test catalog construction succeeds");
    let model_runtime_policies = crate::model_catalog::build_model_runtime_policies(&registry);
    let auth_client = Arc::new(
        CatalystAuthClient::new(
            url::Url::parse("http://127.0.0.1:9/").expect("test auth URL"),
            codex_login::default_client::build_reqwest_client(),
            ProductSessionStore::new(Arc::new(MockKeyringStore::default())),
        )
        .expect("test auth client"),
    );
    let document_runtime = Arc::new(DocumentRuntimeService::new(missing_document_runtime_root()));
    let private_skills = crate::private_skills::build_private_skill_runtime(
        crate::private_skills::PrivateSkillReleaseConfig::production(None),
        auth_client.clone(),
        std::env::temp_dir(),
    )
    .expect("test private Skill runtime");

    let managed_credentials = Arc::new(ManagedCredentialCache::default());
    let _market_data_extension = Arc::new(
        MarketDataExtension::new(managed_credentials.clone()).expect("test market-data runtime"),
    );
    let _image_generation_extension = Arc::new(
        CatalystImageGenerationExtension::new(managed_credentials.clone())
            .expect("test image-generation runtime"),
    );

    let session_manager = std::sync::Arc::new(
        crate::private_skill_session::PrivateSkillSessionManager::new(
            auth_client.clone(),
            private_skills.provider.clone(),
            private_skills.readiness.clone(),
        ),
    );
    let credential_coordinator = crate::credential_coordination::ManagedCredentialCoordinator::new(
        auth_client.clone(),
        managed_credentials.clone(),
        false,
    );
    TestProductRuntime {
        runtime: ProductRuntime {
            auth_client,
            base_instructions: crate::prompts::CATALYST_BASE_INSTRUCTIONS,
            registry,
            control_service,
            catalog,
            model_runtime_policies,
            compact_model: "deepseek/deepseek-v4-pro".to_string(),
            title_model: "deepseek/deepseek-v4-pro".to_string(),
            schedule_text_model: "deepseek/deepseek-v4-pro".to_string(),
            schedule_vision_model: "qwen/qwen3.8-max".to_string(),
            http_transport,
            search_registry,
            search_extension,
            browser_extension: None,
            document_runtime,
            private_skill_source: private_skills.source,
            private_skill_provider: private_skills.provider,
            private_skills_extension: private_skills.extension,
            private_skill_readiness: private_skills.readiness,
            session_manager,
            credential_coordinator: credential_coordinator.clone(),
            managed_credentials,
            managed_credentials_required: false,
        },
        queued_streams,
        adapters,
        search_calls,
        provider_requests,
        private_skill_key_requests: None,
        private_skill_key_releases: None,
    }
}

pub fn test_product_runtime_with_private_skill_fixture() -> TestProductRuntime {
    let mut runtime = test_product_runtime();
    static FIXTURE_ID: AtomicUsize = AtomicUsize::new(0);
    let fixture = std::env::temp_dir().join(format!(
        "catalyst-expert-skill-fixture-{}-{}",
        std::process::id(),
        FIXTURE_ID.fetch_add(1, Ordering::SeqCst)
    ));
    fs::create_dir_all(&fixture).expect("private Skill fixture root");
    write_private_skill_fixture(&fixture);
    let packed = pack_skills(PackRequest {
        source: fixture.clone(),
    })
    .expect("test Expert Skill bundle");
    fs::remove_dir_all(&fixture).expect("remove private Skill fixture root");
    let capabilities = packed
        .encrypted
        .catalog
        .iter()
        .map(|entry| entry.required_capability.clone())
        .collect();
    let key_requests = Arc::new(AtomicUsize::new(0));
    let key_releases = Arc::new(Mutex::new(Vec::new()));
    let keys = Arc::new(TestSkillKeyAccess {
        keys: packed.encrypted.keys,
        key_requests: key_requests.clone(),
        key_releases: key_releases.clone(),
    });
    let provider = Arc::new(PrivateSkillProvider::new(
        Arc::new(BundleReader::new(packed.encrypted.bundle).expect("test bundle reader")),
        keys,
    ));
    provider
        .initialize_entitlements(capabilities)
        .expect("initialize test private Skill entitlements");
    let source = SkillProviderSource::new(
        SkillSourceKind::Custom("catalyst-private".to_string()),
        "catalyst-private",
        provider.clone(),
    );
    let extension = Arc::new(
        PrivateSkillsExtension::new(provider.clone(), std::env::temp_dir())
            .expect("test private Skill extension"),
    );
    runtime.runtime.private_skill_provider = provider;
    runtime.runtime.private_skill_source = source;
    runtime.runtime.private_skills_extension = extension;
    runtime.private_skill_key_requests = Some(key_requests);
    runtime.private_skill_key_releases = Some(key_releases);
    runtime
}

pub fn test_product_runtime_with_private_skill_session_fixture() -> TestProductRuntime {
    let mut runtime = test_product_runtime();
    let packed = {
        let fixture = tempfile::tempdir().expect("private Skill session fixture root");
        write_session_private_skill(
            fixture.path(),
            "parent",
            &["child-a", "child-b"],
            "PARENT_BODY",
        );
        write_session_private_skill(fixture.path(), "child-a", &[], "CHILD_A_BODY");
        write_session_private_skill(fixture.path(), "child-b", &[], "CHILD_B_BODY");
        pack_skills(PackRequest {
            source: fixture.path().to_path_buf(),
        })
        .expect("test private Skill session bundle")
    };
    let capabilities = packed
        .encrypted
        .catalog
        .iter()
        .map(|entry| entry.required_capability.clone())
        .collect();
    let key_requests = Arc::new(AtomicUsize::new(0));
    let key_releases = Arc::new(Mutex::new(Vec::new()));
    let provider = Arc::new(PrivateSkillProvider::new(
        Arc::new(BundleReader::new(packed.encrypted.bundle).expect("test bundle reader")),
        Arc::new(TestSkillKeyAccess {
            keys: packed.encrypted.keys,
            key_requests: key_requests.clone(),
            key_releases: key_releases.clone(),
        }),
    ));
    provider
        .initialize_entitlements(capabilities)
        .expect("initialize test private Skill session entitlements");
    let source = SkillProviderSource::new(
        SkillSourceKind::Custom("catalyst-private".to_string()),
        "catalyst-private",
        provider.clone(),
    );
    let extension = Arc::new(
        PrivateSkillsExtension::new(provider.clone(), std::env::temp_dir())
            .expect("test private Skill session extension"),
    );
    runtime.runtime.private_skill_provider = provider;
    runtime.runtime.private_skill_source = source;
    runtime.runtime.private_skills_extension = extension;
    runtime.private_skill_key_requests = Some(key_requests);
    runtime.private_skill_key_releases = Some(key_releases);
    runtime
}

struct TestSkillKeyAccess {
    keys: Vec<PublishedSkillKey>,
    key_requests: Arc<AtomicUsize>,
    key_releases: Arc<Mutex<Vec<ReleaseIdentity>>>,
}

impl SkillKeyAccess for TestSkillKeyAccess {
    fn data_key(&self, release: ReleaseIdentity) -> SkillKeyFuture<'_, SkillDataKey> {
        self.key_requests.fetch_add(1, Ordering::SeqCst);
        self.key_releases
            .lock()
            .expect("private Skill key release lock")
            .push(release.clone());
        Box::pin(async move {
            self.keys
                .iter()
                .find(|key| key.identity == release)
                .ok_or(PrivateSkillError::ReleaseKey("fixture release not found"))?
                .data_key()
        })
    }
}

fn write_private_skill_fixture(root: &std::path::Path) {
    fs::write(
        root.join("catalog.toml"),
        r#"schema_version = 2

packages = [
  { id = "competitive-analysis", path = "competitive-analysis", kind = "skill", origin = "test", exposure = "user" },
  { id = "deep-report", path = "deep-report", kind = "skill", origin = "test", exposure = "user" },
  { id = "dcf-model", path = "dcf-model", kind = "skill", origin = "test", exposure = "user" },
  { id = "doc-coauthoring", path = "doc-coauthoring", kind = "internal-skill", origin = "test", exposure = "internal" },
]
"#,
    )
    .expect("fixture package catalog");
    for (id, description) in [
        ("competitive-analysis", "Competitor research"),
        ("deep-report", "Deep research report"),
        ("dcf-model", "Discounted cash flow model"),
        ("doc-coauthoring", "Internal co-authoring"),
    ] {
        write_private_skill(root, id, description);
    }
}

fn write_private_skill(root: &std::path::Path, id: &str, description: &str) {
    let skill = root.join(id);
    fs::create_dir_all(skill.join("references")).expect("fixture Skill directory");
    fs::write(
        skill.join("SKILL.md"),
        format!(
            "---\nname: {id}\ndescription: {description}\n---\n\n# {description}\n\nFixture instructions for {id}.\n"
        ),
    )
    .expect("fixture Skill body");
    fs::write(
        skill.join("catalyst-skill.toml"),
        format!(
            "schema_version = 2\nskill_id = \"{id}\"\nversion = \"1.0.0\"\nrequired_capability = \"skill.{id}\"\n"
        ),
    )
    .expect("fixture Skill manifest");
    fs::write(
        skill.join("references/workflow.md"),
        format!("Workflow reference for {id}.\n"),
    )
    .expect("fixture Skill reference");
}

fn write_session_private_skill(
    root: &std::path::Path,
    id: &str,
    dependencies: &[&str],
    body: &str,
) {
    let skill = root.join(id);
    fs::create_dir_all(&skill).expect("fixture Skill directory");
    fs::write(
        skill.join("SKILL.md"),
        format!("---\nname: {id}\ndescription: {id} fixture\n---\n\n{body}\n"),
    )
    .expect("fixture Skill body");
    let dependencies = dependencies
        .iter()
        .map(|dependency| format!("\"{dependency}\""))
        .collect::<Vec<_>>()
        .join(", ");
    fs::write(
        skill.join("catalyst-skill.toml"),
        format!(
            "schema_version = 2\nskill_id = \"{id}\"\nversion = \"1.0.0\"\nrequired_capability = \"skill.{id}\"\ndependencies = [{dependencies}]\n"
        ),
    )
    .expect("fixture Skill manifest");
}

#[derive(Debug)]
struct FakeSearchBackend {
    id: SearchBackendId,
    calls: Arc<AtomicUsize>,
}

impl SearchBackend for FakeSearchBackend {
    fn id(&self) -> &SearchBackendId {
        &self.id
    }

    fn capabilities(&self) -> SearchCapabilities {
        SearchCapabilities::default()
    }

    fn search<'a>(
        &'a self,
        _credential: &'a SensitiveString,
        request: SearchRequest,
    ) -> SearchFuture<'a, SearchResponse> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            Ok(SearchResponse {
                results: request
                    .queries
                    .into_iter()
                    .map(|query| SearchResult {
                        title: query.q.clone(),
                        url: "https://example.com/".to_string(),
                        snippet: Some(format!("Result for {}", query.q)),
                    })
                    .collect(),
            })
        })
    }

    fn read<'a>(
        &'a self,
        _credential: &'a SensitiveString,
        request: ReadRequest,
    ) -> SearchFuture<'a, PageContent> {
        Box::pin(async move {
            Ok(PageContent {
                url: request.url,
                title: Some("Example".to_string()),
                markdown: "Example page".to_string(),
            })
        })
    }
}

fn render_text_stream(protocol: FixtureProtocol, text: &str) -> String {
    match protocol {
        FixtureProtocol::Responses => responses_text_stream(text),
    }
}

fn render_tool_stream(
    protocol: FixtureProtocol,
    call_id: &str,
    namespace: &str,
    name: &str,
    arguments: serde_json::Value,
) -> String {
    match protocol {
        FixtureProtocol::Responses => responses_tool_stream(call_id, namespace, name, arguments),
    }
}

fn responses_text_stream(text: &str) -> String {
    encode_sse(&[
        (
            "response.created",
            serde_json::json!({"type":"response.created","response":{"id":"resp_text","status":"in_progress","output":[]}}),
        ),
        (
            "response.output_item.added",
            serde_json::json!({"type":"response.output_item.added","output_index":0,"item":{"id":"msg_text","type":"message","role":"assistant","content":[]}}),
        ),
        (
            "response.output_text.delta",
            serde_json::json!({"type":"response.output_text.delta","delta":text}),
        ),
        (
            "response.output_item.done",
            serde_json::json!({"type":"response.output_item.done","output_index":0,"item":{"id":"msg_text","type":"message","role":"assistant","content":[{"type":"output_text","text":text}]}}),
        ),
        (
            "response.completed",
            serde_json::json!({"type":"response.completed","response":{"id":"resp_text","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":text}]}],"usage":{"input_tokens":4,"input_tokens_details":{"cached_tokens":0},"output_tokens":2,"output_tokens_details":{"reasoning_tokens":0},"total_tokens":6}}}),
        ),
    ])
}

fn responses_tool_stream(
    call_id: &str,
    namespace: &str,
    name: &str,
    arguments: serde_json::Value,
) -> String {
    let item = serde_json::json!({
        "type": "function_call",
        "call_id": call_id,
        "namespace": namespace,
        "name": name,
        "arguments": arguments.to_string()
    });
    encode_sse(&[
        (
            "response.created",
            serde_json::json!({"type":"response.created","response":{"id":format!("resp_{call_id}"),"status":"in_progress","output":[]}}),
        ),
        (
            "response.output_item.added",
            serde_json::json!({"type":"response.output_item.added","output_index":0,"item":item.clone()}),
        ),
        (
            "response.output_item.done",
            serde_json::json!({"type":"response.output_item.done","output_index":0,"item":item.clone()}),
        ),
        (
            "response.completed",
            serde_json::json!({"type":"response.completed","response":{"id":format!("resp_{call_id}"),"status":"completed","output":[item],"usage":{"input_tokens":4,"input_tokens_details":{"cached_tokens":0},"output_tokens":4,"output_tokens_details":{"reasoning_tokens":0},"total_tokens":8}}}),
        ),
    ])
}

fn provider_tool_result(
    request: &serde_json::Value,
    call_id: &str,
) -> Result<String, TransportError> {
    if let Some(result) = request["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|message| message["content"].as_array().into_iter().flatten())
        .find(|block| block["tool_use_id"].as_str() == Some(call_id))
        .and_then(|block| block["content"].as_str())
    {
        return Ok(result.to_string());
    }
    request["input"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|item| {
            item["type"].as_str() == Some("function_call_output")
                && item["call_id"].as_str() == Some(call_id)
        })
        .and_then(|item| item["output"].as_str())
        .map(str::to_string)
        .ok_or_else(|| TransportError::Build(format!("tool result `{call_id}` is missing")))
}

fn provider_tool_input(
    request: &serde_json::Value,
    call_id: &str,
) -> Result<serde_json::Value, TransportError> {
    if let Some(input) = request["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|message| message["content"].as_array().into_iter().flatten())
        .find(|block| block["id"].as_str() == Some(call_id))
        .and_then(|block| block.get("input"))
    {
        return Ok(input.clone());
    }
    let arguments = request["input"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|item| {
            item["type"].as_str() == Some("function_call")
                && item["call_id"].as_str() == Some(call_id)
        })
        .and_then(|item| item["arguments"].as_str())
        .ok_or_else(|| TransportError::Build(format!("tool input `{call_id}` is missing")))?;
    serde_json::from_str(arguments)
        .map_err(|_| TransportError::Build(format!("tool input `{call_id}` is invalid")))
}

fn provider_resource_access(
    request: &serde_json::Value,
) -> Result<serde_json::Value, TransportError> {
    const OPEN: &str = "<resource_access>";
    const CLOSE: &str = "</resource_access>";

    fn visit(value: &serde_json::Value, matches: &mut Vec<serde_json::Value>) {
        match value {
            serde_json::Value::String(text) => {
                if let Some(encoded) = text
                    .split_once(OPEN)
                    .and_then(|(_, suffix)| suffix.split_once(CLOSE))
                    .map(|(encoded, _)| encoded)
                    && let Ok(access) = serde_json::from_str(encoded)
                {
                    matches.push(access);
                }
            }
            serde_json::Value::Array(values) => {
                for value in values {
                    visit(value, matches);
                }
            }
            serde_json::Value::Object(values) => {
                for value in values.values() {
                    visit(value, matches);
                }
            }
            serde_json::Value::Null | serde_json::Value::Bool(_) | serde_json::Value::Number(_) => {
            }
        }
    }

    let mut matches = Vec::new();
    visit(request, &mut matches);
    if matches.len() != 1 {
        return Err(TransportError::Build(
            "selected Skill resource_access must occur exactly once".to_string(),
        ));
    }
    Ok(matches.remove(0))
}

fn private_skill_read_call_id(skill_name: &str) -> &str {
    match skill_name {
        "parent" => "call_private_skill_read_parent",
        "child-a" => "call_private_skill_read_child_a",
        "child-b" => "call_private_skill_read_child_b",
        _ => "call_private_skill_read_unknown",
    }
}

fn encode_sse(events: &[(&str, serde_json::Value)]) -> String {
    events
        .iter()
        .map(|(event, value)| format!("event: {event}\ndata: {value}\n\n"))
        .collect()
}

use crate::backend::SearchProviderRegistry;
use crate::state::SearchSessionState;
use crate::state::SearchStateConfig;
use crate::tool::SearchCredentialAccess;
use crate::tool::WebRunTool;
use crate::types::SearchError;
use catalyst_credentials::credential_resolver::CredentialResolver;
use catalyst_credentials::credential_validation::CredentialService;
use catalyst_provider_core::provider_registry::ProviderSpec;
use codex_core::config::Config;
use codex_extension_api::ExtensionFuture;
use codex_extension_api::ExtensionRegistryBuilder;
use codex_extension_api::RuntimeExtension;
use codex_extension_api::ThreadLifecycleContributor;
use codex_extension_api::ThreadResumeInput;
use codex_extension_api::ThreadStartInput;
use codex_extension_api::ToolCall;
use codex_extension_api::ToolContributor;
use codex_extension_api::ToolExecutor;
use codex_utils_sensitive_string::SensitiveString;
use std::sync::Arc;

#[derive(Clone, Debug)]
pub struct CatalystSearchExtension {
    registry: Arc<SearchProviderRegistry>,
    credentials: Arc<dyn SearchCredentialAccess>,
    state_config: SearchStateConfig,
}

impl CatalystSearchExtension {
    pub fn new(
        registry: Arc<SearchProviderRegistry>,
        credentials: Arc<dyn SearchCredentialAccess>,
    ) -> Self {
        Self {
            registry,
            credentials,
            state_config: SearchStateConfig::default(),
        }
    }

    pub fn with_state_config(mut self, state_config: SearchStateConfig) -> Self {
        self.state_config = state_config;
        self
    }

    pub fn backend_id(&self) -> String {
        self.registry.active().id().as_str().to_string()
    }

    fn ensure_thread_state(&self, thread_store: &codex_extension_api::ExtensionData) {
        thread_store.get_or_init(|| SearchSessionState::new(self.state_config));
    }
}

impl ThreadLifecycleContributor<Config> for CatalystSearchExtension {
    fn on_thread_start<'a>(
        &'a self,
        input: ThreadStartInput<'a, Config>,
    ) -> ExtensionFuture<'a, ()> {
        Box::pin(async move {
            self.ensure_thread_state(input.thread_store);
        })
    }

    fn on_thread_resume<'a>(&'a self, input: ThreadResumeInput<'a>) -> ExtensionFuture<'a, ()> {
        Box::pin(async move {
            self.ensure_thread_state(input.thread_store);
        })
    }
}

impl ToolContributor for CatalystSearchExtension {
    fn tools(
        &self,
        _session_store: &codex_extension_api::ExtensionData,
        thread_store: &codex_extension_api::ExtensionData,
    ) -> Vec<Arc<dyn for<'call> ToolExecutor<ToolCall<'call>>>> {
        let state = thread_store.get_or_init(|| SearchSessionState::new(self.state_config));
        vec![Arc::new(WebRunTool::new(
            self.registry.active(),
            self.credentials.clone(),
            state,
        ))]
    }
}

impl RuntimeExtension<Config> for CatalystSearchExtension {
    fn install(&self, builder: &mut ExtensionRegistryBuilder<Config>) {
        let extension = Arc::new(self.clone());
        builder.thread_lifecycle_contributor(extension.clone());
        builder.tool_contributor(extension);
    }
}

#[derive(Debug)]
pub struct CatalystSearchCredentialAccess {
    provider: ProviderSpec,
    resolver: Arc<CredentialResolver>,
    service: Arc<CredentialService>,
}

impl CatalystSearchCredentialAccess {
    pub fn new(
        provider: ProviderSpec,
        resolver: Arc<CredentialResolver>,
        service: Arc<CredentialService>,
    ) -> Self {
        Self {
            provider,
            resolver,
            service,
        }
    }
}

impl SearchCredentialAccess for CatalystSearchCredentialAccess {
    fn resolve(&self) -> Result<Option<SensitiveString>, SearchError> {
        self.resolver
            .resolve(&self.provider)
            .map(|credential| credential.map(|credential| credential.secret))
            .map_err(|_| SearchError::credential_store_unavailable())
    }

    fn mark_verified(&self) -> Result<(), SearchError> {
        self.service
            .mark_credential_verified(&self.provider)
            .map_err(|_| SearchError::credential_store_unavailable())
    }

    fn mark_rejected(&self) -> Result<(), SearchError> {
        self.service
            .mark_credential_rejected(&self.provider)
            .map_err(|_| SearchError::credential_store_unavailable())
    }
}

#[cfg(test)]
mod tests {
    use crate::backend::SearchBackend;
    use crate::backend::SearchBackendId;
    use crate::backend::SearchProviderRegistry;
    use crate::state::SearchSessionState;
    use crate::tool::SearchCredentialAccess;
    use crate::types::PageContent;
    use crate::types::ReadRequest;
    use crate::types::SearchCapabilities;
    use crate::types::SearchError;
    use crate::types::SearchFuture;
    use crate::types::SearchRequest;
    use crate::types::SearchResponse;
    use codex_core::config::Config;
    use codex_extension_api::ExtensionData;
    use codex_extension_api::ExtensionRegistryBuilder;
    use codex_extension_api::RuntimeExtension;
    use codex_extension_api::ThreadResumeInput;
    use codex_extension_api::ToolName;
    use codex_utils_sensitive_string::SensitiveString;
    use std::sync::Arc;

    use super::CatalystSearchExtension;

    #[derive(Debug)]
    struct FakeBackend(SearchBackendId);

    impl SearchBackend for FakeBackend {
        fn id(&self) -> &SearchBackendId {
            &self.0
        }

        fn capabilities(&self) -> SearchCapabilities {
            SearchCapabilities::default()
        }

        fn search<'a>(
            &'a self,
            _credential: &'a SensitiveString,
            _request: SearchRequest,
        ) -> SearchFuture<'a, SearchResponse> {
            Box::pin(async {
                Ok(SearchResponse {
                    results: Vec::new(),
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
                    title: None,
                    markdown: String::new(),
                })
            })
        }
    }

    #[derive(Debug)]
    struct NoCredentials;

    impl SearchCredentialAccess for NoCredentials {
        fn resolve(&self) -> Result<Option<SensitiveString>, SearchError> {
            Ok(None)
        }

        fn mark_verified(&self) -> Result<(), SearchError> {
            Ok(())
        }

        fn mark_rejected(&self) -> Result<(), SearchError> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn runtime_extension_seeds_thread_state_and_contributes_web_run() {
        let backend = Arc::new(FakeBackend(SearchBackendId::new("tavily").unwrap()));
        let search_registry = Arc::new(
            SearchProviderRegistry::new(vec![backend], SearchBackendId::new("tavily").unwrap())
                .unwrap(),
        );
        let extension = CatalystSearchExtension::new(search_registry, Arc::new(NoCredentials));
        let mut builder = ExtensionRegistryBuilder::<Config>::new();
        extension.install(&mut builder);
        let registry = builder.build();
        let session_store = ExtensionData::new("session");
        let thread_store = ExtensionData::new("thread");

        assert_eq!(registry.thread_lifecycle_contributors().len(), 1);
        assert_eq!(registry.tool_contributors().len(), 1);
        registry.thread_lifecycle_contributors()[0]
            .on_thread_resume(ThreadResumeInput {
                session_store: &session_store,
                thread_store: &thread_store,
            })
            .await;
        assert!(thread_store.get::<SearchSessionState>().is_some());

        let tools = registry.tool_contributors()[0].tools(&session_store, &thread_store);
        assert_eq!(tools.len(), 1);
        assert_eq!(
            tools[0].tool_name(),
            ToolName::namespaced("catalyst_web", "run")
        );
    }
}

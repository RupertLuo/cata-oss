use crate::backend::SearchBackend;
use crate::schema::parse_web_run_arguments;
use crate::schema::web_run_schema;
use crate::state::ReferencedSearchResult;
use crate::state::SearchSessionState;
use crate::types::PageContent;
use crate::types::ReadRequest;
use crate::types::SearchError;
use crate::types::SearchRequest;
use crate::types::WebRunArguments;
use codex_core::web_search_action_detail;
use codex_extension_api::ExtensionTurnItem;
use codex_extension_api::JsonToolOutput;
use codex_extension_api::ResponsesApiTool;
use codex_extension_api::ToolCall;
use codex_extension_api::ToolExecutor;
use codex_extension_api::ToolExecutorFuture;
use codex_extension_api::ToolName;
use codex_extension_api::ToolOutput;
use codex_extension_api::ToolSpec;
use codex_extension_api::parse_tool_input_schema_without_compaction;
use codex_extension_items::ExtensionItem;
use codex_extension_items::web_search::WebSearchAction as ExtensionWebSearchAction;
use codex_extension_items::web_search::WebSearchItem;
use codex_protocol::models::ResponseItem;
use codex_protocol::models::WebSearchAction;
use codex_protocol::protocol::EventMsg;
use codex_protocol::protocol::WebSearchBeginEvent;
use codex_protocol::protocol::WebSearchEndEvent;
use codex_tools::ResponsesApiNamespace;
use codex_tools::ResponsesApiNamespaceTool;
use codex_tools::ToolExposure;
use codex_tools::default_namespace_description;
use codex_utils_sensitive_string::SensitiveString;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use std::fmt;
use std::sync::Arc;
use tokio::sync::Semaphore;

/// Catalyst tool namespaces have to dodge **two** separate reserved sets, and colliding with either
/// one breaks a different provider family:
///
/// - Upstream reserves `web`, `browser` and `image_gen`. Registering one makes GPT-5.6 reject the
///   whole request with `400 Invalid Value: 'tools'` before reasoning starts; core treats that as a
///   retryable stream failure, so the turn burns every reconnect in a few seconds and ends empty.
/// - `ToolSpec::name` (codex `tools/src/tool_spec.rs`) reserves `web_search`, `image_generation`
///   and `tool_search` for its own built-ins. Naming a namespace after one of those makes core emit
///   the *built-in* spec — a bare `{"type":"web_search"}` — which the Anthropic adapter cannot
///   represent, so every adapter-backed provider dies with `CATALYST_ADAPTER_CONTENT_UNSUPPORTED`.
///
/// The `catalyst_` prefix is what keeps both sets out of reach; do not drop it for a "nicer" name.
const WEB_NAMESPACE: &str = "catalyst_web";
const RUN_TOOL_NAME: &str = "run";
const OUTPUT_VERSION: u32 = 1;
const MAX_FIND_MATCHES: usize = 20;
const WEB_RUN_DESCRIPTION: &str = include_str!("web_run_description.md");

pub trait SearchCredentialAccess: fmt::Debug + Send + Sync {
    fn resolve(&self) -> Result<Option<SensitiveString>, SearchError>;
    fn mark_verified(&self) -> Result<(), SearchError>;
    fn mark_rejected(&self) -> Result<(), SearchError>;
}

#[derive(Debug)]
pub struct WebRunTool {
    backend: Arc<dyn SearchBackend>,
    credentials: Arc<dyn SearchCredentialAccess>,
    state: Arc<SearchSessionState>,
    permits: Arc<Semaphore>,
}

impl WebRunTool {
    pub fn new(
        backend: Arc<dyn SearchBackend>,
        credentials: Arc<dyn SearchCredentialAccess>,
        state: Arc<SearchSessionState>,
    ) -> Self {
        let max_parallel_requests = backend.capabilities().max_parallel_requests.max(1);
        Self {
            backend,
            credentials,
            state,
            permits: Arc::new(Semaphore::new(max_parallel_requests)),
        }
    }

    async fn handle_call(&self, call: ToolCall<'_>) -> JsonToolOutput {
        self.rehydrate_from_history(call.conversation_history.items());
        call.turn_item_emitter
            .emit_started(web_search_item(&call.call_id, WebSearchAction::Other, true))
            .await;

        let parsed = call
            .function_arguments()
            .map_err(|_| SearchError::invalid_request("catalyst_web.run requires JSON arguments."))
            .and_then(|arguments| parse_web_run_arguments(arguments, &self.backend.capabilities()));
        let result = match &parsed {
            Ok(arguments) => self.execute(&call.turn_id, arguments).await,
            Err(error) => Err(error.clone()),
        };
        let completed_action = parsed
            .as_ref()
            .map(|arguments| completion_action(arguments, &self.state))
            .unwrap_or(WebSearchAction::Other);
        call.turn_item_emitter
            .emit_completed(web_search_item(&call.call_id, completed_action, false))
            .await;

        match result {
            Ok(output) => JsonToolOutput::with_success(
                serde_json::to_value(output).unwrap_or_else(|_| {
                    error_value(&SearchError::invalid_response(
                        "Search output serialization failed.",
                    ))
                }),
                Some(true),
            )
            .with_external_context(),
            Err(error) => JsonToolOutput::with_success(error_value(&error), Some(false))
                .with_external_context(),
        }
    }

    async fn execute(
        &self,
        turn_id: &str,
        arguments: &WebRunArguments,
    ) -> Result<WebRunOutput, SearchError> {
        let requires_network = arguments
            .search_query
            .as_ref()
            .is_some_and(|operations| !operations.is_empty())
            || arguments
                .open
                .as_ref()
                .is_some_and(|operations| !operations.is_empty());
        let credential = if requires_network {
            Some(
                self.credentials
                    .resolve()?
                    .ok_or_else(SearchError::credential_missing)?,
            )
        } else {
            None
        };
        let _permit = if requires_network {
            Some(
                self.permits
                    .clone()
                    .acquire_owned()
                    .await
                    .map_err(|_| SearchError::backend_unavailable())?,
            )
        } else {
            None
        };
        let mut credential_was_verified = false;
        let mut output = WebRunOutput::new(self.backend.id().as_str());

        if let Some(queries) = arguments.search_query.clone()
            && !queries.is_empty()
        {
            let response = self
                .backend
                .search(
                    credential
                        .as_ref()
                        .expect("network operations resolve a credential"),
                    SearchRequest {
                        queries,
                        response_length: arguments.response_length.unwrap_or_default(),
                    },
                )
                .await
                .map_err(|error| self.observe_backend_error(error))?;
            self.mark_first_success(&mut credential_was_verified);
            output.search_query = self
                .state
                .store_search_results_for_turn(turn_id, response.results)
                .into_iter()
                .map(|referenced| SearchOutputResult {
                    ref_id: referenced.reference_id,
                    title: referenced.result.title,
                    url: referenced.result.url,
                    snippet: referenced.result.snippet,
                })
                .collect();
        }

        for operation in arguments.open.iter().flatten() {
            let target = self.state.resolve_open_target(&operation.ref_id)?;
            let mut page = self
                .backend
                .read(
                    credential
                        .as_ref()
                        .expect("network operations resolve a credential"),
                    ReadRequest { url: target.url },
                )
                .await
                .map_err(|error| self.observe_backend_error(error))?;
            self.mark_first_success(&mut credential_was_verified);
            if page
                .title
                .as_ref()
                .is_none_or(|title| title.trim().is_empty())
            {
                page.title = target.cached_title;
            }
            self.state.store_opened_page(&operation.ref_id, page)?;
            let bounded_page = self
                .state
                .opened_page(&operation.ref_id)
                .expect("opened page was stored in the thread cache");
            output
                .open
                .push(OpenOutput::new(&operation.ref_id, bounded_page));
        }

        for operation in arguments.find.iter().flatten() {
            let page = self
                .state
                .opened_page(&operation.ref_id)
                .ok_or_else(|| SearchError::page_not_opened(&operation.ref_id))?;
            output.find.push(FindOutput {
                ref_id: operation.ref_id.clone(),
                url: page.url,
                pattern: operation.pattern.clone(),
                matches: find_matches(&page.markdown, &operation.pattern),
            });
        }

        Ok(output)
    }

    fn mark_first_success(&self, credential_was_verified: &mut bool) {
        if !*credential_was_verified {
            if let Err(error) = self.credentials.mark_verified() {
                tracing::debug!(error = ?error, "search credential mark_verified failed");
            }
            *credential_was_verified = true;
        }
    }

    fn observe_backend_error(&self, error: SearchError) -> SearchError {
        if error.code() == "SEARCH_CREDENTIAL_REJECTED"
            && let Err(e) = self.credentials.mark_rejected()
        {
            tracing::debug!(error = ?e, "search credential mark_rejected failed");
        }
        error
    }

    fn rehydrate_from_history(&self, history: &[ResponseItem]) {
        for item in history {
            let ResponseItem::FunctionCallOutput { output, .. } = item else {
                continue;
            };
            if output.success == Some(false) {
                continue;
            }
            let Some(text) = output.body.to_text() else {
                continue;
            };
            let Ok(previous) = serde_json::from_str::<WebRunOutput>(&text) else {
                continue;
            };
            if previous.version != OUTPUT_VERSION
                || !previous.ok
                || previous.backend != self.backend.id().as_str()
            {
                continue;
            }
            let references = previous
                .search_query
                .into_iter()
                .map(|result| ReferencedSearchResult {
                    reference_id: result.ref_id,
                    result: crate::types::SearchResult {
                        title: result.title,
                        url: result.url,
                        snippet: result.snippet,
                    },
                })
                .collect();
            let _ = self.state.restore_search_results(references);
            for page in previous.open {
                let _ = self.state.store_opened_page(
                    &page.ref_id,
                    PageContent {
                        url: page.url,
                        title: page.title,
                        markdown: page.markdown,
                    },
                );
            }
        }
    }
}

impl<'call> ToolExecutor<ToolCall<'call>> for WebRunTool {
    fn is_standalone_web_search(&self) -> bool {
        true
    }

    fn tool_name(&self) -> ToolName {
        ToolName::namespaced(WEB_NAMESPACE, RUN_TOOL_NAME)
    }

    fn spec(&self) -> ToolSpec {
        let schema = web_run_schema(&self.backend.capabilities())
            .expect("registered search backend must provide a valid schema");
        let parameters = parse_tool_input_schema_without_compaction(&schema)
            .expect("validated catalyst_web.run schema must parse");
        ToolSpec::Namespace(ResponsesApiNamespace {
            name: WEB_NAMESPACE.to_string(),
            description: default_namespace_description(WEB_NAMESPACE),
            tools: vec![ResponsesApiNamespaceTool::Function(ResponsesApiTool {
                name: RUN_TOOL_NAME.to_string(),
                description: WEB_RUN_DESCRIPTION.to_string(),
                strict: false,
                parameters,
                output_schema: None,
                defer_loading: None,
            })],
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Direct
    }

    fn supports_parallel_tool_calls(&self) -> bool {
        true
    }

    fn handle<'a>(&'a self, invocation: ToolCall<'call>) -> ToolExecutorFuture<'a>
    where
        'call: 'a,
    {
        Box::pin(
            async move { Ok(Box::new(self.handle_call(invocation).await) as Box<dyn ToolOutput>) },
        )
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct WebRunOutput {
    version: u32,
    ok: bool,
    backend: String,
    search_query: Vec<SearchOutputResult>,
    open: Vec<OpenOutput>,
    find: Vec<FindOutput>,
}

impl WebRunOutput {
    fn new(backend: &str) -> Self {
        Self {
            version: OUTPUT_VERSION,
            ok: true,
            backend: backend.to_string(),
            search_query: Vec::new(),
            open: Vec::new(),
            find: Vec::new(),
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct SearchOutputResult {
    ref_id: String,
    title: String,
    url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    snippet: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct OpenOutput {
    ref_id: String,
    url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    markdown: String,
}

impl OpenOutput {
    fn new(reference_id: &str, page: PageContent) -> Self {
        Self {
            ref_id: reference_id.to_string(),
            url: page.url,
            title: page.title,
            markdown: page.markdown,
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct FindOutput {
    ref_id: String,
    url: String,
    pattern: String,
    matches: Vec<FindMatch>,
}

#[derive(Debug, Serialize, Deserialize)]
struct FindMatch {
    line_number: usize,
    text: String,
}

fn find_matches(markdown: &str, pattern: &str) -> Vec<FindMatch> {
    let pattern = pattern.to_lowercase();
    markdown
        .lines()
        .enumerate()
        .filter(|(_, line)| line.to_lowercase().contains(&pattern))
        .take(MAX_FIND_MATCHES)
        .map(|(index, line)| FindMatch {
            line_number: index + 1,
            text: line.to_string(),
        })
        .collect()
}

fn completion_action(arguments: &WebRunArguments, state: &SearchSessionState) -> WebSearchAction {
    if let Some(queries) = arguments.search_query.as_deref()
        && !queries.is_empty()
    {
        return match queries {
            [query] => WebSearchAction::Search {
                query: Some(query.q.clone()),
                queries: None,
            },
            queries => WebSearchAction::Search {
                query: None,
                queries: Some(queries.iter().map(|query| query.q.clone()).collect()),
            },
        };
    }
    if let Some(operation) = arguments.open.as_deref().and_then(|items| items.first()) {
        return WebSearchAction::OpenPage {
            url: state.resolve_url(&operation.ref_id).ok(),
        };
    }
    if let Some(operation) = arguments.find.as_deref().and_then(|items| items.first()) {
        return WebSearchAction::FindInPage {
            url: state.resolve_url(&operation.ref_id).ok(),
            pattern: Some(operation.pattern.clone()),
        };
    }
    WebSearchAction::Other
}

fn web_search_item(call_id: &str, action: WebSearchAction, started: bool) -> ExtensionTurnItem {
    let query = web_search_action_detail(&action);
    let extension_action = match &action {
        WebSearchAction::Search { query, queries } => ExtensionWebSearchAction::Search {
            query: query.clone(),
            queries: queries.clone(),
        },
        WebSearchAction::OpenPage { url } => {
            ExtensionWebSearchAction::OpenPage { url: url.clone() }
        }
        WebSearchAction::FindInPage { url, pattern } => ExtensionWebSearchAction::FindInPage {
            url: url.clone(),
            pattern: pattern.clone(),
        },
        WebSearchAction::Other => ExtensionWebSearchAction::Other,
    };
    let item = WebSearchItem {
        id: call_id.to_string(),
        query: query.clone(),
        action: (!started).then_some(extension_action),
        results: None,
    };
    let legacy_event = if started {
        EventMsg::WebSearchBegin(WebSearchBeginEvent {
            call_id: call_id.to_string(),
        })
    } else {
        EventMsg::WebSearchEnd(WebSearchEndEvent {
            call_id: call_id.to_string(),
            query,
            action,
            results: None,
        })
    };
    ExtensionTurnItem {
        item: ExtensionItem::WebSearch(item),
        legacy_events: vec![legacy_event],
    }
}

fn error_value(error: &SearchError) -> Value {
    json!({
        "version": OUTPUT_VERSION,
        "ok": false,
        "code": error.code(),
        "message": error.message(),
        "action": error.action(),
    })
}

#[cfg(test)]
mod tests {
    use super::WEB_NAMESPACE;
    use crate::backend::SearchBackend;
    use crate::backend::SearchBackendId;
    use crate::state::SearchSessionState;
    use crate::state::SearchStateConfig;
    use crate::types::PageContent;
    use crate::types::ReadRequest;
    use crate::types::SearchCapabilities;
    use crate::types::SearchError;
    use crate::types::SearchFuture;
    use crate::types::SearchRequest;
    use crate::types::SearchResponse;
    use crate::types::SearchResult;
    use codex_extension_api::ConversationHistory;
    use codex_extension_api::ExtensionTurnItem;
    use codex_extension_api::ToolCall;
    use codex_extension_api::ToolExecutor;
    use codex_extension_api::ToolName;
    use codex_extension_api::ToolOutput;
    use codex_extension_api::ToolPayload;
    use codex_extension_api::ToolSpec;
    use codex_extension_api::TurnItemEmissionFuture;
    use codex_extension_api::TurnItemEmitter;
    use codex_extension_items::ExtensionItem;
    use codex_extension_items::web_search::WebSearchAction as ExtensionWebSearchAction;
    use codex_protocol::protocol::TruncationPolicy;
    use codex_tools::ToolExposure;
    use codex_utils_sensitive_string::SensitiveString;
    use serde_json::Value;
    use serde_json::json;
    use std::sync::Arc;
    use std::sync::Mutex;
    use std::sync::atomic::AtomicUsize;
    use std::sync::atomic::Ordering;

    use super::SearchCredentialAccess;
    use super::WebRunTool;

    #[derive(Debug)]
    struct FakeBackend {
        id: SearchBackendId,
        search_error: Option<SearchError>,
        read_error: Option<SearchError>,
        read_title: Option<String>,
        calls: Arc<Mutex<Vec<String>>>,
        active_calls: Arc<AtomicUsize>,
        max_active_calls: Arc<AtomicUsize>,
    }

    impl FakeBackend {
        fn successful() -> Self {
            Self {
                id: SearchBackendId::new("tavily").unwrap(),
                search_error: None,
                read_error: None,
                read_title: Some("Opened page".to_string()),
                calls: Arc::new(Mutex::new(Vec::new())),
                active_calls: Arc::new(AtomicUsize::new(0)),
                max_active_calls: Arc::new(AtomicUsize::new(0)),
            }
        }

        fn failing(error: SearchError) -> Self {
            Self {
                search_error: Some(error),
                ..Self::successful()
            }
        }

        fn failing_read(error: SearchError) -> Self {
            Self {
                read_error: Some(error),
                ..Self::successful()
            }
        }

        fn successful_without_title() -> Self {
            Self {
                read_title: None,
                ..Self::successful()
            }
        }
    }

    impl SearchBackend for FakeBackend {
        fn id(&self) -> &SearchBackendId {
            &self.id
        }

        fn capabilities(&self) -> SearchCapabilities {
            SearchCapabilities {
                scopes: vec!["webpage".to_string()],
                max_parallel_requests: 1,
                ..SearchCapabilities::default()
            }
        }

        fn search<'a>(
            &'a self,
            _credential: &'a SensitiveString,
            request: SearchRequest,
        ) -> SearchFuture<'a, SearchResponse> {
            Box::pin(async move {
                self.calls.lock().unwrap().push("search".to_string());
                let active = self.active_calls.fetch_add(1, Ordering::SeqCst) + 1;
                self.max_active_calls.fetch_max(active, Ordering::SeqCst);
                tokio::task::yield_now().await;
                self.active_calls.fetch_sub(1, Ordering::SeqCst);
                if let Some(error) = &self.search_error {
                    return Err(error.clone());
                }
                Ok(SearchResponse {
                    results: request
                        .queries
                        .into_iter()
                        .enumerate()
                        .map(|(index, query)| SearchResult {
                            title: format!("Result for {}", query.q),
                            url: format!("https://example.com/{index}"),
                            snippet: Some(format!("Snippet for {}", query.q)),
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
            let read_error = self.read_error.clone();
            let title = self.read_title.clone();
            Box::pin(async move {
                self.calls.lock().unwrap().push("read".to_string());
                if let Some(error) = read_error {
                    return Err(error);
                }
                Ok(PageContent {
                    url: request.url,
                    title,
                    markdown: "alpha\nneedle line\nomega".to_string(),
                })
            })
        }
    }

    #[derive(Debug)]
    struct FakeCredentials {
        present: bool,
        verified: Mutex<usize>,
        rejected: Mutex<usize>,
    }

    impl FakeCredentials {
        fn present() -> Self {
            Self {
                present: true,
                verified: Mutex::new(0),
                rejected: Mutex::new(0),
            }
        }

        fn missing() -> Self {
            Self {
                present: false,
                ..Self::present()
            }
        }
    }

    impl SearchCredentialAccess for FakeCredentials {
        fn resolve(&self) -> Result<Option<SensitiveString>, SearchError> {
            Ok(self
                .present
                .then(|| SensitiveString::new("test-secret".to_string())))
        }

        fn mark_verified(&self) -> Result<(), SearchError> {
            *self.verified.lock().unwrap() += 1;
            Ok(())
        }

        fn mark_rejected(&self) -> Result<(), SearchError> {
            *self.rejected.lock().unwrap() += 1;
            Ok(())
        }
    }

    #[derive(Debug, Default)]
    struct CapturingEmitter {
        events: Mutex<Vec<(&'static str, ExtensionTurnItem)>>,
    }

    impl TurnItemEmitter for CapturingEmitter {
        fn emit_started<'a>(&'a self, item: ExtensionTurnItem) -> TurnItemEmissionFuture<'a> {
            self.events.lock().unwrap().push(("started", item));
            Box::pin(std::future::ready(()))
        }

        fn emit_completed<'a>(&'a self, item: ExtensionTurnItem) -> TurnItemEmissionFuture<'a> {
            self.events.lock().unwrap().push(("completed", item));
            Box::pin(std::future::ready(()))
        }
    }

    fn tool(
        backend: Arc<dyn SearchBackend>,
        credentials: Arc<dyn SearchCredentialAccess>,
    ) -> WebRunTool {
        WebRunTool::new(
            backend,
            credentials,
            Arc::new(SearchSessionState::new(SearchStateConfig::default())),
        )
    }

    fn call(
        turn_id: &str,
        call_id: &str,
        arguments: Value,
        emitter: Arc<dyn TurnItemEmitter>,
    ) -> ToolCall<'static> {
        ToolCall {
            turn_id: turn_id.to_string(),
            call_id: call_id.to_string(),
            tool_name: ToolName::namespaced("catalyst_web", "run"),
            model: "deepseek-v4-pro".to_string(),
            truncation_policy: TruncationPolicy::Bytes(16_384),
            source: codex_tools::ToolCallSource::Direct,
            conversation_history: ConversationHistory::default(),
            turn_item_emitter: emitter,
            environments: Vec::new(),
            codex_turn_metadata: None,
            payload: ToolPayload::Function {
                arguments: arguments.to_string(),
            },
        }
    }

    fn output_value(output: &dyn ToolOutput, payload: &ToolPayload) -> Value {
        output
            .post_tool_use_response("call", payload)
            .expect("JSON tool output")
    }

    #[test]
    fn tool_is_direct_namespaced_parallel_safe_and_capability_adaptive() {
        let tool = tool(
            Arc::new(FakeBackend::successful()),
            Arc::new(FakeCredentials::present()),
        );

        assert_eq!(
            tool.tool_name(),
            ToolName::namespaced("catalyst_web", "run")
        );
        assert_eq!(tool.exposure(), ToolExposure::Direct);
        assert!(tool.supports_parallel_tool_calls());
        assert!(tool.is_standalone_web_search());
        let ToolSpec::Namespace(namespace) = tool.spec() else {
            panic!("catalyst_web.run must be a native namespace tool");
        };
        assert_eq!(namespace.name, WEB_NAMESPACE);
        // `web` is reserved by GPT-5.6; registering it 400s the whole request.
        assert_ne!(namespace.name, "web");
        assert_eq!(namespace.tools.len(), 1);
        let serialized = serde_json::to_value(namespace).unwrap();
        let parameters = &serialized["tools"][0]["parameters"];
        assert!(parameters["properties"]["search_query"].is_object());
        assert!(
            parameters["properties"]["search_query"]["items"]["properties"]
                .get("domains")
                .is_none()
        );
    }

    #[tokio::test]
    async fn search_then_open_emits_lifecycle_and_external_json_output() {
        let backend = Arc::new(FakeBackend::successful());
        let credentials = Arc::new(FakeCredentials::present());
        let tool = tool(backend.clone(), credentials.clone());
        let emitter = Arc::new(CapturingEmitter::default());
        let invocation = call(
            "opaque-turn-a",
            "call-a",
            json!({
                "search_query": [
                    {"q": "alpha", "scope": "webpage"},
                    {"q": "beta", "scope": "webpage"}
                ],
                "open": [{"ref_id": "turn0search0"}],
                "response_length": "short"
            }),
            emitter.clone(),
        );
        let payload = invocation.payload.clone();

        let output = tool.handle(invocation).await.unwrap();
        let value = output_value(output.as_ref(), &payload);

        assert_eq!(value["version"], 1);
        assert_eq!(value["ok"], true);
        assert_eq!(value["backend"], "tavily");
        assert_eq!(value["search_query"][0]["ref_id"], "turn0search0");
        assert_eq!(value["search_query"][1]["ref_id"], "turn0search1");
        assert_eq!(value["open"][0]["ref_id"], "turn0search0");
        assert_eq!(value["open"][0]["title"], "Opened page");
        assert_eq!(*backend.calls.lock().unwrap(), vec!["search", "read"]);
        assert_eq!(*credentials.verified.lock().unwrap(), 1);
        assert!(output.success_for_logging());
        assert!(output.contains_external_context());

        let events = emitter.events.lock().unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].0, "started");
        assert_eq!(events[1].0, "completed");
        let ExtensionItem::WebSearch(started) = &events[0].1.item else {
            panic!("web search start item expected");
        };
        assert_eq!(started.action, None);
        let ExtensionItem::WebSearch(completed) = &events[1].1.item else {
            panic!("web search completion item expected");
        };
        assert_eq!(
            completed.action,
            Some(ExtensionWebSearchAction::Search {
                query: None,
                queries: Some(vec!["alpha".to_string(), "beta".to_string()]),
            })
        );
    }

    #[tokio::test]
    async fn literal_open_populates_the_cache_used_by_find() {
        let backend = Arc::new(FakeBackend::successful());
        let tool = tool(backend.clone(), Arc::new(FakeCredentials::present()));
        let first = call(
            "opaque-turn-a",
            "call-open",
            json!({"open": [{"ref_id": "https://example.com/page"}]}),
            Arc::new(CapturingEmitter::default()),
        );
        tool.handle(first).await.unwrap();

        let second = call(
            "opaque-turn-b",
            "call-find",
            json!({
                "find": [{
                    "ref_id": "https://example.com/page",
                    "pattern": "needle"
                }]
            }),
            Arc::new(CapturingEmitter::default()),
        );
        let payload = second.payload.clone();
        let output = tool.handle(second).await.unwrap();
        let value = output_value(output.as_ref(), &payload);

        assert_eq!(value["find"][0]["matches"][0]["line_number"], 2);
        assert_eq!(value["find"][0]["matches"][0]["text"], "needle line");
        assert_eq!(*backend.calls.lock().unwrap(), vec!["read"]);
    }

    #[tokio::test]
    async fn cached_search_title_fills_a_missing_backend_title() {
        let tool = tool(
            Arc::new(FakeBackend::successful_without_title()),
            Arc::new(FakeCredentials::present()),
        );
        let invocation = call(
            "opaque-turn-title",
            "call-title",
            json!({
                "search_query": [{"q": "alpha", "scope": "webpage"}],
                "open": [{"ref_id": "turn0search0"}]
            }),
            Arc::new(CapturingEmitter::default()),
        );
        let payload = invocation.payload.clone();

        let output = tool.handle(invocation).await.unwrap();
        let value = output_value(output.as_ref(), &payload);

        assert_eq!(value["open"][0]["title"], "Result for alpha");
    }

    #[tokio::test]
    async fn literal_open_without_a_backend_title_omits_the_title() {
        let tool = tool(
            Arc::new(FakeBackend::successful_without_title()),
            Arc::new(FakeCredentials::present()),
        );
        let invocation = call(
            "opaque-turn-literal-title",
            "call-literal-title",
            json!({"open": [{"ref_id": "https://example.com/literal"}]}),
            Arc::new(CapturingEmitter::default()),
        );
        let payload = invocation.payload.clone();

        let output = tool.handle(invocation).await.unwrap();
        let value = output_value(output.as_ref(), &payload);

        assert!(value["open"][0].get("title").is_none());
    }

    #[tokio::test]
    async fn opened_page_output_uses_the_same_bound_as_the_thread_cache() {
        let backend = Arc::new(FakeBackend::successful());
        let tool = WebRunTool::new(
            backend,
            Arc::new(FakeCredentials::present()),
            Arc::new(SearchSessionState::new(SearchStateConfig {
                max_page_bytes: 8,
                ..SearchStateConfig::default()
            })),
        );
        let invocation = call(
            "opaque-turn-a",
            "call-open",
            json!({"open": [{"ref_id": "https://example.com/page"}]}),
            Arc::new(CapturingEmitter::default()),
        );
        let payload = invocation.payload.clone();

        let output = tool.handle(invocation).await.unwrap();
        let value = output_value(output.as_ref(), &payload);

        assert_eq!(value["open"][0]["markdown"], "alpha\nne");
    }

    #[tokio::test]
    async fn prior_web_run_outputs_rehydrate_references_after_thread_resume() {
        let backend = Arc::new(FakeBackend::successful());
        let credentials = Arc::new(FakeCredentials::present());
        let first_tool = tool(backend.clone(), credentials.clone());
        let search_call = call(
            "opaque-turn-a",
            "call-search",
            json!({"search_query": [{"q": "alpha"}]}),
            Arc::new(CapturingEmitter::default()),
        );
        let search_payload = search_call.payload.clone();
        let search_output = first_tool.handle(search_call).await.unwrap();
        let history_item = search_output
            .to_response_item("call-search", &search_payload)
            .into();

        let resumed_tool = tool(backend.clone(), credentials);
        let mut open_call = call(
            "opaque-turn-b",
            "call-open",
            json!({"open": [{"ref_id": "turn0search0"}]}),
            Arc::new(CapturingEmitter::default()),
        );
        open_call.conversation_history = ConversationHistory::new(vec![history_item]);
        let open_payload = open_call.payload.clone();

        let output = resumed_tool.handle(open_call).await.unwrap();
        let value = output_value(output.as_ref(), &open_payload);

        assert_eq!(value["ok"], true);
        assert_eq!(value["open"][0]["url"], "https://example.com/0");
    }

    #[tokio::test]
    async fn parallel_model_calls_respect_the_backend_concurrency_limit() {
        let backend = Arc::new(FakeBackend::successful());
        let tool = Arc::new(tool(backend.clone(), Arc::new(FakeCredentials::present())));
        let mut tasks = Vec::new();
        for index in 0..8 {
            let tool = tool.clone();
            tasks.push(tokio::spawn(async move {
                tool.handle(call(
                    &format!("turn-{index}"),
                    &format!("call-{index}"),
                    json!({"search_query": [{"q": format!("query-{index}")}]}),
                    Arc::new(CapturingEmitter::default()),
                ))
                .await
                .unwrap()
            }));
        }
        for task in tasks {
            task.await.unwrap();
        }

        assert_eq!(backend.max_active_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn recoverable_failures_always_complete_and_return_stable_json() {
        type FailureCase = (
            Arc<dyn SearchBackend>,
            Arc<dyn SearchCredentialAccess>,
            Value,
            &'static str,
        );
        let cases: Vec<FailureCase> = vec![
            (
                Arc::new(FakeBackend::successful()),
                Arc::new(FakeCredentials::missing()),
                json!({"search_query": [{"q": "query"}]}),
                "SEARCH_CREDENTIAL_MISSING",
            ),
            (
                Arc::new(FakeBackend::failing(SearchError::credential_rejected())),
                Arc::new(FakeCredentials::present()),
                json!({"search_query": [{"q": "query"}]}),
                "SEARCH_CREDENTIAL_REJECTED",
            ),
            (
                Arc::new(FakeBackend::failing(SearchError::rate_limited())),
                Arc::new(FakeCredentials::present()),
                json!({"search_query": [{"q": "query"}]}),
                "SEARCH_RATE_LIMITED",
            ),
            (
                Arc::new(FakeBackend::failing(SearchError::timeout())),
                Arc::new(FakeCredentials::present()),
                json!({"search_query": [{"q": "query"}]}),
                "SEARCH_TIMEOUT",
            ),
            (
                Arc::new(FakeBackend::successful()),
                Arc::new(FakeCredentials::present()),
                json!({"unknown": true}),
                "SEARCH_REQUEST_INVALID",
            ),
        ];

        for (index, (backend, credentials, arguments, expected_code)) in
            cases.into_iter().enumerate()
        {
            let tool = tool(backend, credentials);
            let emitter = Arc::new(CapturingEmitter::default());
            let invocation = call(
                "opaque-turn",
                &format!("call-{index}"),
                arguments,
                emitter.clone(),
            );
            let payload = invocation.payload.clone();
            let output = tool.handle(invocation).await.unwrap();
            let value = output_value(output.as_ref(), &payload);

            assert_eq!(value["ok"], false);
            assert_eq!(value["code"], expected_code);
            assert!(!output.success_for_logging());
            assert!(output.contains_external_context());
            let events = emitter.events.lock().unwrap();
            assert_eq!(events.len(), 2, "case {expected_code}");
            assert_eq!(events[0].0, "started");
            assert_eq!(events[1].0, "completed");
        }
    }

    #[tokio::test]
    async fn rejected_credentials_are_demoted_without_being_deleted() {
        let credentials = Arc::new(FakeCredentials::present());
        let tool = tool(
            Arc::new(FakeBackend::failing(SearchError::credential_rejected())),
            credentials.clone(),
        );

        tool.handle(call(
            "opaque-turn",
            "call-rejected",
            json!({"search_query": [{"q": "query"}]}),
            Arc::new(CapturingEmitter::default()),
        ))
        .await
        .unwrap();

        assert_eq!(*credentials.verified.lock().unwrap(), 0);
        assert_eq!(*credentials.rejected.lock().unwrap(), 1);
    }

    #[tokio::test]
    async fn extract_failure_does_not_reject_a_valid_credential() {
        let credentials = Arc::new(FakeCredentials::present());
        let tool = tool(
            Arc::new(FakeBackend::failing_read(SearchError::page_extract_failed())),
            credentials.clone(),
        );
        let invocation = call(
            "opaque-turn-extract-failure",
            "call-extract-failure",
            json!({"open": [{"ref_id": "https://example.com/failure"}]}),
            Arc::new(CapturingEmitter::default()),
        );
        let payload = invocation.payload.clone();

        let output = tool.handle(invocation).await.unwrap();
        let value = output_value(output.as_ref(), &payload);

        assert_eq!(value["ok"], false);
        assert_eq!(value["code"], "SEARCH_PAGE_EXTRACT_FAILED");
        assert_eq!(*credentials.verified.lock().unwrap(), 0);
        assert_eq!(*credentials.rejected.lock().unwrap(), 0);
    }
}

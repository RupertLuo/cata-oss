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
use codex_extension_items::image_generation::ImageGenerationItem;
use codex_protocol::protocol::EventMsg;
use codex_protocol::protocol::ImageGenerationEndEvent;
use codex_tools::ResponsesApiNamespace;
use codex_tools::ResponsesApiNamespaceTool;
use codex_tools::ToolExposure;
use codex_utils_absolute_path::AbsolutePathBuf;
use serde_json::Value;
use serde_json::json;

use crate::BrowserToolConfig;
use crate::BrowserToolError;
use crate::browser_host_gateway::BrowserHostGateway;
use crate::schema::BrowserRunInput;
use crate::schema::browser_run_schema;
use crate::schema::parse_browser_run_arguments;

pub const BROWSER_NAMESPACE: &str = "catalyst_browser";
pub const BROWSER_TOOL_NAME: &str = "run";

#[derive(Clone, Debug)]
pub struct BrowserRunTool {
    gateway: BrowserHostGateway,
    default_session: String,
}

impl BrowserRunTool {
    pub fn new(config: BrowserToolConfig) -> Result<Self, BrowserToolError> {
        Ok(Self {
            gateway: BrowserHostGateway::new(config)?,
            default_session: "catalyst-agent-browser".to_string(),
        })
    }

    pub fn scoped_to(&self, default_session: String) -> Self {
        Self {
            gateway: self.gateway.clone(),
            default_session,
        }
    }

    pub async fn execute(&self, input: BrowserRunInput) -> Result<Value, BrowserToolError> {
        self.gateway
            .execute(input.into_command(&self.default_session))
            .await
    }

    async fn handle_call(&self, call: ToolCall<'_>) -> JsonToolOutput {
        let result = call
            .function_arguments()
            .map_err(|_| BrowserToolError::InvalidRequest)
            .and_then(parse_browser_run_arguments);
        match result {
            Ok(input) => match self.execute(input).await {
                Ok(value) => {
                    let success = value.get("ok").and_then(Value::as_bool) == Some(true);
                    // A screenshot: Electron persisted the PNG and returned its path in data.savedPath
                    // (only screenshots carry that field). Emit an image turn item so it shows in the
                    // conversation, and return a compact output — no base64 — so the model isn't flooded
                    // and the 4MB response cap can't trip.
                    if success && let Some(saved_path) = screenshot_saved_path(&value) {
                        call.turn_item_emitter
                            .emit_completed({
                                let item = ImageGenerationItem {
                                    imagegen_request_id: None,
                                    id: call.call_id.clone(),
                                    status: "completed".to_string(),
                                    revised_prompt: screenshot_caption(&value),
                                    result: String::new(),
                                    transparent_background: None,
                                    failure: None,
                                    saved_path: Some(saved_path),
                                };
                                let legacy_event =
                                    EventMsg::ImageGenerationEnd(ImageGenerationEndEvent {
                                        call_id: item.id.clone(),
                                        status: item.status.clone(),
                                        revised_prompt: item.revised_prompt.clone(),
                                        result: item.result.clone(),
                                        transparent_background: item.transparent_background,
                                        failure: item.failure.clone(),
                                        saved_path: item.saved_path.clone(),
                                    });
                                ExtensionTurnItem {
                                    item: ExtensionItem::ImageGeneration(item),
                                    legacy_events: vec![legacy_event],
                                }
                            })
                            .await;
                        return JsonToolOutput::with_success(
                            json!({
                                "ok": true,
                                "screenshot": { "saved": true },
                                "note": "Screenshot captured and shown in the conversation."
                            }),
                            Some(true),
                        )
                        .with_external_context();
                    }
                    JsonToolOutput::with_success(value, Some(success)).with_external_context()
                }
                Err(error) => error_output(error),
            },
            Err(error) => error_output(error),
        }
    }
}

impl<'call> ToolExecutor<ToolCall<'call>> for BrowserRunTool {
    /// Must not be `browser`: upstream reserves it and rejects the request with
    /// `400 Invalid Value: 'tools'`. See the search tool for the full naming rule — there is
    /// a second reserved set (codex's own built-in tool names) that the `catalyst_` prefix also
    /// keeps clear of.
    fn tool_name(&self) -> ToolName {
        ToolName::namespaced(BROWSER_NAMESPACE, BROWSER_TOOL_NAME)
    }

    fn spec(&self) -> ToolSpec {
        let parameters = parse_tool_input_schema_without_compaction(&browser_run_schema())
            .expect("catalyst_browser.run schema must be valid");
        ToolSpec::Namespace(ResponsesApiNamespace {
            name: BROWSER_NAMESPACE.to_string(),
            description: "Control and read the browser visible in the Catalyst Electron side panel. Use extract to read page content instead of shell commands or external browsers."
                .to_string(),
            tools: vec![ResponsesApiNamespaceTool::Function(ResponsesApiTool {
                name: BROWSER_TOOL_NAME.to_string(),
                description: "Navigate, extract bounded page text, inspect or interact with the DOM, manage tabs, and capture browser state. For page content use {\"action\":\"extract\",\"maxChars\":12000}. For exec, return JSON-compatible values and use a direct expression or invoked function."
                    .to_string(),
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
        false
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

fn error_output(error: BrowserToolError) -> JsonToolOutput {
    let mut value = json!({ "ok": false, "error": error.to_string() });
    if matches!(error, BrowserToolError::InvalidResponse) {
        value["outcome"] = json!("unknown");
    }
    JsonToolOutput::with_success(value, Some(false))
}

// Electron persists screenshots and returns their absolute path in data.savedPath; only screenshots
// carry that field, so its presence is what distinguishes a screenshot response from other actions.
fn screenshot_saved_path(value: &Value) -> Option<AbsolutePathBuf> {
    let path = value.get("data")?.get("savedPath")?.as_str()?;
    AbsolutePathBuf::try_from(std::path::PathBuf::from(path)).ok()
}

fn screenshot_caption(value: &Value) -> Option<String> {
    value
        .get("url")
        .or_else(|| value.get("data").and_then(|data| data.get("url")))
        .and_then(Value::as_str)
        .filter(|url| !url.is_empty())
        .map(|url| format!("Screenshot of {url}"))
        .or_else(|| Some("Browser screenshot".to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::parse_browser_run_arguments;
    use codex_extension_api::ToolExecutor;
    use wiremock::Mock;
    use wiremock::MockServer;
    use wiremock::ResponseTemplate;
    use wiremock::matchers::body_json;
    use wiremock::matchers::header;
    use wiremock::matchers::method;
    use wiremock::matchers::path;

    #[tokio::test]
    async fn forwards_commands_with_authorization() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/browser/commands"))
            .and(header("authorization", "Bearer test-token"))
            .and(body_json(json!({
                "action": "navigate",
                "session": "catalyst-agent-browser",
                "url": "https://example.com"
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok": true})))
            .mount(&server)
            .await;
        let config = BrowserToolConfig::from_values(&server.uri(), "test-token").unwrap();
        let tool = BrowserRunTool::new(config).unwrap();
        let input =
            parse_browser_run_arguments(r#"{"action":"navigate","url":"https://example.com"}"#)
                .unwrap();

        let output = tool.execute(input).await.unwrap();

        assert_eq!(output, json!({"ok": true}));
    }

    #[test]
    fn exposes_a_direct_serial_browser_tool() {
        let config = BrowserToolConfig::from_values("http://127.0.0.1:32100", "token").unwrap();
        let tool = BrowserRunTool::new(config).unwrap();
        assert_eq!(
            tool.tool_name(),
            ToolName::namespaced(BROWSER_NAMESPACE, BROWSER_TOOL_NAME)
        );
        assert_eq!(tool.exposure(), ToolExposure::Direct);
        assert!(!tool.supports_parallel_tool_calls());
    }

    #[derive(Default)]
    struct RecordingEmitter(std::sync::Mutex<Vec<ExtensionTurnItem>>);

    impl codex_extension_api::TurnItemEmitter for RecordingEmitter {
        fn emit_started<'a>(
            &'a self,
            _item: ExtensionTurnItem,
        ) -> codex_extension_api::TurnItemEmissionFuture<'a> {
            panic!("browser screenshots emit only a completed item")
        }

        fn emit_completed<'a>(
            &'a self,
            item: ExtensionTurnItem,
        ) -> codex_extension_api::TurnItemEmissionFuture<'a> {
            Box::pin(async move { self.0.lock().unwrap().push(item) })
        }
    }

    fn screenshot_call(emitter: std::sync::Arc<RecordingEmitter>) -> ToolCall<'static> {
        ToolCall {
            turn_id: "browser-turn".to_string(),
            call_id: "browser-call".to_string(),
            tool_name: ToolName::namespaced(BROWSER_NAMESPACE, BROWSER_TOOL_NAME),
            model: "test-model".to_string(),
            codex_turn_metadata: None,
            truncation_policy: serde_json::from_value(json!({"mode":"bytes","limit":16384}))
                .unwrap(),
            source: codex_tools::ToolCallSource::Direct,
            conversation_history: codex_extension_api::ConversationHistory::default(),
            turn_item_emitter: emitter,
            environments: Vec::new(),
            payload: codex_extension_api::ToolPayload::Function {
                arguments: json!({"action": "screenshot"}).to_string(),
            },
        }
    }

    #[tokio::test]
    async fn screenshot_emits_the_saved_artifact_and_compact_output() {
        let server = MockServer::start().await;
        let saved_path = std::env::temp_dir().join("browser-fixture.png");
        Mock::given(method("POST"))
            .and(body_json(
                json!({"action": "screenshot", "session": "thread-browser"}),
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "ok": true,
                "data": {"savedPath": saved_path, "url": "https://example.com"}
            })))
            .expect(1)
            .mount(&server)
            .await;
        let config = BrowserToolConfig::from_values(&server.uri(), "test-token").unwrap();
        let tool = BrowserRunTool::new(config)
            .unwrap()
            .scoped_to("thread-browser".to_string());
        let emitter = std::sync::Arc::new(RecordingEmitter::default());
        let call = screenshot_call(emitter.clone());
        let payload = call.payload.clone();
        let output = tool.handle(call).await.unwrap();
        assert!(output.success_for_logging());
        assert_eq!(
            output.code_mode_result(&payload),
            json!({
                "ok": true,
                "screenshot": {"saved": true},
                "note": "Screenshot captured and shown in the conversation."
            })
        );
        let events = emitter.0.lock().unwrap();
        assert_eq!(events.len(), 1);
        let ExtensionItem::ImageGeneration(item) = &events[0].item else {
            panic!("expected a screenshot image item")
        };
        assert_eq!(item.id, "browser-call");
        assert_eq!(item.status, "completed");
        assert_eq!(item.saved_path.as_ref().unwrap().as_path(), saved_path);
        assert_eq!(
            item.revised_prompt.as_deref(),
            Some("Screenshot of https://example.com")
        );
        assert!(item.result.is_empty());
        assert!(matches!(
            events[0].legacy_events.as_slice(),
            [EventMsg::ImageGenerationEnd(_)]
        ));
    }

    #[tokio::test]
    async fn invalid_host_response_reports_unknown_outcome_without_a_screenshot() {
        let saved_path = std::env::temp_dir().join("ignored-browser-fixture.png");
        for body in [
            "invalid response".to_string(),
            json!({"data": {"savedPath": saved_path}}).to_string(),
            json!({"ok": "true", "data": {"savedPath": saved_path}}).to_string(),
            json!({"ok": null, "data": {"savedPath": saved_path}}).to_string(),
        ] {
            let server = MockServer::start().await;
            Mock::given(method("POST"))
                .respond_with(ResponseTemplate::new(200).set_body_string(body))
                .expect(1)
                .mount(&server)
                .await;
            let config = BrowserToolConfig::from_values(&server.uri(), "test-token").unwrap();
            let tool = BrowserRunTool::new(config).unwrap();
            let emitter = std::sync::Arc::new(RecordingEmitter::default());
            let call = screenshot_call(emitter.clone());
            let payload = call.payload.clone();

            let output = tool.handle(call).await.unwrap();
            let value = output.code_mode_result(&payload);

            assert!(!output.success_for_logging());
            assert_eq!(value["ok"], false);
            assert_eq!(value["outcome"], "unknown");
            let error = value["error"].as_str().unwrap();
            assert!(error.contains("result is unknown"));
            assert!(error.contains("may already have executed"));
            assert!(error.contains("Verify the browser state"));
            assert!(error.contains("do not blindly repeat"));
            assert!(emitter.0.lock().unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn failed_host_commands_never_emit_screenshot_items() {
        let cases = [
            (
                500,
                json!({"ok": true, "error": "host command failed", "data": {"savedPath": "/tmp/ignored.png"}}),
                "host command failed",
            ),
            (
                200,
                json!({"ok": false, "error": "action rejected", "data": {"savedPath": "/tmp/ignored.png"}}),
                "action rejected",
            ),
        ];
        for (status, body, message) in cases {
            let server = MockServer::start().await;
            Mock::given(method("POST"))
                .respond_with(ResponseTemplate::new(status).set_body_json(body.clone()))
                .expect(1)
                .mount(&server)
                .await;
            let config = BrowserToolConfig::from_values(&server.uri(), "test-token").unwrap();
            let tool = BrowserRunTool::new(config).unwrap();
            let emitter = std::sync::Arc::new(RecordingEmitter::default());
            let call = screenshot_call(emitter.clone());
            let payload = call.payload.clone();
            let output = tool.handle(call).await.unwrap();
            let value = output.code_mode_result(&payload);
            assert!(!output.success_for_logging());
            assert_eq!(value["ok"], false);
            assert_eq!(value["error"], message);
            assert_eq!(value["data"], body["data"]);
            assert!(emitter.0.lock().unwrap().is_empty());
        }
    }
}

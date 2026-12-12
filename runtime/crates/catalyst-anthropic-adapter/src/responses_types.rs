use codex_protocol::openai_models::ReasoningEffort;
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::collections::HashMap;
use std::fmt;

#[derive(Clone, PartialEq, Deserialize)]
pub struct ResponsesRequest {
    pub model: String,
    #[serde(default)]
    pub instructions: String,
    pub input: Vec<ResponsesInputItem>,
    #[serde(default)]
    pub tools: Option<Vec<ResponsesTool>>,
    pub tool_choice: Value,
    pub parallel_tool_calls: bool,
    pub reasoning: Option<ResponsesReasoning>,
    pub store: bool,
    pub stream: bool,
    #[serde(default)]
    pub include: Vec<String>,
    pub service_tier: Option<String>,
    pub prompt_cache_key: Option<String>,
    pub text: Option<Value>,
    pub client_metadata: Option<HashMap<String, String>>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Clone, PartialEq, Deserialize)]
pub struct ResponsesReasoning {
    pub effort: Option<ReasoningEffort>,
    pub summary: Option<String>,
    pub context: Option<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Clone, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ResponsesInputItem {
    Message {
        #[serde(default)]
        id: Option<String>,
        role: String,
        content: Vec<ResponsesContentItem>,
    },
    Reasoning {
        #[serde(default)]
        id: Option<String>,
        #[serde(default)]
        summary: Vec<ResponsesReasoningSummary>,
        #[serde(default)]
        content: Option<Vec<ResponsesReasoningContent>>,
        #[serde(default)]
        encrypted_content: Option<String>,
    },
    FunctionCall {
        #[serde(default)]
        id: Option<String>,
        name: String,
        #[serde(default)]
        namespace: Option<String>,
        arguments: String,
        call_id: String,
    },
    FunctionCallOutput {
        #[serde(default)]
        id: Option<String>,
        call_id: String,
        output: ResponsesToolOutput,
    },
    CustomToolCall {
        #[serde(default)]
        id: Option<String>,
        #[serde(default)]
        status: Option<String>,
        call_id: String,
        name: String,
        #[serde(default)]
        namespace: Option<String>,
        input: String,
    },
    CustomToolCallOutput {
        #[serde(default)]
        id: Option<String>,
        call_id: String,
        #[serde(default)]
        name: Option<String>,
        output: ResponsesToolOutput,
    },
    ToolSearchCall {
        #[serde(default)]
        id: Option<String>,
        #[serde(default)]
        call_id: Option<String>,
        #[serde(default)]
        status: Option<String>,
        execution: String,
        arguments: Value,
    },
    ToolSearchOutput {
        #[serde(default)]
        id: Option<String>,
        #[serde(default)]
        call_id: Option<String>,
        status: String,
        execution: String,
        tools: Vec<Value>,
    },
    #[serde(other)]
    Unsupported,
}

#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ResponsesContentItem {
    InputText {
        text: String,
    },
    OutputText {
        text: String,
    },
    InputImage {
        image_url: String,
    },
    #[serde(other)]
    Unsupported,
}

#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ResponsesReasoningSummary {
    SummaryText {
        text: String,
    },
    #[serde(other)]
    Unsupported,
}

#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ResponsesReasoningContent {
    Text {
        text: String,
    },
    ReasoningText {
        text: String,
    },
    #[serde(other)]
    Unsupported,
}

#[derive(Clone, PartialEq, Deserialize)]
#[serde(untagged)]
pub enum ResponsesToolOutput {
    Text(String),
    ContentItems(Vec<ResponsesToolOutputItem>),
}

#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ResponsesToolOutputItem {
    InputText {
        text: String,
    },
    InputImage {
        image_url: String,
    },
    EncryptedContent {
        encrypted_content: String,
    },
    #[serde(other)]
    Unsupported,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ResponsesTool {
    Function {
        name: String,
        description: String,
        #[serde(default)]
        strict: bool,
        #[serde(default)]
        defer_loading: Option<bool>,
        parameters: Value,
    },
    Namespace {
        name: String,
        description: String,
        tools: Vec<ResponsesNamespaceTool>,
    },
    Custom {
        name: String,
        description: String,
        format: Value,
    },
    ToolSearch {
        execution: String,
        description: String,
        parameters: Value,
    },
    #[serde(other)]
    Unsupported,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ResponsesNamespaceTool {
    Function {
        name: String,
        description: String,
        #[serde(default)]
        strict: bool,
        #[serde(default)]
        defer_loading: Option<bool>,
        parameters: Value,
    },
    #[serde(other)]
    Unsupported,
}

impl fmt::Debug for ResponsesRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ResponsesRequest")
            .field("model", &self.model)
            .field("instructions", &self.instructions.len())
            .field("input_count", &self.input.len())
            .field("tool_count", &self.tools.as_ref().map(Vec::len))
            .field("parallel_tool_calls", &self.parallel_tool_calls)
            .field("reasoning_present", &self.reasoning.is_some())
            .field("store", &self.store)
            .field("stream", &self.stream)
            .finish()
    }
}

impl fmt::Debug for ResponsesReasoning {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ResponsesReasoning")
            .field("effort", &self.effort)
            .field("summary", &self.summary.as_ref().map(|value| value.len()))
            .field("context", &self.context.as_ref().map(|value| value.len()))
            .field("extra_count", &self.extra.len())
            .finish()
    }
}

impl fmt::Debug for ResponsesInputItem {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Message { id, role, content } => formatter
                .debug_struct("Message")
                .field("id", id)
                .field("role", role)
                .field("content_count", &content.len())
                .finish(),
            Self::Reasoning {
                id,
                summary,
                content,
                encrypted_content,
            } => formatter
                .debug_struct("Reasoning")
                .field("id", id)
                .field("summary_count", &summary.len())
                .field("content_count", &content.as_ref().map(Vec::len))
                .field(
                    "encrypted_content",
                    &encrypted_content.as_ref().map(|_| "[REDACTED]"),
                )
                .finish(),
            Self::FunctionCall {
                id,
                name,
                namespace,
                arguments: _,
                call_id,
            } => formatter
                .debug_struct("FunctionCall")
                .field("id", id)
                .field("name", name)
                .field("namespace", namespace)
                .field("arguments", &"[REDACTED]")
                .field("call_id", call_id)
                .finish(),
            Self::FunctionCallOutput { id, call_id, .. } => formatter
                .debug_struct("FunctionCallOutput")
                .field("id", id)
                .field("call_id", call_id)
                .field("output", &"[REDACTED]")
                .finish(),
            Self::CustomToolCall {
                id,
                status,
                call_id,
                name,
                namespace,
                input: _,
            } => formatter
                .debug_struct("CustomToolCall")
                .field("id", id)
                .field("status", status)
                .field("call_id", call_id)
                .field("name", name)
                .field("namespace", namespace)
                .field("input", &"[REDACTED]")
                .finish(),
            Self::CustomToolCallOutput {
                id,
                call_id,
                name,
                output: _,
            } => formatter
                .debug_struct("CustomToolCallOutput")
                .field("id", id)
                .field("call_id", call_id)
                .field("name", name)
                .field("output", &"[REDACTED]")
                .finish(),
            Self::ToolSearchCall {
                id,
                call_id,
                status,
                execution,
                arguments: _,
            } => formatter
                .debug_struct("ToolSearchCall")
                .field("id", id)
                .field("call_id", call_id)
                .field("status", status)
                .field("execution", execution)
                .field("arguments", &"[REDACTED]")
                .finish(),
            Self::ToolSearchOutput {
                id,
                call_id,
                status,
                execution,
                tools,
            } => formatter
                .debug_struct("ToolSearchOutput")
                .field("id", id)
                .field("call_id", call_id)
                .field("status", status)
                .field("execution", execution)
                .field("tools_count", &tools.len())
                .finish(),
            Self::Unsupported => formatter.write_str("Unsupported"),
        }
    }
}

impl fmt::Debug for ResponsesContentItem {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InputText { text } | Self::OutputText { text } => formatter
                .debug_struct("Text")
                .field("bytes", &text.len())
                .finish(),
            Self::InputImage { .. } => formatter.write_str("InputImage([REDACTED])"),
            Self::Unsupported => formatter.write_str("Unsupported"),
        }
    }
}

impl fmt::Debug for ResponsesReasoningSummary {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::SummaryText { text } => formatter
                .debug_struct("SummaryText")
                .field("bytes", &text.len())
                .finish(),
            Self::Unsupported => formatter.write_str("Unsupported"),
        }
    }
}

impl fmt::Debug for ResponsesReasoningContent {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Text { text } | Self::ReasoningText { text } => formatter
                .debug_struct("ReasoningText")
                .field("bytes", &text.len())
                .finish(),
            Self::Unsupported => formatter.write_str("Unsupported"),
        }
    }
}

impl fmt::Debug for ResponsesToolOutput {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Text(text) => formatter
                .debug_struct("Text")
                .field("bytes", &text.len())
                .finish(),
            Self::ContentItems(items) => formatter
                .debug_struct("ContentItems")
                .field("count", &items.len())
                .finish(),
        }
    }
}

impl fmt::Debug for ResponsesToolOutputItem {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InputText { text } => formatter
                .debug_struct("InputText")
                .field("bytes", &text.len())
                .finish(),
            Self::InputImage { .. } => formatter.write_str("InputImage([REDACTED])"),
            Self::EncryptedContent { .. } => formatter.write_str("EncryptedContent([REDACTED])"),
            Self::Unsupported => formatter.write_str("Unsupported"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn deserializes_pinned_codex_request_surface() {
        let request: ResponsesRequest = serde_json::from_value(json!({
            "model": "deepseek/deepseek-v4-flash",
            "instructions": "Be concise.",
            "input": [
                {"type":"message","role":"user","content":[{"type":"input_text","text":"hi"}]},
                {"type":"reasoning","summary":[],"content":[{"type":"text","text":"raw"}],"encrypted_content":"envelope"},
                {"type":"function_call","name":"exec","namespace":"codex_app","arguments":"{\"cmd\":\"pwd\"}","call_id":"call_1"},
                {"type":"function_call_output","call_id":"call_1","output":"done"}
            ],
            "tools": [{"type":"function","name":"exec","description":"run","strict":false,"parameters":{"type":"object"}}],
            "tool_choice": "auto",
            "parallel_tool_calls": true,
            "reasoning": {"effort":"high"},
            "store": false,
            "stream": true,
            "include": ["reasoning.encrypted_content"],
            "service_tier": null,
            "prompt_cache_key": "cache-key",
            "text": null,
            "client_metadata": {"origin":"codex"}
        }))
        .unwrap();

        assert_eq!(request.input.len(), 4);
        assert_eq!(
            request.reasoning.unwrap().effort,
            Some(ReasoningEffort::High)
        );
        assert_eq!(request.prompt_cache_key.as_deref(), Some("cache-key"));
        assert!(request.extra.is_empty());
    }

    #[test]
    fn retains_unsupported_wire_variants_for_fail_closed_conversion() {
        let item: ResponsesInputItem =
            serde_json::from_value(json!({"type":"web_search_call","id":"ws_1"})).unwrap();
        assert_eq!(item, ResponsesInputItem::Unsupported);

        let tool: ResponsesTool =
            serde_json::from_value(json!({"type":"web_search","external_web_access":true}))
                .unwrap();
        assert_eq!(tool, ResponsesTool::Unsupported);
    }

    #[test]
    fn request_debug_redacts_message_reasoning_and_tool_payloads() {
        const SECRET: &str = "seeded-responses-marker-7f3c";
        let request: ResponsesRequest = serde_json::from_value(json!({
            "model": "deepseek/deepseek-v4-flash",
            "instructions": SECRET,
            "input": [
                {"type":"message","role":"user","content":[{"type":"input_text","text":SECRET}]},
                {"type":"reasoning","summary":[],"content":[{"type":"text","text":SECRET}],"encrypted_content":SECRET},
                {"type":"function_call","name":"exec","arguments":"{\"secret\":true}","call_id":"call_1"},
                {"type":"function_call_output","call_id":"call_1","output":SECRET}
            ],
            "tools": [],
            "tool_choice": "auto",
            "parallel_tool_calls": true,
            "reasoning": {"effort":"high"},
            "store": false,
            "stream": true,
            "include": []
        }))
        .unwrap();

        assert!(!format!("{request:?}").contains(SECRET));
        for item in request.input {
            assert!(!format!("{item:?}").contains(SECRET));
        }

        let nested_debug = [
            format!(
                "{:?}",
                ResponsesContentItem::InputText {
                    text: SECRET.to_string()
                }
            ),
            format!(
                "{:?}",
                ResponsesReasoningContent::Text {
                    text: SECRET.to_string()
                }
            ),
            format!("{:?}", ResponsesToolOutput::Text(SECRET.to_string())),
            format!(
                "{:?}",
                ResponsesToolOutputItem::InputImage {
                    image_url: SECRET.to_string()
                }
            ),
        ];
        assert!(nested_debug.iter().all(|value| !value.contains(SECRET)));
    }

    #[test]
    fn deserializes_client_tool_search_and_redacts_payloads() {
        const SECRET: &str = "seeded-tool-search-marker-7f3c";
        let tool: ResponsesTool = serde_json::from_value(json!({
            "type": "tool_search",
            "execution": "client",
            "description": "Search deferred tools",
            "parameters": {
                "type": "object",
                "properties": {"query": {"type": "string"}},
                "required": ["query"],
                "additionalProperties": false
            }
        }))
        .unwrap();
        assert!(matches!(tool, ResponsesTool::ToolSearch { .. }));

        let call: ResponsesInputItem = serde_json::from_value(json!({
            "type": "tool_search_call",
            "call_id": "search_1",
            "status": "completed",
            "execution": "client",
            "arguments": {"query": SECRET}
        }))
        .unwrap();
        assert!(matches!(call, ResponsesInputItem::ToolSearchCall { .. }));

        let output: ResponsesInputItem = serde_json::from_value(json!({
            "type": "tool_search_output",
            "call_id": "search_1",
            "status": "completed",
            "execution": "client",
            "tools": [{
                "type":"function",
                "name":"calculate",
                "description":SECRET,
                "defer_loading":true,
                "parameters":{"type":"object"}
            }]
        }))
        .unwrap();
        assert!(matches!(
            output,
            ResponsesInputItem::ToolSearchOutput { .. }
        ));
        assert!(!format!("{call:?}").contains(SECRET));
        assert!(!format!("{output:?}").contains(SECRET));
    }
}

use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use std::fmt;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct AnthropicRequest {
    pub model: String,
    pub max_tokens: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system: Option<String>,
    pub messages: Vec<AnthropicMessage>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tools: Vec<AnthropicTool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_choice: Option<AnthropicToolChoice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<ThinkingConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_config: Option<OutputConfig>,
    pub stream: bool,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct AnthropicMessage {
    pub role: AnthropicRole,
    pub content: Vec<AnthropicContentBlock>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnthropicRole {
    User,
    Assistant,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AnthropicContentBlock {
    Text {
        text: String,
    },
    Image {
        source: AnthropicImageSource,
    },
    Thinking {
        thinking: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        signature: Option<String>,
    },
    ToolUse {
        id: String,
        name: String,
        input: Value,
    },
    ToolResult {
        tool_use_id: String,
        content: AnthropicToolResultContent,
    },
    Refusal {
        refusal: String,
    },
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum AnthropicToolResultContent {
    Text(String),
    Blocks(Vec<AnthropicToolResultBlock>),
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AnthropicToolResultBlock {
    Text { text: String },
    Image { source: AnthropicImageSource },
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AnthropicImageSource {
    pub r#type: AnthropicImageSourceType,
    pub media_type: AnthropicImageMediaType,
    pub data: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnthropicImageSourceType {
    Base64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum AnthropicImageMediaType {
    #[serde(rename = "image/png")]
    Png,
    #[serde(rename = "image/jpeg")]
    Jpeg,
    #[serde(rename = "image/webp")]
    Webp,
    #[serde(rename = "image/gif")]
    Gif,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AnthropicTool {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AnthropicToolChoice {
    None,
    Auto,
    Any,
    Tool { name: String },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ThinkingConfig {
    Enabled,
    Disabled,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutputConfig {
    pub effort: AnthropicEffort,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnthropicEffort {
    High,
    Max,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct AnthropicResponse {
    pub id: String,
    pub r#type: String,
    pub role: AnthropicRole,
    pub content: Vec<AnthropicContentBlock>,
    pub model: String,
    pub stop_reason: Option<StopReason>,
    pub stop_sequence: Option<String>,
    pub usage: AnthropicUsage,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AnthropicUsage {
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    #[serde(default)]
    pub cache_creation_input_tokens: Option<u64>,
    #[serde(default)]
    pub cache_read_input_tokens: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StopReason {
    EndTurn,
    StopSequence,
    ToolUse,
    MaxTokens,
    Refusal,
}

impl fmt::Debug for AnthropicRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AnthropicRequest")
            .field("model", &self.model)
            .field("max_tokens", &self.max_tokens)
            .field("system", &self.system.as_ref().map(|value| value.len()))
            .field("message_count", &self.messages.len())
            .field("tool_count", &self.tools.len())
            .field("tool_choice", &self.tool_choice)
            .field("thinking", &self.thinking)
            .field("output_config", &self.output_config)
            .field("stream", &self.stream)
            .finish()
    }
}

impl fmt::Debug for AnthropicMessage {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AnthropicMessage")
            .field("role", &self.role)
            .field("content_count", &self.content.len())
            .finish()
    }
}

impl fmt::Debug for AnthropicImageSource {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AnthropicImageSource")
            .field("type", &self.r#type)
            .field("media_type", &self.media_type)
            .field("data", &"[REDACTED]")
            .finish()
    }
}

impl fmt::Debug for AnthropicContentBlock {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Text { text } => formatter
                .debug_struct("Text")
                .field("bytes", &text.len())
                .finish(),
            Self::Image { source } => formatter
                .debug_struct("Image")
                .field("media_type", &source.media_type)
                .field("data", &"[REDACTED]")
                .finish(),
            Self::Thinking { .. } => formatter.write_str("Thinking([REDACTED])"),
            Self::ToolUse { id, name, input: _ } => formatter
                .debug_struct("ToolUse")
                .field("id", id)
                .field("name", name)
                .field("input", &"[REDACTED]")
                .finish(),
            Self::ToolResult {
                tool_use_id,
                content: _,
            } => formatter
                .debug_struct("ToolResult")
                .field("tool_use_id", tool_use_id)
                .field("content", &"[REDACTED]")
                .finish(),
            Self::Refusal { .. } => formatter.write_str("Refusal([REDACTED])"),
        }
    }
}

impl fmt::Debug for AnthropicResponse {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AnthropicResponse")
            .field("id", &self.id)
            .field("type", &self.r#type)
            .field("role", &self.role)
            .field("content_count", &self.content.len())
            .field("model", &self.model)
            .field("stop_reason", &self.stop_reason)
            .field("usage", &self.usage)
            .finish()
    }
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AnthropicSseEvent {
    MessageStart {
        message: AnthropicMessageStart,
    },
    ContentBlockStart {
        index: usize,
        content_block: AnthropicContentBlock,
    },
    ContentBlockDelta {
        index: usize,
        delta: AnthropicContentDelta,
    },
    ContentBlockStop {
        index: usize,
    },
    MessageDelta {
        delta: AnthropicMessageDelta,
        usage: AnthropicUsage,
    },
    MessageStop,
    Ping,
    Error {
        error: AnthropicApiError,
    },
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct AnthropicMessageStart {
    pub id: String,
    pub r#type: String,
    pub role: AnthropicRole,
    pub content: Vec<AnthropicContentBlock>,
    pub model: String,
    pub stop_reason: Option<StopReason>,
    pub stop_sequence: Option<String>,
    pub usage: AnthropicUsage,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AnthropicContentDelta {
    TextDelta { text: String },
    ThinkingDelta { thinking: String },
    SignatureDelta { signature: String },
    InputJsonDelta { partial_json: String },
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct AnthropicMessageDelta {
    pub stop_reason: Option<StopReason>,
    pub stop_sequence: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct AnthropicApiError {
    pub r#type: String,
    pub message: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn deserializes_text_thinking_and_tool_blocks() {
        let response: AnthropicResponse = serde_json::from_value(json!({
            "id": "msg_1",
            "type": "message",
            "role": "assistant",
            "content": [
                {"type": "thinking", "thinking": "reason", "signature": "opaque"},
                {"type": "text", "text": "answer"},
                {"type": "tool_use", "id": "tool_1", "name": "exec", "input": {"cmd": "pwd"}}
            ],
            "model": "deepseek-v4-flash",
            "stop_reason": "tool_use",
            "stop_sequence": null,
            "usage": {"input_tokens": 10, "output_tokens": 4, "cache_read_input_tokens": 2}
        }))
        .unwrap();

        assert_eq!(response.content.len(), 3);
        assert_eq!(response.stop_reason, Some(StopReason::ToolUse));
        assert_eq!(response.usage.cache_read_input_tokens, Some(2));
    }

    #[test]
    fn deserializes_every_supported_stream_event() {
        let events = [
            json!({"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"deepseek-v4-flash","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}),
            json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}),
            json!({"type":"content_block_delta","index":1,"delta":{"type":"thinking_delta","thinking":"why"}}),
            json!({"type":"content_block_delta","index":1,"delta":{"type":"signature_delta","signature":"sig"}}),
            json!({"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{}"}}),
            json!({"type":"content_block_stop","index":0}),
            json!({"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}),
            json!({"type":"message_stop"}),
            json!({"type":"ping"}),
            json!({"type":"error","error":{"type":"api_error","message":"unavailable"}}),
        ];

        for event in events {
            serde_json::from_value::<AnthropicSseEvent>(event).unwrap();
        }
    }

    #[test]
    fn rejects_unknown_content_blocks_and_deltas() {
        let block = json!({"type":"server_magic","value":"surprise"});
        assert!(serde_json::from_value::<AnthropicContentBlock>(block).is_err());

        let delta = json!({"type":"server_magic_delta","value":"surprise"});
        assert!(serde_json::from_value::<AnthropicContentDelta>(delta).is_err());
    }

    #[test]
    fn supports_base64_images_refusals_and_disabled_thinking() {
        let image: AnthropicContentBlock = serde_json::from_value(json!({
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": "image/png",
                "data": "aW1hZ2U="
            }
        }))
        .unwrap();
        assert!(matches!(image, AnthropicContentBlock::Image { .. }));

        let refusal: AnthropicContentBlock = serde_json::from_value(json!({
            "type": "refusal",
            "refusal": "private refusal detail"
        }))
        .unwrap();
        assert!(matches!(refusal, AnthropicContentBlock::Refusal { .. }));

        assert_eq!(
            serde_json::to_value(ThinkingConfig::Disabled).unwrap(),
            json!({"type":"disabled"})
        );
        assert_eq!(
            serde_json::from_value::<StopReason>(json!("refusal")).unwrap(),
            StopReason::Refusal
        );
    }

    #[test]
    fn content_debug_redacts_payloads() {
        const SECRET: &str = "seeded-content-marker-7f3c";
        let blocks = [
            AnthropicContentBlock::Text {
                text: SECRET.to_string(),
            },
            AnthropicContentBlock::Thinking {
                thinking: SECRET.to_string(),
                signature: Some(SECRET.to_string()),
            },
            AnthropicContentBlock::ToolUse {
                id: "call_1".to_string(),
                name: "exec".to_string(),
                input: json!({"secret": SECRET}),
            },
            AnthropicContentBlock::ToolResult {
                tool_use_id: "call_1".to_string(),
                content: AnthropicToolResultContent::Text(SECRET.to_string()),
            },
            AnthropicContentBlock::Refusal {
                refusal: SECRET.to_string(),
            },
        ];

        for block in blocks {
            assert!(!format!("{block:?}").contains(SECRET));
        }
        let source = AnthropicImageSource {
            r#type: AnthropicImageSourceType::Base64,
            media_type: AnthropicImageMediaType::Png,
            data: SECRET.to_string(),
        };
        assert!(!format!("{source:?}").contains(SECRET));

        let request = AnthropicRequest {
            model: "model".to_string(),
            max_tokens: 1,
            system: Some(SECRET.to_string()),
            messages: vec![AnthropicMessage {
                role: AnthropicRole::User,
                content: vec![AnthropicContentBlock::Text {
                    text: SECRET.to_string(),
                }],
            }],
            tools: Vec::new(),
            tool_choice: None,
            thinking: None,
            output_config: None,
            stream: false,
        };
        assert!(!format!("{request:?}").contains(SECRET));

        let response = AnthropicResponse {
            id: "msg_1".to_string(),
            r#type: "message".to_string(),
            role: AnthropicRole::Assistant,
            content: vec![AnthropicContentBlock::Refusal {
                refusal: SECRET.to_string(),
            }],
            model: "model".to_string(),
            stop_reason: Some(StopReason::Refusal),
            stop_sequence: None,
            usage: AnthropicUsage::default(),
        };
        assert!(!format!("{response:?}").contains(SECRET));
    }
}

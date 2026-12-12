use crate::reasoning_envelope::ReasoningEnvelopeCodec;
use crate::tool_names::ToolIdentity;
use crate::tool_names::ToolNameCodec;
use crate::types::AnthropicContentBlock;
use crate::types::AnthropicUsage;
use catalyst_provider_core::error::ADAPTER_PROTOCOL_INVALID;
use catalyst_provider_core::error::CatalystError;
use catalyst_provider_core::error::CatalystResult;
use serde_json::Value;
use serde_json::json;
use std::collections::BTreeSet;

#[derive(Clone, Debug, PartialEq)]
pub struct BuiltOutput {
    pub items: Vec<Value>,
    pub tool_count: usize,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct UsageDetailsAvailability {
    pub cache: bool,
    pub reasoning: bool,
}

pub fn usage_details_availability(usage: &AnthropicUsage) -> UsageDetailsAvailability {
    UsageDetailsAvailability {
        cache: usage.cache_creation_input_tokens.is_some()
            || usage.cache_read_input_tokens.is_some(),
        reasoning: false,
    }
}

pub fn build_output_items(
    response_id: &str,
    content: &[AnthropicContentBlock],
    tool_names: &ToolNameCodec,
    reasoning_codec: &ReasoningEnvelopeCodec,
) -> CatalystResult<BuiltOutput> {
    let mut items = Vec::new();
    let mut pending_text = String::new();
    let mut item_index = 0usize;
    let mut call_ids = BTreeSet::new();
    let mut tool_count = 0usize;

    for block in content {
        match block {
            AnthropicContentBlock::Text { text } => pending_text.push_str(text),
            AnthropicContentBlock::Thinking {
                thinking,
                signature,
            } => {
                flush_text(response_id, &mut item_index, &mut pending_text, &mut items);
                items.push(reasoning_item(
                    &item_id(response_id, "reasoning", item_index),
                    thinking,
                    signature.as_deref(),
                    reasoning_codec,
                )?);
                item_index += 1;
            }
            AnthropicContentBlock::ToolUse { id, name, input } => {
                flush_text(response_id, &mut item_index, &mut pending_text, &mut items);
                if !call_ids.insert(id.clone()) {
                    return Err(protocol_error(
                        "Provider returned a duplicate tool call id.",
                    ));
                }
                items.push(provider_tool_item(id, name, input, tool_names)?);
                tool_count += 1;
                item_index += 1;
            }
            AnthropicContentBlock::ToolResult { .. } => {
                return Err(protocol_error(
                    "Provider returned a tool result in assistant content.",
                ));
            }
            AnthropicContentBlock::Image { .. } | AnthropicContentBlock::Refusal { .. } => {
                return Err(protocol_error(
                    "Provider returned unsupported assistant content.",
                ));
            }
        }
    }
    flush_text(response_id, &mut item_index, &mut pending_text, &mut items);
    Ok(BuiltOutput { items, tool_count })
}

fn flush_text(
    response_id: &str,
    item_index: &mut usize,
    pending_text: &mut String,
    items: &mut Vec<Value>,
) {
    if pending_text.is_empty() {
        return;
    }
    items.push(message_item(
        &item_id(response_id, "message", *item_index),
        std::mem::take(pending_text),
    ));
    *item_index += 1;
}

pub fn provider_tool_item(
    call_id: &str,
    alias: &str,
    input: &Value,
    tool_names: &ToolNameCodec,
) -> CatalystResult<Value> {
    let identity = tool_names.decode(alias)?;
    match identity {
        ToolIdentity::Function { namespace, name } => {
            if !input.is_object() {
                return Err(protocol_error(
                    "Provider returned non-object function arguments.",
                ));
            }
            let arguments = serde_json::to_string(input)
                .map_err(|_| protocol_error("Provider tool arguments could not be encoded."))?;
            let mut item = json!({
                "type": "function_call",
                "call_id": call_id,
                "name": name,
                "arguments": arguments
            });
            if let Some(namespace) = namespace {
                item["namespace"] = Value::String(namespace);
            }
            Ok(item)
        }
        ToolIdentity::Custom { namespace, name } => {
            let object = input.as_object().ok_or_else(|| {
                protocol_error("Provider returned invalid custom tool arguments.")
            })?;
            if object.len() != 1 {
                return Err(protocol_error(
                    "Provider returned unexpected custom tool arguments.",
                ));
            }
            let input = object
                .get("input")
                .and_then(Value::as_str)
                .ok_or_else(|| protocol_error("Provider custom tool input is not text."))?;
            let mut item = json!({
                "type": "custom_tool_call",
                "call_id": call_id,
                "name": name,
                "input": input
            });
            if let Some(namespace) = namespace {
                item["namespace"] = Value::String(namespace);
            }
            Ok(item)
        }
        ToolIdentity::ToolSearch => {
            if !input.is_object() {
                return Err(protocol_error(
                    "Provider returned non-object tool search arguments.",
                ));
            }
            Ok(json!({
                "type": "tool_search_call",
                "call_id": call_id,
                "status": "completed",
                "execution": "client",
                "arguments": input,
            }))
        }
    }
}

pub fn message_item(id: &str, text: String) -> Value {
    json!({
        "type": "message",
        "id": id,
        "role": "assistant",
        "content": [{"type": "output_text", "text": text}]
    })
}

pub fn reasoning_item(
    id: &str,
    thinking: &str,
    signature: Option<&str>,
    reasoning_codec: &ReasoningEnvelopeCodec,
) -> CatalystResult<Value> {
    Ok(json!({
        "type": "reasoning",
        "id": id,
        "summary": [],
        "content": [{"type": "text", "text": thinking}],
        "encrypted_content": reasoning_codec.seal(thinking, signature)?
    }))
}

pub fn response_created(response_id: &str) -> Value {
    json!({
        "type": "response.created",
        "response": {"id": response_id}
    })
}

pub fn output_item_added(item: Value) -> Value {
    json!({"type": "response.output_item.added", "item": item})
}

pub fn output_item_done(item: Value) -> Value {
    json!({"type": "response.output_item.done", "item": item})
}

pub fn output_text_delta(delta: &str) -> Value {
    json!({"type": "response.output_text.delta", "delta": delta})
}

pub fn reasoning_text_delta(delta: &str) -> Value {
    json!({
        "type": "response.reasoning_text.delta",
        "delta": delta,
        "content_index": 0
    })
}

pub fn function_call_arguments_delta(item_id: &str, call_id: &str, delta: &str) -> Value {
    json!({
        "type": "response.function_call_arguments.delta",
        "item_id": item_id,
        "call_id": call_id,
        "delta": delta
    })
}

pub fn response_completed(response_id: &str, usage: &AnthropicUsage, end_turn: bool) -> Value {
    json!({
        "type": "response.completed",
        "response": {
            "id": response_id,
            "usage": responses_usage(usage),
            "end_turn": end_turn
        }
    })
}

pub fn response_incomplete(response_id: &str, usage: &AnthropicUsage) -> Value {
    json!({
        "type": "response.incomplete",
        "response": {
            "id": response_id,
            "usage": responses_usage(usage),
            "incomplete_details": {"reason": "max_output_tokens"}
        }
    })
}

pub fn response_failed(response_id: Option<&str>, code: &str, message: &str) -> Value {
    json!({
        "type": "response.failed",
        "response": {
            "id": response_id,
            "error": {"type": "server_error", "code": code, "message": message}
        }
    })
}

pub fn responses_usage(usage: &AnthropicUsage) -> Value {
    let cache_creation_input_tokens = usage.cache_creation_input_tokens.unwrap_or(0);
    let cache_read_input_tokens = usage.cache_read_input_tokens.unwrap_or(0);
    let input_tokens = usage
        .input_tokens
        .saturating_add(cache_creation_input_tokens)
        .saturating_add(cache_read_input_tokens);
    let total_tokens = input_tokens.saturating_add(usage.output_tokens);
    json!({
        "input_tokens": input_tokens,
        "input_tokens_details": {"cached_tokens": cache_read_input_tokens},
        "output_tokens": usage.output_tokens,
        "output_tokens_details": {"reasoning_tokens": 0},
        "total_tokens": total_tokens
    })
}

pub fn encode_sse_event(event: &Value) -> CatalystResult<Vec<u8>> {
    let kind = event
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| protocol_error("Generated Responses event has no type."))?;
    let data = serde_json::to_string(event)
        .map_err(|_| protocol_error("Generated Responses event could not be encoded."))?;
    Ok(format!("event: {kind}\ndata: {data}\n\n").into_bytes())
}

fn item_id(response_id: &str, kind: &str, index: usize) -> String {
    format!("{response_id}_{kind}_{index}")
}

pub fn protocol_error(message: &str) -> CatalystError {
    CatalystError::new(
        ADAPTER_PROTOCOL_INVALID,
        message,
        Some("Retry the turn; switch models if the provider response remains invalid.".to_string()),
    )
}

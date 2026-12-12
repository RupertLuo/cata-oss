use crate::MAX_CONTENT_BLOCK_BYTES;
use crate::MAX_SSE_FRAME_BYTES;
use crate::reasoning_envelope::ReasoningEnvelopeCodec;
use crate::response::encode_sse_event;
use crate::response::function_call_arguments_delta;
use crate::response::message_item;
use crate::response::output_item_added;
use crate::response::output_item_done;
use crate::response::output_text_delta;
use crate::response::protocol_error;
use crate::response::provider_tool_item;
use crate::response::reasoning_item;
use crate::response::reasoning_text_delta;
use crate::response::response_completed;
use crate::response::response_created;
use crate::response::response_failed;
use crate::response::response_incomplete;
use crate::tool_names::ToolNameCodec;
use crate::types::AnthropicContentBlock;
use crate::types::AnthropicContentDelta;
use crate::types::AnthropicRole;
use crate::types::AnthropicSseEvent;
use crate::types::AnthropicUsage;
use crate::types::StopReason;
use catalyst_provider_core::error::ADAPTER_STREAM_INCOMPLETE;
use catalyst_provider_core::error::CatalystError;
use catalyst_provider_core::error::CatalystResult;
use serde_json::Value;
use std::collections::BTreeMap;
use std::collections::BTreeSet;

#[derive(Clone, Debug)]
enum BlockState {
    Text {
        text: String,
    },
    Thinking {
        thinking: String,
        signature: String,
    },
    Tool {
        id: String,
        name: String,
        input_json: String,
        received_delta: bool,
    },
    Refusal,
}

#[derive(Clone, Debug)]
pub struct AnthropicStreamDecoder {
    tool_names: ToolNameCodec,
    reasoning_codec: ReasoningEnvelopeCodec,
    buffer: Vec<u8>,
    response_id: Option<String>,
    usage: AnthropicUsage,
    blocks: BTreeMap<usize, BlockState>,
    closed_blocks: BTreeSet<usize>,
    call_ids: BTreeSet<String>,
    next_block_index: usize,
    stop_reason: Option<StopReason>,
    tool_count: usize,
    pending_created: Option<Value>,
    refusal_seen: bool,
    terminal: bool,
    saw_done: bool,
    emitted_semantic_output: bool,
}

impl AnthropicStreamDecoder {
    pub fn new(tool_names: ToolNameCodec, reasoning_codec: ReasoningEnvelopeCodec) -> Self {
        Self {
            tool_names,
            reasoning_codec,
            buffer: Vec::new(),
            response_id: None,
            usage: AnthropicUsage::default(),
            blocks: BTreeMap::new(),
            closed_blocks: BTreeSet::new(),
            call_ids: BTreeSet::new(),
            next_block_index: 0,
            stop_reason: None,
            tool_count: 0,
            pending_created: None,
            refusal_seen: false,
            terminal: false,
            saw_done: false,
            emitted_semantic_output: false,
        }
    }

    pub fn push(&mut self, bytes: &[u8]) -> CatalystResult<Vec<Vec<u8>>> {
        self.buffer.extend_from_slice(bytes);
        let mut output = Vec::new();
        while let Some(frame) = take_frame(&mut self.buffer) {
            if frame.len() > MAX_SSE_FRAME_BYTES {
                return Err(protocol_error(
                    "Provider stream frame exceeds the local size limit.",
                ));
            }
            if frame.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            let Some((event_name, data)) = parse_sse_frame(&frame)? else {
                continue;
            };
            if data == "[DONE]" {
                if event_name.is_some() || !self.terminal || self.saw_done {
                    return Err(protocol_error(
                        "Provider emitted an invalid stream terminator.",
                    ));
                }
                self.saw_done = true;
                continue;
            }
            let event: AnthropicSseEvent = serde_json::from_str(&data)
                .map_err(|_| protocol_error("Provider returned an invalid stream event."))?;
            let json_type = event_type(&event);
            if let Some(event_name) = event_name
                && event_name != json_type
            {
                return Err(protocol_error(
                    "Provider stream event name does not match its data.",
                ));
            }
            let events = self.handle_event(event)?;
            if !events.is_empty() {
                if let Some(created) = self.pending_created.take() {
                    output.push(encode_sse_event(&created)?);
                }
                self.emitted_semantic_output = true;
            }
            for event in events {
                output.push(encode_sse_event(&event)?);
            }
        }
        if self.buffer.len() > MAX_SSE_FRAME_BYTES {
            return Err(protocol_error(
                "Provider stream frame exceeds the local size limit.",
            ));
        }
        Ok(output)
    }

    pub fn finish(&self) -> CatalystResult<()> {
        if !self.buffer.iter().all(u8::is_ascii_whitespace) || !self.terminal {
            return Err(CatalystError::new(
                ADAPTER_STREAM_INCOMPLETE,
                "Provider stream ended before a terminal message event.",
                Some("Retry the turn; non-stream fallback may be used automatically.".to_string()),
            ));
        }
        Ok(())
    }

    pub fn emitted_semantic_event(&self) -> bool {
        self.emitted_semantic_output
    }

    pub fn emitted_semantic_output(&self) -> bool {
        self.emitted_semantic_output
    }

    pub fn is_terminal(&self) -> bool {
        self.terminal
    }

    fn handle_event(&mut self, event: AnthropicSseEvent) -> CatalystResult<Vec<Value>> {
        if self.terminal {
            return Err(protocol_error(
                "Provider emitted data after a terminal event.",
            ));
        }
        match event {
            AnthropicSseEvent::MessageStart { message } => {
                if self.response_id.is_some()
                    || message.r#type != "message"
                    || message.role != AnthropicRole::Assistant
                    || !message.content.is_empty()
                    || message.stop_reason.is_some()
                {
                    return Err(protocol_error("Provider message_start event is invalid."));
                }
                self.usage = message.usage;
                self.response_id = Some(message.id.clone());
                self.pending_created = Some(response_created(&message.id));
                Ok(Vec::new())
            }
            AnthropicSseEvent::ContentBlockStart {
                index,
                content_block,
            } => self.start_block(index, content_block),
            AnthropicSseEvent::ContentBlockDelta { index, delta } => self.delta_block(index, delta),
            AnthropicSseEvent::ContentBlockStop { index } => self.stop_block(index),
            AnthropicSseEvent::MessageDelta { delta, usage } => {
                self.require_started()?;
                if !self.blocks.is_empty() || self.stop_reason.is_some() {
                    return Err(protocol_error(
                        "Provider message_delta event is out of order.",
                    ));
                }
                let stop_reason = delta.stop_reason.ok_or_else(|| {
                    protocol_error("Provider message_delta is missing a stop reason.")
                })?;
                self.stop_reason = Some(stop_reason);
                self.usage.output_tokens = usage.output_tokens;
                if usage.input_tokens != 0 {
                    self.usage.input_tokens = usage.input_tokens;
                }
                if usage.cache_creation_input_tokens.is_some() {
                    self.usage.cache_creation_input_tokens = usage.cache_creation_input_tokens;
                }
                if usage.cache_read_input_tokens.is_some() {
                    self.usage.cache_read_input_tokens = usage.cache_read_input_tokens;
                }
                Ok(Vec::new())
            }
            AnthropicSseEvent::MessageStop => {
                let response_id = self.require_started()?.to_string();
                if !self.blocks.is_empty() {
                    return Err(protocol_error(
                        "Provider stopped with unfinished content blocks.",
                    ));
                }
                let stop_reason = self
                    .stop_reason
                    .clone()
                    .ok_or_else(|| protocol_error("Provider stopped without a stop reason."))?;
                if (stop_reason == StopReason::ToolUse) != (self.tool_count > 0) {
                    return Err(protocol_error(
                        "Provider stop reason does not match its tool calls.",
                    ));
                }
                if self.refusal_seen && stop_reason != StopReason::Refusal {
                    return Err(protocol_error(
                        "Provider refusal content does not match its stop reason.",
                    ));
                }
                self.terminal = true;
                Ok(vec![match stop_reason {
                    StopReason::EndTurn | StopReason::StopSequence => {
                        response_completed(&response_id, &self.usage, true)
                    }
                    StopReason::ToolUse => response_completed(&response_id, &self.usage, false),
                    StopReason::MaxTokens => response_incomplete(&response_id, &self.usage),
                    StopReason::Refusal => response_failed(
                        Some(&response_id),
                        "provider_refusal",
                        "The model provider refused the request.",
                    ),
                }])
            }
            AnthropicSseEvent::Ping => Ok(Vec::new()),
            AnthropicSseEvent::Error { error } => {
                self.terminal = true;
                Ok(vec![response_failed(
                    self.response_id.as_deref(),
                    &sanitize_provider_code(&error.r#type),
                    "The model provider returned an upstream error.",
                )])
            }
        }
    }

    fn start_block(
        &mut self,
        index: usize,
        block: AnthropicContentBlock,
    ) -> CatalystResult<Vec<Value>> {
        let response_id = self.require_started()?.to_string();
        if self.stop_reason.is_some()
            || index != self.next_block_index
            || self.blocks.contains_key(&index)
            || self.closed_blocks.contains(&index)
        {
            return Err(protocol_error(
                "Provider content block start is out of order.",
            ));
        }
        self.next_block_index += 1;
        let mut events = Vec::new();
        match block {
            AnthropicContentBlock::Text { text } => {
                ensure_block_size(text.len())?;
                let id = stream_item_id(&response_id, "message", index);
                events.push(output_item_added(message_item(&id, text.clone())));
                if !text.is_empty() {
                    events.push(output_text_delta(&text));
                }
                self.blocks.insert(index, BlockState::Text { text });
            }
            AnthropicContentBlock::Thinking {
                thinking,
                signature,
            } => {
                ensure_block_size(thinking.len())?;
                let signature = signature.unwrap_or_default();
                ensure_block_size(signature.len())?;
                let id = stream_item_id(&response_id, "reasoning", index);
                events.push(output_item_added(reasoning_item(
                    &id,
                    &thinking,
                    (!signature.is_empty()).then_some(signature.as_str()),
                    &self.reasoning_codec,
                )?));
                if !thinking.is_empty() {
                    events.push(reasoning_text_delta(&thinking));
                }
                self.blocks.insert(
                    index,
                    BlockState::Thinking {
                        thinking,
                        signature,
                    },
                );
            }
            AnthropicContentBlock::ToolUse { id, name, input } => {
                let Some(object) = input.as_object() else {
                    return Err(protocol_error(
                        "Provider tool block input must be an object.",
                    ));
                };
                let input_json = if object.is_empty() {
                    "{}".to_string()
                } else {
                    serde_json::to_string(&input)
                        .map_err(|_| protocol_error("Provider tool input could not be encoded."))?
                };
                ensure_block_size(input_json.len())?;
                self.blocks.insert(
                    index,
                    BlockState::Tool {
                        id,
                        name,
                        input_json,
                        received_delta: false,
                    },
                );
            }
            AnthropicContentBlock::ToolResult { .. } => {
                return Err(protocol_error(
                    "Provider emitted an assistant tool_result block.",
                ));
            }
            AnthropicContentBlock::Refusal { refusal } => {
                ensure_block_size(refusal.len())?;
                self.blocks.insert(index, BlockState::Refusal);
            }
            AnthropicContentBlock::Image { .. } => {
                return Err(protocol_error(
                    "Provider emitted unsupported assistant content.",
                ));
            }
        }
        Ok(events)
    }

    fn delta_block(
        &mut self,
        index: usize,
        delta: AnthropicContentDelta,
    ) -> CatalystResult<Vec<Value>> {
        let response_id = self.require_started()?.to_string();
        let Some(block) = self.blocks.get_mut(&index) else {
            return Err(protocol_error(
                "Provider delta references an inactive block.",
            ));
        };
        match (block, delta) {
            (BlockState::Text { text }, AnthropicContentDelta::TextDelta { text: delta }) => {
                append_bounded(text, &delta)?;
                Ok(vec![output_text_delta(&delta)])
            }
            (
                BlockState::Thinking { thinking, .. },
                AnthropicContentDelta::ThinkingDelta { thinking: delta },
            ) => {
                append_bounded(thinking, &delta)?;
                Ok(vec![reasoning_text_delta(&delta)])
            }
            (
                BlockState::Thinking { signature, .. },
                AnthropicContentDelta::SignatureDelta { signature: delta },
            ) => {
                append_bounded(signature, &delta)?;
                Ok(Vec::new())
            }
            (
                BlockState::Tool {
                    id,
                    input_json,
                    received_delta,
                    ..
                },
                AnthropicContentDelta::InputJsonDelta { partial_json },
            ) => {
                if !*received_delta {
                    input_json.clear();
                    *received_delta = true;
                }
                append_bounded(input_json, &partial_json)?;
                Ok(vec![function_call_arguments_delta(
                    &stream_item_id(&response_id, "function_call", index),
                    id,
                    &partial_json,
                )])
            }
            _ => Err(protocol_error(
                "Provider delta type does not match its block.",
            )),
        }
    }

    fn stop_block(&mut self, index: usize) -> CatalystResult<Vec<Value>> {
        let response_id = self.require_started()?.to_string();
        let Some(block) = self.blocks.remove(&index) else {
            return Err(protocol_error(
                "Provider stopped an inactive content block.",
            ));
        };
        if !self.closed_blocks.insert(index) {
            return Err(protocol_error("Provider stopped a content block twice."));
        }
        let item = match block {
            BlockState::Text { text } => {
                message_item(&stream_item_id(&response_id, "message", index), text)
            }
            BlockState::Thinking {
                thinking,
                signature,
            } => reasoning_item(
                &stream_item_id(&response_id, "reasoning", index),
                &thinking,
                (!signature.is_empty()).then_some(signature.as_str()),
                &self.reasoning_codec,
            )?,
            BlockState::Tool {
                id,
                name,
                input_json,
                ..
            } => {
                if id.is_empty() || !self.call_ids.insert(id.clone()) {
                    return Err(protocol_error(
                        "Provider returned an empty or duplicate tool call id.",
                    ));
                }
                let input: Value = serde_json::from_str(&input_json)
                    .map_err(|_| protocol_error("Provider tool arguments are invalid JSON."))?;
                self.tool_count += 1;
                let item = provider_tool_item(&id, &name, &input, &self.tool_names)?;
                return Ok(vec![
                    output_item_added(item.clone()),
                    output_item_done(item),
                ]);
            }
            BlockState::Refusal => {
                self.refusal_seen = true;
                return Ok(Vec::new());
            }
        };
        Ok(vec![output_item_done(item)])
    }

    fn require_started(&self) -> CatalystResult<&str> {
        self.response_id
            .as_deref()
            .ok_or_else(|| protocol_error("Provider emitted content before message_start."))
    }
}

fn ensure_block_size(size: usize) -> CatalystResult<()> {
    if size > MAX_CONTENT_BLOCK_BYTES {
        Err(protocol_error(
            "Provider content block exceeds the local size limit.",
        ))
    } else {
        Ok(())
    }
}

fn append_bounded(target: &mut String, delta: &str) -> CatalystResult<()> {
    ensure_block_size(target.len().saturating_add(delta.len()))?;
    target.push_str(delta);
    Ok(())
}

fn take_frame(buffer: &mut Vec<u8>) -> Option<Vec<u8>> {
    let lf = buffer.windows(2).position(|window| window == b"\n\n");
    let crlf = buffer.windows(4).position(|window| window == b"\r\n\r\n");
    let (position, delimiter_len) = match (lf, crlf) {
        (Some(lf), Some(crlf)) if lf <= crlf => (lf, 2),
        (Some(_), Some(crlf)) => (crlf, 4),
        (Some(lf), None) => (lf, 2),
        (None, Some(crlf)) => (crlf, 4),
        (None, None) => return None,
    };
    let frame = buffer[..position].to_vec();
    buffer.drain(..position + delimiter_len);
    Some(frame)
}

fn parse_sse_frame(frame: &[u8]) -> CatalystResult<Option<(Option<String>, String)>> {
    let frame = std::str::from_utf8(frame)
        .map_err(|_| protocol_error("Provider stream contains invalid UTF-8."))?;
    let mut event = None;
    let mut data = Vec::new();
    for raw_line in frame.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() || line.starts_with(':') {
            continue;
        }
        if let Some(value) = line.strip_prefix("event:") {
            event = Some(value.trim_start().to_string());
        } else if let Some(value) = line.strip_prefix("data:") {
            data.push(value.trim_start());
        } else if line.starts_with("id:") || line.starts_with("retry:") {
            continue;
        } else {
            return Err(protocol_error(
                "Provider stream contains an unknown SSE field.",
            ));
        }
    }
    if data.is_empty() {
        return Ok(None);
    }
    Ok(Some((event, data.join("\n"))))
}

fn event_type(event: &AnthropicSseEvent) -> &'static str {
    match event {
        AnthropicSseEvent::MessageStart { .. } => "message_start",
        AnthropicSseEvent::ContentBlockStart { .. } => "content_block_start",
        AnthropicSseEvent::ContentBlockDelta { .. } => "content_block_delta",
        AnthropicSseEvent::ContentBlockStop { .. } => "content_block_stop",
        AnthropicSseEvent::MessageDelta { .. } => "message_delta",
        AnthropicSseEvent::MessageStop => "message_stop",
        AnthropicSseEvent::Ping => "ping",
        AnthropicSseEvent::Error { .. } => "error",
    }
}

fn stream_item_id(response_id: &str, kind: &str, index: usize) -> String {
    format!("{response_id}_{kind}_{index}")
}

fn sanitize_provider_code(code: &str) -> String {
    let code = code
        .chars()
        .filter(|character| character.is_ascii_alphanumeric() || *character == '_')
        .take(64)
        .collect::<String>();
    if code.is_empty() {
        "provider_error".to_string()
    } else {
        code
    }
}

use crate::reasoning_envelope::ReasoningEnvelopeCodec;
use crate::response::build_output_items;
use crate::response::encode_sse_event;
use crate::response::output_item_added;
use crate::response::output_item_done;
use crate::response::protocol_error;
use crate::response::response_completed;
use crate::response::response_created;
use crate::response::response_failed;
use crate::response::response_incomplete;
use crate::tool_names::ToolNameCodec;
use crate::types::AnthropicResponse;
use crate::types::AnthropicRole;
use crate::types::StopReason;
use catalyst_provider_core::error::CatalystResult;

pub fn convert_non_stream_response(
    response: AnthropicResponse,
    tool_names: &ToolNameCodec,
    reasoning_codec: &ReasoningEnvelopeCodec,
) -> CatalystResult<Vec<u8>> {
    if response.r#type != "message" || response.role != AnthropicRole::Assistant {
        return Err(protocol_error(
            "Provider returned an invalid message response.",
        ));
    }
    let stop_reason = response
        .stop_reason
        .as_ref()
        .ok_or_else(|| protocol_error("Provider response is missing a stop reason."))?;
    if *stop_reason == StopReason::Refusal {
        if response.content.iter().any(|block| {
            matches!(
                block,
                crate::types::AnthropicContentBlock::ToolUse { .. }
                    | crate::types::AnthropicContentBlock::ToolResult { .. }
                    | crate::types::AnthropicContentBlock::Image { .. }
            )
        }) {
            return Err(protocol_error(
                "Provider refusal contained incompatible content.",
            ));
        }
        let events = [
            response_created(&response.id),
            response_failed(
                Some(&response.id),
                "provider_refusal",
                "The model provider refused the request.",
            ),
        ];
        let mut encoded = Vec::new();
        for event in events {
            encoded.extend(encode_sse_event(&event)?);
        }
        return Ok(encoded);
    }
    let output = build_output_items(&response.id, &response.content, tool_names, reasoning_codec)?;
    if (*stop_reason == StopReason::ToolUse) != (output.tool_count > 0) {
        return Err(protocol_error(
            "Provider stop reason does not match the returned tool calls.",
        ));
    }

    let mut events = vec![response_created(&response.id)];
    for item in output.items {
        events.push(output_item_added(item.clone()));
        events.push(output_item_done(item));
    }
    match stop_reason {
        StopReason::EndTurn | StopReason::StopSequence => {
            events.push(response_completed(&response.id, &response.usage, true));
        }
        StopReason::ToolUse => {
            events.push(response_completed(&response.id, &response.usage, false));
        }
        StopReason::MaxTokens => {
            events.push(response_incomplete(&response.id, &response.usage));
        }
        StopReason::Refusal => unreachable!("refusal returned before output conversion"),
    }

    let mut encoded = Vec::new();
    for event in events {
        encoded.extend(encode_sse_event(&event)?);
    }
    Ok(encoded)
}

//! Ordered request normalization and final body-size validation for Qwen Responses.

use super::image_request_adapter::compress_images_for_qwen;
use super::image_request_adapter::normalize_function_output_images;
use super::image_request_adapter::validate_image;
use super::request_validation::object;
use super::request_validation::reject_if_non_null;
use super::request_validation::reject_unknown;
use super::request_validation::strip_false_or_reject_true;
use super::request_validation::strip_object_or_null;
use super::request_validation::unsupported;
use super::request_validation::validate_optional_string;
use super::tool_alias_codec::QwenFunctionAliases;
use super::tool_alias_codec::normalize_namespaced_function_call;
use super::tool_alias_codec::normalize_tools;
use catalyst_provider_core::error::CatalystResult;
use catalyst_provider_core::provider_registry::ModelSpec;
use serde_json::Map;
use serde_json::Value;

const TOP_LEVEL_FIELDS: &[&str] = &[
    "model",
    "input",
    "instructions",
    "stream",
    "tools",
    "tool_choice",
    "temperature",
    "top_p",
    "enable_thinking",
    "reasoning",
    "background",
    "parallel_tool_calls",
    "store",
    "include",
    "service_tier",
    "prompt_cache_key",
    "text",
    "client_metadata",
    "previous_response_id",
    "conversation",
    "metadata",
    "max_output_tokens",
    "truncation",
    "user",
    "safety_identifier",
];

#[cfg(test)]
pub(crate) fn normalize_request(value: Value, model: &ModelSpec) -> CatalystResult<Value> {
    normalize_request_with_aliases(value, model).map(|(request, _aliases)| request)
}

pub(super) fn normalize_request_with_aliases(
    value: Value,
    model: &ModelSpec,
) -> CatalystResult<(Value, QwenFunctionAliases)> {
    let mut root = object(value, "request")?;
    reject_unknown(&root, TOP_LEVEL_FIELDS, "")?;
    match root.get("model").and_then(Value::as_str) {
        Some(id) if id == model.id.as_str() => {}
        _ => return Err(unsupported("model", "must select the routed product model")),
    }
    if !root.contains_key("input") {
        return Err(unsupported("input", "is required"));
    }
    normalize_input(root.get_mut("input").expect("checked above"), "input")?;
    if root.get("stream") != Some(&Value::Bool(true)) {
        return Err(unsupported("stream", "must be true"));
    }

    // `previous_response_id` is forwarded, not rejected: DashScope resolves the conversation from
    // it — measured, including tool calls and images — and refusing it was what forced every turn
    // to re-send the whole history as base64.
    validate_optional_string(&root, "previous_response_id")?;
    for field in [
        "conversation",
        "metadata",
        "max_output_tokens",
        "truncation",
        "user",
        "safety_identifier",
        "service_tier",
    ] {
        reject_if_non_null(&root, field)?;
        root.remove(field);
    }
    strip_false_or_reject_true(&mut root, "background")?;
    strip_false_or_reject_true(&mut root, "store")?;
    // `prompt_cache_key` is passed through rather than stripped: Codex sets it to the thread id as
    // a cache-affinity hint, and DashScope accepts it (measured — a request carrying one returns
    // 200 and caches normally). Removing it discarded Codex's own hit-rate optimisation for a
    // provider that never objected to it.
    validate_optional_string(&root, "prompt_cache_key")?;
    strip_object_or_null(&mut root, "client_metadata")?;
    normalize_include(&mut root)?;
    normalize_text(&mut root)?;
    normalize_reasoning(&mut root)?;
    normalize_sampling(&root)?;
    let aliases = normalize_tools(&mut root)?;
    validate_optional_string(&root, "instructions")?;

    root.insert(
        "model".to_string(),
        Value::String(model.upstream_model_id.clone()),
    );
    let body = Value::Object(root);
    // Last, on the finished body: image re-encoding above is the only thing that shrinks it, and
    // measuring anything earlier would measure a request we are not going to send.
    reject_oversized_body(&body)?;
    Ok((body, aliases))
}

fn normalize_sampling(root: &Map<String, Value>) -> CatalystResult<()> {
    if root.contains_key("temperature") && root.contains_key("top_p") {
        return Err(unsupported("temperature/top_p", "cannot both be specified"));
    }
    if let Some(value) = root.get("temperature") {
        let number = value
            .as_f64()
            .filter(|number| (0.0..2.0).contains(number))
            .ok_or_else(|| unsupported("temperature", "must be in the range [0, 2)"))?;
        let _ = number;
    }
    if let Some(value) = root.get("top_p") {
        value
            .as_f64()
            .filter(|number| *number > 0.0 && *number <= 1.0)
            .ok_or_else(|| unsupported("top_p", "must be in the range (0, 1]"))?;
    }
    Ok(())
}

fn normalize_reasoning(root: &mut Map<String, Value>) -> CatalystResult<()> {
    let effort = if let Some(value) = root.get_mut("reasoning") {
        let reasoning = value
            .as_object_mut()
            .ok_or_else(|| unsupported("reasoning", "must be an object"))?;
        reject_unknown(reasoning, &["effort", "summary", "context"], "reasoning")?;
        for field in ["summary", "context"] {
            if reasoning.get(field).is_some_and(|value| !value.is_null()) {
                return Err(unsupported(
                    &format!("reasoning.{field}"),
                    "is not supported",
                ));
            }
            reasoning.remove(field);
        }
        let effort = reasoning.get("effort").and_then(Value::as_str);
        if !matches!(
            effort,
            None | Some("none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max")
        ) {
            return Err(unsupported("reasoning.effort", "has an unsupported value"));
        }
        effort.map(str::to_string)
    } else {
        None
    };
    if let Some(value) = root.get("enable_thinking") {
        let enabled = value
            .as_bool()
            .ok_or_else(|| unsupported("enable_thinking", "must be a boolean"))?;
        if (!enabled && effort.as_deref() != Some("none"))
            || (enabled && effort.as_deref() == Some("none"))
        {
            return Err(unsupported(
                "enable_thinking",
                "conflicts with reasoning.effort",
            ));
        }
    }
    Ok(())
}

fn normalize_include(root: &mut Map<String, Value>) -> CatalystResult<()> {
    if let Some(value) = root.remove("include")
        && !value.is_null()
        && value != Value::Array(vec![Value::String("reasoning.encrypted_content".into())])
    {
        return Err(unsupported("include", "contains an unsupported item"));
    }
    Ok(())
}

fn normalize_text(root: &mut Map<String, Value>) -> CatalystResult<()> {
    if let Some(value) = root.remove("text") {
        if value.is_null() {
            return Ok(());
        }
        let text = value
            .as_object()
            .ok_or_else(|| unsupported("text", "must be an object"))?;
        if let Some(field) = text.keys().next() {
            return Err(unsupported(&format!("text.{field}"), "is not supported"));
        }
    }
    Ok(())
}

fn normalize_input(value: &mut Value, path: &str) -> CatalystResult<()> {
    if value.is_string() {
        return Ok(());
    }
    let items = value
        .as_array_mut()
        .ok_or_else(|| unsupported(path, "must be a string or array"))?;
    let original = std::mem::take(items);
    for (index, mut item) in original.into_iter().enumerate() {
        let item_type = item
            .as_object()
            .and_then(|item| item.get("type"))
            .and_then(Value::as_str);
        if matches!(item_type, Some("tool_search_call" | "tool_search_output")) {
            tracing::warn!(
                item_type,
                "omitting Codex tool-search history that Qwen Responses cannot consume"
            );
            continue;
        }
        normalize_namespaced_function_call(&mut item, &format!("{path}[{index}]"))?;
        validate_input_item(&item, &format!("{path}[{index}]"))?;
        let images = normalize_function_output_images(&mut item, &format!("{path}[{index}]"))?;
        items.push(item);
        if !images.is_empty() {
            items.push(serde_json::json!({
                "type": "message",
                "role": "user",
                "content": images,
            }));
        }
    }
    compress_images_for_qwen(items);
    Ok(())
}

/// Reject a request that DashScope will refuse anyway, before it is sent.
///
/// The alternative — shrinking history until it fits — is what the removed image budget did, and it
/// costs the prefix cache on every following turn to buy one request. Failing here keeps history
/// intact and tells the user which thread is too large, so the next turn of a smaller thread still
/// caches. `BadRequest.TooLarge` carries no hint about what to do about it.
fn reject_oversized_body(body: &Value) -> CatalystResult<()> {
    let Ok(encoded) = serde_json::to_vec(body) else {
        return Ok(());
    };
    if encoded.len() > crate::qwen::QWEN_MAX_REQUEST_BODY_BYTES {
        return Err(unsupported(
            "input",
            "exceeds the provider's request body limit; start a new conversation or attach fewer images",
        ));
    }
    Ok(())
}

fn validate_input_item(value: &Value, path: &str) -> CatalystResult<()> {
    let item = value
        .as_object()
        .ok_or_else(|| unsupported(path, "must be an object"))?;
    match item
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("message")
    {
        "message" => {
            reject_unknown(item, &["type", "role", "content", "status", "id"], path)?;
            if !matches!(
                item.get("role").and_then(Value::as_str),
                Some("user" | "assistant" | "system" | "developer")
            ) {
                return Err(unsupported(
                    &format!("{path}.role"),
                    "has an unsupported value",
                ));
            }
            validate_content(
                item.get("content")
                    .ok_or_else(|| unsupported(&format!("{path}.content"), "is required"))?,
                &format!("{path}.content"),
            )
        }
        "function_call" => {
            reject_unknown(
                item,
                &["type", "name", "call_id", "arguments", "id", "status"],
                path,
            )?;
            for field in ["name", "call_id", "arguments"] {
                if !item.get(field).is_some_and(Value::is_string) {
                    return Err(unsupported(&format!("{path}.{field}"), "must be a string"));
                }
            }
            Ok(())
        }
        "function_call_output" => {
            reject_unknown(item, &["type", "call_id", "output", "id", "status"], path)?;
            if !item.get("call_id").is_some_and(Value::is_string) {
                return Err(unsupported(&format!("{path}.call_id"), "must be a string"));
            }
            validate_tool_output(
                item.get("output")
                    .ok_or_else(|| unsupported(&format!("{path}.output"), "is required"))?,
                &format!("{path}.output"),
            )
        }
        "reasoning" => {
            reject_unknown(
                item,
                &[
                    "type",
                    "id",
                    "summary",
                    "content",
                    "encrypted_content",
                    "status",
                ],
                path,
            )?;
            Ok(())
        }
        unsupported_type => Err(unsupported(
            &format!("{path}.type"),
            match unsupported_type {
                "input_file" | "file" => "file input is not supported",
                "input_audio" | "audio" => "audio input is not supported",
                "input_video" | "video" => "video input is not supported",
                _ => "has an unsupported item type",
            },
        )),
    }
}

fn validate_content(value: &Value, path: &str) -> CatalystResult<()> {
    if value.is_string() {
        return Ok(());
    }
    let content = value
        .as_array()
        .ok_or_else(|| unsupported(path, "must be a string or array"))?;
    for (index, part) in content.iter().enumerate() {
        let part_path = format!("{path}[{index}]");
        let part = part
            .as_object()
            .ok_or_else(|| unsupported(&part_path, "must be an object"))?;
        match part.get("type").and_then(Value::as_str) {
            Some("input_text" | "output_text") => {
                reject_unknown(
                    part,
                    &["type", "text", "annotations", "logprobs"],
                    &part_path,
                )?;
                if !part.get("text").is_some_and(Value::is_string) {
                    return Err(unsupported(
                        &format!("{part_path}.text"),
                        "must be a string",
                    ));
                }
            }
            Some("input_image") => {
                reject_unknown(part, &["type", "image_url", "detail"], &part_path)?;
                let image = part
                    .get("image_url")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        unsupported(&format!("{part_path}.image_url"), "must be a string")
                    })?;
                validate_image(image, &format!("{part_path}.image_url"))?;
            }
            Some("input_file") => {
                return Err(unsupported(
                    &format!("{part_path}.type"),
                    "file input is not supported",
                ));
            }
            Some(_) | None => {
                return Err(unsupported(
                    &format!("{part_path}.type"),
                    "has an unsupported content type",
                ));
            }
        }
    }
    Ok(())
}

fn validate_tool_output(value: &Value, path: &str) -> CatalystResult<()> {
    if value.is_string() {
        return Ok(());
    }
    validate_content(value, path)
}

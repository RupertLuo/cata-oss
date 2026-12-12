//! Flatten namespaced request tools and restore their identities in response events.

use super::request_validation::reject_unknown;
use super::request_validation::strip_false_or_reject_true;
use super::request_validation::unsupported;
use crate::direct_responses::DirectFunctionTarget;
use catalyst_provider_core::error::CatalystResult;
use serde_json::Map;
use serde_json::Value;
use sha2::Digest;
use sha2::Sha256;
use std::collections::BTreeMap;
use std::collections::BTreeSet;

const NAMESPACE_ALIAS_PREFIX: &str = "catalyst_ns_";

pub(super) type QwenFunctionAliases = BTreeMap<String, DirectFunctionTarget>;

pub(super) fn normalize_tools(
    root: &mut Map<String, Value>,
) -> CatalystResult<QwenFunctionAliases> {
    let Some(tools_value) = root.remove("tools") else {
        root.remove("tool_choice");
        root.remove("parallel_tool_calls");
        return Ok(BTreeMap::new());
    };
    let tools = tools_value
        .as_array()
        .ok_or_else(|| unsupported("tools", "must be an array"))?;
    if tools.is_empty() {
        root.remove("tool_choice");
        root.remove("parallel_tool_calls");
        return Ok(BTreeMap::new());
    }
    let mut normalized = Vec::new();
    let mut aliases = BTreeMap::new();
    let mut seen_names = BTreeSet::new();
    let mut dropped_tools = 0usize;
    let mut stripped_extensions = 0usize;
    for (index, tool) in tools.iter().enumerate() {
        let path = format!("tools[{index}]");
        let tool = tool
            .as_object()
            .ok_or_else(|| unsupported(&path, "must be an object"))?;
        match tool.get("type").and_then(Value::as_str) {
            Some("function") => {
                let normalized_tool =
                    normalize_function_tool(tool.clone(), &path, None, &mut stripped_extensions)?;
                insert_unique_tool(&mut normalized, &mut seen_names, normalized_tool, &path)?;
            }
            Some("namespace") => {
                flatten_namespace_tool(
                    tool,
                    &path,
                    &mut normalized,
                    &mut aliases,
                    &mut seen_names,
                    &mut stripped_extensions,
                )?;
            }
            Some("tool_search" | "image_generation" | "web_search" | "custom") => {
                dropped_tools += 1;
            }
            Some(_) | None => {
                return Err(unsupported(
                    &format!("{path}.type"),
                    "has an unsupported tool type",
                ));
            }
        }
    }
    if dropped_tools > 0 {
        tracing::warn!(
            dropped_tools,
            "omitting Codex tool types that Qwen Responses cannot execute"
        );
    }
    if stripped_extensions > 0 {
        tracing::warn!(
            stripped_extensions,
            "omitting OpenAI function extensions that Qwen Responses does not document"
        );
    }
    let tool_count = normalized.len();
    if let Some(choice) = root.get("tool_choice") {
        let choice = choice
            .as_str()
            .ok_or_else(|| unsupported("tool_choice", "named tool choice is not supported"))?;
        if !matches!(choice, "auto" | "none" | "required") {
            return Err(unsupported("tool_choice", "has an unsupported value"));
        }
        if choice == "required" && dropped_tools > 0 {
            return Err(unsupported(
                "tool_choice",
                "required cannot be preserved when unsupported tools are present",
            ));
        }
        if choice == "required" && tool_count != 1 {
            return Err(unsupported(
                "tool_choice",
                "required is supported only with one function",
            ));
        }
    }
    strip_false_or_reject_true(root, "parallel_tool_calls")?;
    if normalized.is_empty() {
        root.remove("tool_choice");
    } else {
        root.insert("tools".to_string(), Value::Array(normalized));
    }
    Ok(aliases)
}

fn flatten_namespace_tool(
    namespace: &Map<String, Value>,
    path: &str,
    normalized: &mut Vec<Value>,
    aliases: &mut QwenFunctionAliases,
    seen_names: &mut BTreeSet<String>,
    stripped_extensions: &mut usize,
) -> CatalystResult<()> {
    reject_unknown(namespace, &["type", "name", "description", "tools"], path)?;
    let namespace_name = required_non_empty_string(namespace, "name", path)?;
    let namespace_description = optional_string(namespace, "description", path)?;
    let tools = namespace
        .get("tools")
        .and_then(Value::as_array)
        .ok_or_else(|| unsupported(&format!("{path}.tools"), "must be an array"))?;
    for (index, tool) in tools.iter().enumerate() {
        let tool_path = format!("{path}.tools[{index}]");
        let tool = tool
            .as_object()
            .ok_or_else(|| unsupported(&tool_path, "must be an object"))?;
        if tool.get("type").and_then(Value::as_str) != Some("function") {
            return Err(unsupported(
                &format!("{tool_path}.type"),
                "must be function",
            ));
        }
        let original_name = required_non_empty_string(tool, "name", &tool_path)?;
        let alias = namespaced_function_alias(namespace_name, original_name);
        let target = DirectFunctionTarget {
            namespace: namespace_name.to_string(),
            name: original_name.to_string(),
        };
        if let Some(existing) = aliases.insert(alias.clone(), target.clone())
            && existing != target
        {
            return Err(unsupported(
                &tool_path,
                "produces a duplicate function alias",
            ));
        }
        let normalized_tool = normalize_function_tool(
            tool.clone(),
            &tool_path,
            Some((&alias, namespace_description)),
            stripped_extensions,
        )?;
        insert_unique_tool(normalized, seen_names, normalized_tool, &tool_path)?;
    }
    Ok(())
}

fn normalize_function_tool(
    mut tool: Map<String, Value>,
    path: &str,
    alias: Option<(&str, Option<&str>)>,
    stripped_extensions_total: &mut usize,
) -> CatalystResult<Value> {
    reject_unknown(
        &tool,
        &[
            "type",
            "name",
            "description",
            "parameters",
            "strict",
            "defer_loading",
            "output_schema",
        ],
        path,
    )?;
    if tool.get("type").and_then(Value::as_str) != Some("function") {
        return Err(unsupported(&format!("{path}.type"), "must be function"));
    }
    required_non_empty_string(&tool, "name", path)?;
    if !tool.get("parameters").is_some_and(Value::is_object) {
        return Err(unsupported(
            &format!("{path}.parameters"),
            "must be an object",
        ));
    }
    let description = optional_string(&tool, "description", path)?.map(str::to_string);
    let stripped_extensions = ["strict", "defer_loading", "output_schema"]
        .into_iter()
        .filter(|field| tool.get(*field).is_some_and(|value| !value.is_null()))
        .count();
    *stripped_extensions_total += stripped_extensions;
    for field in ["strict", "defer_loading", "output_schema"] {
        tool.remove(field);
    }
    if let Some((alias, namespace_description)) = alias {
        tool.insert("name".to_string(), Value::String(alias.to_string()));
        let combined_description = match (namespace_description, description.as_deref()) {
            (Some(namespace), Some(tool_description)) if !namespace.is_empty() => {
                Some(format!("{namespace}\n\n{tool_description}"))
            }
            (Some(namespace), None) if !namespace.is_empty() => Some(namespace.to_string()),
            (_, Some(tool_description)) => Some(tool_description.to_string()),
            _ => None,
        };
        if let Some(description) = combined_description {
            tool.insert("description".to_string(), Value::String(description));
        }
    }
    Ok(Value::Object(tool))
}

fn insert_unique_tool(
    normalized: &mut Vec<Value>,
    seen_names: &mut BTreeSet<String>,
    tool: Value,
    path: &str,
) -> CatalystResult<()> {
    let name = tool["name"]
        .as_str()
        .expect("normalized function has a string name");
    if !seen_names.insert(name.to_string()) {
        return Err(unsupported(path, "duplicates a function name"));
    }
    normalized.push(tool);
    Ok(())
}

fn required_non_empty_string<'a>(
    object: &'a Map<String, Value>,
    field: &str,
    path: &str,
) -> CatalystResult<&'a str> {
    object
        .get(field)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| unsupported(&format!("{path}.{field}"), "must be a non-empty string"))
}

fn optional_string<'a>(
    object: &'a Map<String, Value>,
    field: &str,
    path: &str,
) -> CatalystResult<Option<&'a str>> {
    match object.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value)),
        Some(_) => Err(unsupported(&format!("{path}.{field}"), "must be a string")),
    }
}

pub(super) fn namespaced_function_alias(namespace: &str, name: &str) -> String {
    let mut readable = namespace
        .chars()
        .chain(std::iter::once('_'))
        .chain(name.chars())
        .map(|character| {
            if character.is_ascii_alphanumeric() || character == '_' {
                character
            } else {
                '_'
            }
        })
        .take(32)
        .collect::<String>();
    if readable.is_empty() {
        readable.push_str("tool");
    }
    let mut hasher = Sha256::new();
    hasher.update(namespace.as_bytes());
    hasher.update([0]);
    hasher.update(name.as_bytes());
    let digest = hasher.finalize();
    let fingerprint = digest[..8]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    format!("{NAMESPACE_ALIAS_PREFIX}{readable}_{fingerprint}")
}

pub(super) fn restore_function_aliases(event: &mut Value, aliases: &QwenFunctionAliases) {
    if let Some(item) = event.get_mut("item") {
        restore_function_alias(item, aliases);
    }
    if let Some(output) = event
        .get_mut("response")
        .and_then(|response| response.get_mut("output"))
        .and_then(Value::as_array_mut)
    {
        for item in output {
            restore_function_alias(item, aliases);
        }
    }
}

fn restore_function_alias(item: &mut Value, aliases: &QwenFunctionAliases) {
    let Some(item) = item.as_object_mut() else {
        return;
    };
    if item.get("type").and_then(Value::as_str) != Some("function_call") {
        return;
    }
    let Some(target) = item
        .get("name")
        .and_then(Value::as_str)
        .and_then(|alias| aliases.get(alias))
    else {
        return;
    };
    let namespace = target.namespace.clone();
    let name = target.name.clone();
    item.insert("name".to_string(), Value::String(name));
    item.insert("namespace".to_string(), Value::String(namespace));
}

pub(super) fn normalize_namespaced_function_call(
    value: &mut Value,
    path: &str,
) -> CatalystResult<()> {
    let Some(item) = value.as_object_mut() else {
        return Ok(());
    };
    if item.get("type").and_then(Value::as_str) != Some("function_call") {
        return Ok(());
    }
    let Some(namespace_value) = item.remove("namespace") else {
        return Ok(());
    };
    if namespace_value.is_null() {
        return Ok(());
    }
    let namespace = namespace_value
        .as_str()
        .filter(|namespace| !namespace.is_empty())
        .ok_or_else(|| unsupported(&format!("{path}.namespace"), "must be a non-empty string"))?;
    let name = item
        .get("name")
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())
        .ok_or_else(|| unsupported(&format!("{path}.name"), "must be a non-empty string"))?;
    item.insert(
        "name".to_string(),
        Value::String(namespaced_function_alias(namespace, name)),
    );
    Ok(())
}

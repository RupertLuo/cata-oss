use crate::MAX_IMAGES_PER_REQUEST;
use crate::image::parse_base64_image_data_url;
use crate::policy::AnthropicProviderPolicy;
use crate::reasoning_envelope::ReasoningEnvelopeCodec;
use crate::responses_types::ResponsesContentItem;
use crate::responses_types::ResponsesInputItem;
use crate::responses_types::ResponsesNamespaceTool;
use crate::responses_types::ResponsesReasoningContent;
use crate::responses_types::ResponsesRequest;
use crate::responses_types::ResponsesTool;
use crate::responses_types::ResponsesToolOutput;
use crate::responses_types::ResponsesToolOutputItem;
use crate::tool_names::ToolIdentity;
use crate::tool_names::ToolNameCodec;
use crate::types::AnthropicContentBlock;
use crate::types::AnthropicMessage;
use crate::types::AnthropicRequest;
use crate::types::AnthropicRole;
use crate::types::AnthropicTool;
use crate::types::AnthropicToolChoice;
use crate::types::AnthropicToolResultBlock;
use crate::types::AnthropicToolResultContent;
use catalyst_provider_core::error::ADAPTER_CONTENT_UNSUPPORTED;
use catalyst_provider_core::error::ADAPTER_REQUEST_INVALID;
use catalyst_provider_core::error::ADAPTER_TOOL_INVALID;
use catalyst_provider_core::error::CatalystError;
use catalyst_provider_core::error::CatalystResult;
use catalyst_provider_core::provider_registry::ModelSpec;
use codex_protocol::openai_models::ReasoningEffort;
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ToolSource {
    TopLevel,
    SearchOutput,
}

#[derive(Clone, Debug)]
pub struct ConvertedRequest {
    pub body: AnthropicRequest,
    pub tool_names: ToolNameCodec,
}

pub fn convert_request(
    request: ResponsesRequest,
    model: &ModelSpec,
    policy: &dyn AnthropicProviderPolicy,
    reasoning_codec: &ReasoningEnvelopeCodec,
) -> CatalystResult<ConvertedRequest> {
    validate_top_level(&request)?;
    let response_format_instructions = convert_response_format_instructions(request.text.as_ref())?;
    if request.model != model.id.as_str()
        || model.upstream_model_id.trim().is_empty()
        || model.capabilities.max_output_tokens == 0
    {
        return Err(request_error("Adapter route metadata is invalid."));
    }
    let effort = validate_reasoning_controls(request.reasoning.as_ref())?;
    let reasoning = policy.reasoning_config(model, effort)?;
    let mut tool_names = ToolNameCodec::default();
    let mut tools = convert_tools(
        request.tools.as_deref().unwrap_or_default(),
        ToolSource::TopLevel,
        model.capabilities.supports_search_tool,
        &mut tool_names,
    )?;
    let tool_choice = convert_tool_choice(
        &request.tool_choice,
        &mut tool_names,
        reasoning.thinking_enabled(),
        policy,
    )?;
    let history = convert_history(
        request.input,
        &mut tool_names,
        reasoning_codec,
        model,
        policy,
    )?;
    merge_tools(
        &mut tools,
        convert_tools(
            &history.loaded_tools,
            ToolSource::SearchOutput,
            model.capabilities.supports_search_tool,
            &mut tool_names,
        )?,
    )?;
    let ConvertedHistory {
        messages,
        embedded_system,
        loaded_tools: _,
    } = history;
    let system = [
        request.instructions,
        embedded_system,
        response_format_instructions.unwrap_or_default(),
    ]
    .into_iter()
    .filter(|part| !part.trim().is_empty())
    .collect::<Vec<_>>()
    .join("\n\n");

    Ok(ConvertedRequest {
        body: AnthropicRequest {
            model: model.upstream_model_id.clone(),
            max_tokens: model.capabilities.max_output_tokens,
            system: (!system.is_empty()).then_some(system),
            messages,
            tools,
            tool_choice,
            thinking: reasoning.thinking,
            output_config: reasoning.output_config,
            stream: request.stream,
        },
        tool_names,
    })
}

fn validate_top_level(request: &ResponsesRequest) -> CatalystResult<()> {
    if !request.extra.is_empty() {
        return Err(request_error("The Codex request contains unknown fields."));
    }
    if request.store {
        return Err(request_error(
            "Stored provider responses are not supported.",
        ));
    }
    if request.service_tier.is_some() {
        return Err(request_error(
            "The selected model does not support the requested response controls.",
        ));
    }
    if !request.include.is_empty() && request.include.as_slice() != ["reasoning.encrypted_content"]
    {
        return Err(request_error(
            "The requested response include fields are unsupported.",
        ));
    }
    Ok(())
}

#[derive(Deserialize)]
struct ResponsesTextControls {
    #[serde(default)]
    verbosity: Option<Value>,
    #[serde(default)]
    format: Option<ResponsesTextFormat>,
    #[serde(flatten)]
    extra: std::collections::BTreeMap<String, Value>,
}

#[derive(Deserialize)]
struct ResponsesTextFormat {
    #[serde(rename = "type")]
    kind: String,
    strict: bool,
    schema: Value,
    name: String,
    #[serde(flatten)]
    extra: std::collections::BTreeMap<String, Value>,
}

fn convert_response_format_instructions(text: Option<&Value>) -> CatalystResult<Option<String>> {
    let Some(text) = text else {
        return Ok(None);
    };
    let controls: ResponsesTextControls = serde_json::from_value(text.clone())
        .map_err(|_| request_error("The requested response controls are invalid."))?;
    if controls.verbosity.is_some() || !controls.extra.is_empty() {
        return Err(request_error(
            "The selected model does not support the requested response controls.",
        ));
    }
    let Some(format) = controls.format else {
        return Err(request_error(
            "The selected model does not support the requested response controls.",
        ));
    };
    if format.kind != "json_schema"
        || !format.strict
        || format.name.trim().is_empty()
        || !format.extra.is_empty()
        || !format.schema.is_object()
    {
        return Err(request_error(
            "The selected model does not support the requested response controls.",
        ));
    }
    let schema = serde_json::to_string_pretty(&format.schema)
        .map_err(|_| request_error("The requested response schema is invalid."))?;
    Ok(Some(format!(
        "Your final response must contain only valid JSON matching the `{}` schema below. Do not wrap it in Markdown or add explanatory prose.\n\n{}",
        format.name, schema,
    )))
}

fn validate_reasoning_controls(
    reasoning: Option<&crate::responses_types::ResponsesReasoning>,
) -> CatalystResult<Option<ReasoningEffort>> {
    let Some(reasoning) = reasoning else {
        return Ok(None);
    };
    if !reasoning.extra.is_empty() || reasoning.summary.is_some() || reasoning.context.is_some() {
        return Err(request_error(
            "Unsupported reasoning controls were requested.",
        ));
    }
    Ok(reasoning.effort.clone())
}

fn convert_tools(
    tools: &[ResponsesTool],
    source: ToolSource,
    allow_tool_search: bool,
    codec: &mut ToolNameCodec,
) -> CatalystResult<Vec<AnthropicTool>> {
    let mut converted = Vec::new();
    for tool in tools {
        match tool {
            ResponsesTool::Function {
                name,
                description,
                strict,
                defer_loading,
                parameters,
            } => converted.push(convert_function_tool(
                None,
                name,
                description,
                *strict,
                *defer_loading,
                parameters,
                source,
                codec,
            )?),
            ResponsesTool::Namespace {
                name: namespace,
                description: _,
                tools,
            } => {
                for tool in tools {
                    let ResponsesNamespaceTool::Function {
                        name,
                        description,
                        strict,
                        defer_loading,
                        parameters,
                    } = tool
                    else {
                        return Err(content_error("Unsupported namespace tool type."));
                    };
                    converted.push(convert_function_tool(
                        Some(namespace),
                        name,
                        description,
                        *strict,
                        *defer_loading,
                        parameters,
                        source,
                        codec,
                    )?);
                }
            }
            ResponsesTool::Custom {
                name,
                description,
                format,
            } => converted.push(convert_custom_tool(
                name,
                description,
                format,
                source,
                codec,
            )?),
            ResponsesTool::ToolSearch {
                execution,
                description,
                parameters,
            } => {
                if source != ToolSource::TopLevel || !allow_tool_search || execution != "client" {
                    return Err(content_error(
                        "Tool search is not supported by this adapter route.",
                    ));
                }
                validate_schema(parameters, /*root*/ true)?;
                converted.push(AnthropicTool {
                    name: codec.register(ToolIdentity::ToolSearch)?,
                    description: description.to_string(),
                    input_schema: parameters.clone(),
                });
            }
            ResponsesTool::Unsupported => {
                return Err(content_error("Provider-native tools are not supported."));
            }
        }
    }
    Ok(converted)
}

#[allow(clippy::too_many_arguments)]
fn convert_function_tool(
    namespace: Option<&String>,
    name: &str,
    description: &str,
    strict: bool,
    defer_loading: Option<bool>,
    parameters: &Value,
    source: ToolSource,
    codec: &mut ToolNameCodec,
) -> CatalystResult<AnthropicTool> {
    match source {
        ToolSource::TopLevel if defer_loading == Some(true) => {
            return Err(content_error("Deferred tool loading is not supported."));
        }
        ToolSource::SearchOutput if defer_loading != Some(true) => {
            return Err(tool_error(
                "Dynamically loaded tools must be marked for deferred loading.",
            ));
        }
        ToolSource::TopLevel | ToolSource::SearchOutput => {}
    }
    validate_schema(parameters, /*root*/ true)?;
    if strict {
        validate_strict_schema(parameters)?;
    }
    let alias = codec.register(ToolIdentity::Function {
        namespace: namespace.cloned(),
        name: name.to_string(),
    })?;
    Ok(AnthropicTool {
        name: alias,
        description: description.to_string(),
        input_schema: parameters.clone(),
    })
}

fn convert_custom_tool(
    name: &str,
    description: &str,
    format: &Value,
    source: ToolSource,
    codec: &mut ToolNameCodec,
) -> CatalystResult<AnthropicTool> {
    if source != ToolSource::TopLevel {
        return Err(content_error(
            "Dynamically loaded custom tools are not supported.",
        ));
    }
    if !format.is_object() {
        return Err(tool_error("Custom tool format must be an object."));
    }

    let alias = codec.register(ToolIdentity::Custom {
        namespace: None,
        name: name.to_string(),
    })?;
    Ok(AnthropicTool {
        name: alias,
        description: format!(
            "{description}\n\nProvide the custom tool's raw text payload in the `input` field."
        ),
        input_schema: serde_json::json!({
            "type": "object",
            "properties": {"input": {"type": "string"}},
            "required": ["input"],
            "additionalProperties": false
        }),
    })
}

fn validate_schema(value: &Value, root: bool) -> CatalystResult<()> {
    let Some(object) = value.as_object() else {
        return Err(tool_error("Tool input schema must be an object."));
    };
    if root && object.get("type").and_then(Value::as_str) != Some("object") {
        return Err(tool_error("Tool input schema must describe an object."));
    }
    const ALLOWED: &[&str] = &[
        "$ref",
        "type",
        "description",
        "enum",
        "items",
        "properties",
        "required",
        "additionalProperties",
        "anyOf",
        "oneOf",
        "allOf",
        "$defs",
        "definitions",
    ];
    if object.keys().any(|key| !ALLOWED.contains(&key.as_str())) {
        return Err(tool_error(
            "Tool input schema contains an unsupported keyword.",
        ));
    }
    for key in ["properties", "$defs", "definitions"] {
        if let Some(entries) = object.get(key) {
            let Some(entries) = entries.as_object() else {
                return Err(tool_error("Tool schema definitions must be objects."));
            };
            for schema in entries.values() {
                validate_schema(schema, /*root*/ false)?;
            }
        }
    }
    if let Some(items) = object.get("items") {
        validate_schema(items, /*root*/ false)?;
    }
    for key in ["anyOf", "oneOf", "allOf"] {
        if let Some(branches) = object.get(key) {
            let Some(branches) = branches.as_array() else {
                return Err(tool_error("Tool schema alternatives must be arrays."));
            };
            for schema in branches {
                validate_schema(schema, /*root*/ false)?;
            }
        }
    }
    if let Some(Value::Object(schema)) = object.get("additionalProperties") {
        validate_schema(&Value::Object(schema.clone()), /*root*/ false)?;
    }
    Ok(())
}

fn validate_strict_schema(value: &Value) -> CatalystResult<()> {
    let object = value
        .as_object()
        .ok_or_else(|| tool_error("Strict tool schema must be an object."))?;
    let properties = object
        .get("properties")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let required = object
        .get("required")
        .and_then(Value::as_array)
        .ok_or_else(|| tool_error("Strict tool schema must list required fields."))?
        .iter()
        .filter_map(Value::as_str)
        .collect::<BTreeSet<_>>();
    if properties
        .keys()
        .any(|key| !required.contains(key.as_str()))
        || object.get("additionalProperties") != Some(&Value::Bool(false))
    {
        return Err(tool_error(
            "Strict tool schema does not satisfy strict constraints.",
        ));
    }
    Ok(())
}

fn convert_tool_choice(
    value: &Value,
    codec: &mut ToolNameCodec,
    thinking_enabled: bool,
    policy: &dyn AnthropicProviderPolicy,
) -> CatalystResult<Option<AnthropicToolChoice>> {
    if let Some(choice) = value.as_str() {
        return match choice {
            "none" => Ok(Some(AnthropicToolChoice::None)),
            "auto" => Ok(Some(AnthropicToolChoice::Auto)),
            "required" | "any" => Ok(Some(AnthropicToolChoice::Any)),
            _ => Err(request_error("Unsupported tool choice.")),
        };
    }
    let Some(object) = value.as_object() else {
        return Err(request_error("Tool choice is invalid."));
    };
    let tool_type = object
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| request_error("Named tool choice is missing a type."))?;
    if !matches!(tool_type, "function" | "custom") {
        return Err(request_error("Unsupported tool choice."));
    }
    policy.validate_named_tool_choice(thinking_enabled)?;
    let name = object
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| request_error("Named tool choice is missing a name."))?;
    let namespace = object.get("namespace").and_then(Value::as_str);
    let identity = match tool_type {
        "function" => ToolIdentity::Function {
            namespace: namespace.map(str::to_string),
            name: name.to_string(),
        },
        "custom" => ToolIdentity::Custom {
            namespace: namespace.map(str::to_string),
            name: name.to_string(),
        },
        _ => unreachable!("tool type was validated above"),
    };
    let alias = codec.register(identity)?;
    Ok(Some(AnthropicToolChoice::Tool { name: alias }))
}

struct ConvertedHistory {
    messages: Vec<AnthropicMessage>,
    embedded_system: String,
    loaded_tools: Vec<ResponsesTool>,
}

fn convert_history(
    input: Vec<ResponsesInputItem>,
    codec: &mut ToolNameCodec,
    reasoning_codec: &ReasoningEnvelopeCodec,
    model: &ModelSpec,
    policy: &dyn AnthropicProviderPolicy,
) -> CatalystResult<ConvertedHistory> {
    let mut messages = Vec::new();
    let mut system_parts = Vec::new();
    let mut image_count = 0usize;
    let mut call_ids = BTreeSet::new();
    let mut resolved_call_ids = BTreeSet::new();
    let mut tool_search_call_ids = BTreeSet::new();
    let mut loaded_tools = Vec::new();
    let mut image_generation_call_ids = BTreeSet::new();
    let mut view_image_call_ids = BTreeSet::new();
    let mut generated_image_view_call_ids = BTreeSet::new();
    let mut generated_image_urls = BTreeSet::new();
    // A turn interrupted mid-tool-call leaves a `function_call`/`tool_search_call`
    // in history with no matching output item. The Anthropic Messages API rejects
    // (and some `/v1/messages`-compatible upstreams silently return an empty
    // completion for) an assistant `tool_use` that is never answered by a
    // `tool_result`, which then poisons every subsequent turn in the thread.
    // Synthesize an "aborted" result for any tool call history never resolved so
    // the request stays well-formed. This mirrors the core history normalization
    // and, because it runs at request-assembly time, also repairs threads that
    // were already persisted in the broken state.
    let resolved_output_call_ids = collect_resolved_output_call_ids(&input);
    for item in input {
        match item {
            ResponsesInputItem::Message { role, content, .. } => match role.as_str() {
                "user" => {
                    let blocks = convert_message_content(
                        content,
                        policy.supports_user_images(model),
                        &mut image_count,
                    )?;
                    push_user_message_blocks(&mut messages, blocks);
                }
                "assistant" => {
                    let blocks = convert_message_content(content, false, &mut image_count)?;
                    push_blocks(&mut messages, AnthropicRole::Assistant, blocks);
                }
                "system" | "developer" => {
                    let blocks = convert_message_content(content, false, &mut image_count)?;
                    for block in blocks {
                        let AnthropicContentBlock::Text { text } = block else {
                            return Err(content_error("System content must be text."));
                        };
                        system_parts.push(text);
                    }
                }
                _ => return Err(content_error("Unsupported message role.")),
            },
            ResponsesInputItem::Reasoning {
                content,
                encrypted_content,
                ..
            } => {
                // Metadata this codec cannot open is dropped rather than rejected. It means the
                // thread was authored under a different route — another adapter provider, or a
                // Responses-native one like Qwen or OpenAI whose upstream `encrypted_content` is an
                // opaque blob rather than one of our envelopes. None of it is replayable here, and
                // failing the turn over it is what made switching models mid-thread impossible.
                let unreplayable_metadata = encrypted_content
                    .as_deref()
                    .is_some_and(|envelope| !reasoning_codec.can_open(envelope));
                let serialized = match content.map(convert_reasoning_content).transpose() {
                    Ok(serialized) => serialized,
                    // Same story one level down: a route we cannot replay may also have written a
                    // reasoning content shape we do not accept. Drop the item whole instead of
                    // failing the turn — strictness still applies to histories we did author.
                    Err(_) if unreplayable_metadata => continue,
                    Err(error) => return Err(error),
                };
                let encrypted = match encrypted_content {
                    Some(envelope) if reasoning_codec.can_open(&envelope) => {
                        Some(reasoning_codec.open(&envelope)?)
                    }
                    _ => None,
                };
                let (thinking, signature) = match (serialized, encrypted) {
                    (Some(serialized), Some(encrypted)) => {
                        if serialized != encrypted.thinking {
                            return Err(content_error(
                                "Reasoning history does not match its encrypted metadata.",
                            ));
                        }
                        (encrypted.thinking, encrypted.signature)
                    }
                    (None, Some(encrypted)) => (encrypted.thinking, encrypted.signature),
                    (Some(serialized), None) => (serialized, None),
                    // Nothing to put in a thinking block. Either the metadata was foreign and got
                    // dropped above, or the item only ever carried a `summary` — which is what a
                    // Responses-native route like Qwen records, since the raw reasoning never
                    // leaves the provider. A summary is not the thinking text and has no signature,
                    // so it cannot be replayed here; the item goes and the history survives.
                    (None, None) => continue,
                };
                push_blocks(
                    &mut messages,
                    AnthropicRole::Assistant,
                    vec![AnthropicContentBlock::Thinking {
                        thinking,
                        signature,
                    }],
                );
            }
            ResponsesInputItem::FunctionCall {
                name,
                namespace,
                arguments,
                call_id,
                ..
            } => {
                if call_id.is_empty() || !call_ids.insert(call_id.clone()) {
                    return Err(tool_error(
                        "Tool history contains an empty or duplicate call id.",
                    ));
                }
                // Must track the registered tool name, not a copy of it: this set is what stops a
                // replayed image-generation result from re-sending its images to the provider.
                if namespace.as_deref() == Some(codex_core::STANDALONE_IMAGE_GEN_NAMESPACE)
                    && name == codex_core::STANDALONE_IMAGEGEN_TOOL_NAME
                {
                    image_generation_call_ids.insert(call_id.clone());
                }
                let input = parse_object_arguments(&arguments)?;
                if name == "view_image" {
                    view_image_call_ids.insert(call_id.clone());
                    if input
                        .get("path")
                        .and_then(Value::as_str)
                        .is_some_and(is_managed_generated_image_path)
                    {
                        generated_image_view_call_ids.insert(call_id.clone());
                    }
                }
                let alias = codec.register(ToolIdentity::Function { namespace, name })?;
                push_blocks(
                    &mut messages,
                    AnthropicRole::Assistant,
                    vec![AnthropicContentBlock::ToolUse {
                        id: call_id.clone(),
                        name: alias,
                        input,
                    }],
                );
                if !resolved_output_call_ids.contains(&call_id) {
                    push_synthetic_aborted_tool_result(&mut messages, call_id);
                }
            }
            ResponsesInputItem::CustomToolCall {
                name,
                namespace,
                input,
                call_id,
                ..
            } => {
                if call_id.is_empty() || !call_ids.insert(call_id.clone()) {
                    return Err(tool_error(
                        "Tool history contains an empty or duplicate call id.",
                    ));
                }
                let alias = codec.register(ToolIdentity::Custom { namespace, name })?;
                push_blocks(
                    &mut messages,
                    AnthropicRole::Assistant,
                    vec![AnthropicContentBlock::ToolUse {
                        id: call_id.clone(),
                        name: alias,
                        input: serde_json::json!({"input": input}),
                    }],
                );
                if !resolved_output_call_ids.contains(&call_id) {
                    push_synthetic_aborted_tool_result(&mut messages, call_id);
                }
            }
            ResponsesInputItem::FunctionCallOutput {
                call_id, output, ..
            } => {
                if !call_ids.contains(&call_id) || !resolved_call_ids.insert(call_id.clone()) {
                    return Err(tool_error(
                        "Tool result does not match one preceding unresolved tool call.",
                    ));
                }
                if image_generation_call_ids.contains(&call_id) {
                    remember_output_images(&output, &mut generated_image_urls);
                }
                let redact_images = image_generation_call_ids.contains(&call_id)
                    || generated_image_view_call_ids.contains(&call_id)
                    || (view_image_call_ids.contains(&call_id)
                        && output_contains_image(&output, &generated_image_urls));
                push_blocks(
                    &mut messages,
                    AnthropicRole::User,
                    vec![AnthropicContentBlock::ToolResult {
                        tool_use_id: call_id,
                        content: convert_tool_output(
                            output,
                            policy.supports_user_images(model),
                            &mut image_count,
                            redact_images,
                        )?,
                    }],
                )
            }
            ResponsesInputItem::CustomToolCallOutput {
                call_id, output, ..
            } => {
                if !call_ids.contains(&call_id) || !resolved_call_ids.insert(call_id.clone()) {
                    return Err(tool_error(
                        "Tool result does not match one preceding unresolved tool call.",
                    ));
                }
                push_blocks(
                    &mut messages,
                    AnthropicRole::User,
                    vec![AnthropicContentBlock::ToolResult {
                        tool_use_id: call_id,
                        content: convert_tool_output(
                            output,
                            policy.supports_user_images(model),
                            &mut image_count,
                            false,
                        )?,
                    }],
                )
            }
            ResponsesInputItem::ToolSearchCall {
                call_id,
                execution,
                arguments,
                ..
            } => {
                if !model.capabilities.supports_search_tool || execution != "client" {
                    return Err(content_error(
                        "Tool search history is not supported by this adapter route.",
                    ));
                }
                let call_id = call_id
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| tool_error("Tool search history is missing a valid call id."))?;
                if !arguments.is_object() || !call_ids.insert(call_id.clone()) {
                    return Err(tool_error(
                        "Tool search history contains invalid arguments or a duplicate call id.",
                    ));
                }
                tool_search_call_ids.insert(call_id.clone());
                let alias = codec.register(ToolIdentity::ToolSearch)?;
                push_blocks(
                    &mut messages,
                    AnthropicRole::Assistant,
                    vec![AnthropicContentBlock::ToolUse {
                        id: call_id.clone(),
                        name: alias,
                        input: arguments,
                    }],
                );
                if !resolved_output_call_ids.contains(&call_id) {
                    push_synthetic_aborted_tool_result(&mut messages, call_id);
                }
            }
            ResponsesInputItem::ToolSearchOutput {
                call_id,
                status,
                execution,
                tools,
                ..
            } => {
                if !model.capabilities.supports_search_tool
                    || execution != "client"
                    || status != "completed"
                {
                    return Err(content_error(
                        "Tool search history is not supported by this adapter route.",
                    ));
                }
                let call_id = call_id
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| tool_error("Tool search output is missing a valid call id."))?;
                if !tool_search_call_ids.contains(&call_id)
                    || !resolved_call_ids.insert(call_id.clone())
                {
                    return Err(tool_error(
                        "Tool search output does not match one preceding unresolved search call.",
                    ));
                }
                let parsed_tools = tools
                    .into_iter()
                    .map(|tool| {
                        serde_json::from_value::<ResponsesTool>(tool)
                            .map_err(|_| tool_error("Loaded tool definition is invalid."))
                    })
                    .collect::<CatalystResult<Vec<_>>>()?;
                let loaded_names = loaded_tool_names(&parsed_tools)?;
                let count = loaded_names.len();
                let result = serde_json::to_string(&serde_json::json!({
                    "loaded_tools": loaded_names,
                    "count": count,
                }))
                .map_err(|_| tool_error("Loaded tool names could not be encoded."))?;
                push_blocks(
                    &mut messages,
                    AnthropicRole::User,
                    vec![AnthropicContentBlock::ToolResult {
                        tool_use_id: call_id,
                        content: AnthropicToolResultContent::Text(result),
                    }],
                );
                loaded_tools.extend(parsed_tools);
            }
            ResponsesInputItem::Unsupported => {
                return Err(content_error("Unsupported Codex history item."));
            }
        }
    }
    Ok(ConvertedHistory {
        messages,
        embedded_system: system_parts.join("\n\n"),
        loaded_tools,
    })
}

fn loaded_tool_names(tools: &[ResponsesTool]) -> CatalystResult<Vec<String>> {
    let mut names = Vec::new();
    for tool in tools {
        match tool {
            ResponsesTool::Function { name, .. } => names.push(name.clone()),
            ResponsesTool::Namespace {
                name: namespace,
                tools,
                ..
            } => {
                for tool in tools {
                    match tool {
                        ResponsesNamespaceTool::Function { name, .. } => {
                            names.push(format!("{namespace}.{name}"));
                        }
                        ResponsesNamespaceTool::Unsupported => {
                            return Err(content_error("Unsupported namespace tool type."));
                        }
                    }
                }
            }
            ResponsesTool::Custom { .. }
            | ResponsesTool::ToolSearch { .. }
            | ResponsesTool::Unsupported => {
                return Err(content_error("Unsupported dynamically loaded tool type."));
            }
        }
    }
    Ok(names)
}

fn merge_tools(
    target: &mut Vec<AnthropicTool>,
    incoming: Vec<AnthropicTool>,
) -> CatalystResult<()> {
    for tool in incoming {
        match target.iter().find(|existing| existing.name == tool.name) {
            Some(existing) if existing == &tool => {}
            Some(_) => {
                return Err(tool_error(
                    "Conflicting tool definitions use the same identity.",
                ));
            }
            None => target.push(tool),
        }
    }
    Ok(())
}

fn remember_output_images(output: &ResponsesToolOutput, images: &mut BTreeSet<String>) {
    if let ResponsesToolOutput::ContentItems(items) = output {
        images.extend(items.iter().filter_map(|item| match item {
            ResponsesToolOutputItem::InputImage { image_url } => Some(image_url.clone()),
            ResponsesToolOutputItem::InputText { .. }
            | ResponsesToolOutputItem::EncryptedContent { .. }
            | ResponsesToolOutputItem::Unsupported => None,
        }));
    }
}

fn output_contains_image(output: &ResponsesToolOutput, images: &BTreeSet<String>) -> bool {
    matches!(
        output,
        ResponsesToolOutput::ContentItems(items)
            if items.iter().any(|item| matches!(
                item,
                ResponsesToolOutputItem::InputImage { image_url } if images.contains(image_url)
            ))
    )
}

fn convert_reasoning_content(content: Vec<ResponsesReasoningContent>) -> CatalystResult<String> {
    let mut thinking = String::new();
    for part in content {
        match part {
            ResponsesReasoningContent::Text { text } => thinking.push_str(&text),
            ResponsesReasoningContent::ReasoningText { .. }
            | ResponsesReasoningContent::Unsupported => {
                return Err(content_error(
                    "Reasoning history uses an unsupported content type.",
                ));
            }
        }
    }
    Ok(thinking)
}

fn convert_message_content(
    content: Vec<ResponsesContentItem>,
    allow_images: bool,
    image_count: &mut usize,
) -> CatalystResult<Vec<AnthropicContentBlock>> {
    content
        .into_iter()
        .map(|item| match item {
            ResponsesContentItem::InputText { text }
            | ResponsesContentItem::OutputText { text } => Ok(AnthropicContentBlock::Text { text }),
            ResponsesContentItem::InputImage { image_url } => {
                if !allow_images {
                    return Err(content_error(
                        "The selected model or message role does not support image input.",
                    ));
                }
                if *image_count == MAX_IMAGES_PER_REQUEST {
                    return Err(content_error("The request contains too many images."));
                }
                *image_count += 1;
                Ok(AnthropicContentBlock::Image {
                    source: parse_base64_image_data_url(&image_url)?,
                })
            }
            ResponsesContentItem::Unsupported => {
                Err(content_error("Unknown message content is unsupported."))
            }
        })
        .collect()
}

fn convert_tool_output(
    output: ResponsesToolOutput,
    allow_images: bool,
    image_count: &mut usize,
    redact_images: bool,
) -> CatalystResult<AnthropicToolResultContent> {
    match output {
        ResponsesToolOutput::Text(text) => Ok(AnthropicToolResultContent::Text(text)),
        ResponsesToolOutput::ContentItems(items) => {
            let mut blocks = Vec::with_capacity(items.len());
            let mut has_images = false;
            for item in items {
                match item {
                    ResponsesToolOutputItem::InputText { text } => {
                        blocks.push(AnthropicToolResultBlock::Text { text });
                    }
                    ResponsesToolOutputItem::InputImage { image_url } => {
                        if redact_images {
                            if !blocks.iter().any(|block| {
                                matches!(
                                    block,
                                    AnthropicToolResultBlock::Text { text }
                                        if text == "[generated image]"
                                )
                            }) {
                                blocks.push(AnthropicToolResultBlock::Text {
                                    text: "[generated image]".to_string(),
                                });
                            }
                            continue;
                        }
                        if !allow_images {
                            return Err(content_error(
                                "The selected model does not support image tool output.",
                            ));
                        }
                        if *image_count == MAX_IMAGES_PER_REQUEST {
                            return Err(content_error("The request contains too many images."));
                        }
                        *image_count += 1;
                        has_images = true;
                        blocks.push(AnthropicToolResultBlock::Image {
                            source: parse_base64_image_data_url(&image_url)?,
                        });
                    }
                    ResponsesToolOutputItem::EncryptedContent { .. }
                    | ResponsesToolOutputItem::Unsupported => {
                        return Err(content_error(
                            "Structured tool output contains unsupported content.",
                        ));
                    }
                }
            }
            if has_images {
                Ok(AnthropicToolResultContent::Blocks(blocks))
            } else {
                Ok(AnthropicToolResultContent::Text(
                    blocks
                        .into_iter()
                        .map(|block| match block {
                            AnthropicToolResultBlock::Text { text } => text,
                            AnthropicToolResultBlock::Image { .. } => unreachable!(),
                        })
                        .collect::<Vec<_>>()
                        .join("\n"),
                ))
            }
        }
    }
}

fn parse_object_arguments(arguments: &str) -> CatalystResult<Value> {
    let value: Value = serde_json::from_str(arguments)
        .map_err(|_| tool_error("Tool call arguments are not valid JSON."))?;
    if !value.is_object() {
        return Err(tool_error("Tool call arguments must be a JSON object."));
    }
    Ok(value)
}

fn is_managed_generated_image_path(path: &str) -> bool {
    path.split(['/', '\\'])
        .any(|component| component == "generated_images")
}

/// Model-visible marker used when a tool call was left unresolved by an
/// interrupted turn. Matches the core history-normalization placeholder so the
/// synthesized result reads the same regardless of which layer repaired it.
const ABORTED_TOOL_RESULT: &str = "aborted";

/// Collects every `call_id` that history resolves with a tool output, so the
/// converter can tell which tool calls were left dangling by an interrupted turn.
fn collect_resolved_output_call_ids(input: &[ResponsesInputItem]) -> BTreeSet<String> {
    let mut resolved = BTreeSet::new();
    for item in input {
        match item {
            ResponsesInputItem::FunctionCallOutput { call_id, .. }
            | ResponsesInputItem::CustomToolCallOutput { call_id, .. } => {
                resolved.insert(call_id.clone());
            }
            ResponsesInputItem::ToolSearchOutput {
                call_id: Some(call_id),
                ..
            } => {
                resolved.insert(call_id.clone());
            }
            _ => {}
        }
    }
    resolved
}

/// Appends a synthetic `tool_result` answering an otherwise-unresolved
/// `tool_use`, keeping the Anthropic message sequence valid.
fn push_synthetic_aborted_tool_result(messages: &mut Vec<AnthropicMessage>, tool_use_id: String) {
    push_blocks(
        messages,
        AnthropicRole::User,
        vec![AnthropicContentBlock::ToolResult {
            tool_use_id,
            content: AnthropicToolResultContent::Text(ABORTED_TOOL_RESULT.to_string()),
        }],
    );
}

fn push_blocks(
    messages: &mut Vec<AnthropicMessage>,
    role: AnthropicRole,
    mut blocks: Vec<AnthropicContentBlock>,
) {
    if blocks.is_empty() {
        return;
    }
    if let Some(last) = messages.last_mut()
        && last.role == role
    {
        last.content.append(&mut blocks);
        return;
    }
    messages.push(AnthropicMessage {
        role,
        content: blocks,
    });
}

fn push_user_message_blocks(
    messages: &mut Vec<AnthropicMessage>,
    blocks: Vec<AnthropicContentBlock>,
) {
    let follows_tool_result = messages.last().is_some_and(|message| {
        message.role == AnthropicRole::User
            && message
                .content
                .iter()
                .any(|block| matches!(block, AnthropicContentBlock::ToolResult { .. }))
    });
    if follows_tool_result {
        if !blocks.is_empty() {
            messages.push(AnthropicMessage {
                role: AnthropicRole::User,
                content: blocks,
            });
        }
    } else {
        push_blocks(messages, AnthropicRole::User, blocks);
    }
}

fn request_error(message: &str) -> CatalystError {
    CatalystError::new(
        ADAPTER_REQUEST_INVALID,
        message,
        Some("Adjust the request or choose another model.".to_string()),
    )
}

fn content_error(message: &str) -> CatalystError {
    CatalystError::new(
        ADAPTER_CONTENT_UNSUPPORTED,
        message,
        Some("Start a new text-only turn or choose another model.".to_string()),
    )
}

fn tool_error(message: &str) -> CatalystError {
    CatalystError::new(
        ADAPTER_TOOL_INVALID,
        message,
        Some("Retry with the current tool definitions.".to_string()),
    )
}

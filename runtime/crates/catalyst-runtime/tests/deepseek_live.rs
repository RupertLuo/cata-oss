use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use bytes::Bytes;
use catalyst_runtime::credential_resolver::CredentialResolver;
use catalyst_runtime::credential_resolver::ProcessEnvironment;
use catalyst_runtime::credential_store::CredentialRecordStore;
use catalyst_runtime::credential_store::KeychainCredentialStore;
use catalyst_runtime::deepseek;
use catalyst_runtime::deepseek::policy::DeepSeekPolicy;
use catalyst_runtime::direct_responses::DirectResponsesPolicy;
use catalyst_runtime::direct_responses::DirectResponsesRequest;
use catalyst_runtime::direct_responses::PreparedDirectResponsesRequest;
use catalyst_runtime::prompts::CATALYST_BASE_INSTRUCTIONS;
use codex_api::HttpTransportHandle;
use codex_api::ReqwestTransport;
use codex_client::HttpTransport;
use codex_client::Request;
use codex_client::RequestBody;
use codex_client::TransportError;
use codex_keyring_store::DefaultKeyringStore;
use codex_login::default_client::build_reqwest_client;
use codex_utils_sensitive_string::SensitiveString;
use futures::TryStreamExt;
use http::Method;
use http::StatusCode;
use image::DynamicImage;
use image::ImageFormat;
use serde_json::Value;
use serde_json::json;
use std::collections::BTreeSet;
use std::io::Cursor;
use std::sync::Arc;

const DEEPSEEK_FLASH_PRODUCT_ID: &str = "deepseek/deepseek-flash";
const DEEPSEEK_V4_PRO_PRODUCT_ID: &str = "deepseek/deepseek-v4-pro";

fn credential() -> SensitiveString {
    let provider = catalyst_runtime::catalog::parse_provider_catalog_toml(
        include_str!("../../../example.toml"),
        "",
    )
    .unwrap()
    .providers
    .into_iter()
    .find(|definition| definition.provider.id.as_str() == "deepseek")
    .unwrap()
    .provider;
    let store = Arc::new(KeychainCredentialStore::new(Arc::new(DefaultKeyringStore)));
    let store: Arc<dyn CredentialRecordStore> = store;
    CredentialResolver::new(Arc::new(ProcessEnvironment), store)
        .resolve(&provider)
        .expect("credential resolver should be available")
        .expect("set CATALYST_DEEPSEEK_API_KEY or store the DeepSeek key in Catalyst Codex")
        .secret
}

fn policy() -> DeepSeekPolicy {
    DeepSeekPolicy::new(deepseek::API_BASE_URL)
}

fn upstream() -> HttpTransportHandle {
    HttpTransportHandle::from_transport(ReqwestTransport::new(build_reqwest_client()))
}

fn prepared_request(
    product_model: &str,
    input: Value,
    tools: Value,
    effort: &str,
    stream: bool,
) -> PreparedDirectResponsesRequest {
    prepared_request_with_credential(product_model, input, tools, effort, stream, credential())
}

fn prepared_request_with_credential(
    product_model: &str,
    input: Value,
    tools: Value,
    effort: &str,
    stream: bool,
    credential: SensitiveString,
) -> PreparedDirectResponsesRequest {
    let catalog = catalyst_runtime::catalog::parse_provider_catalog_toml(
        include_str!("../../../example.toml"),
        CATALYST_BASE_INSTRUCTIONS,
    )
    .unwrap();
    let provider = catalog
        .providers
        .iter()
        .find(|definition| definition.provider.id.as_str() == "deepseek")
        .unwrap()
        .provider
        .clone();
    let model = catalog
        .providers
        .iter()
        .flat_map(|definition| definition.models.iter())
        .find(|model| model.id.as_str() == product_model)
        .unwrap()
        .clone();
    policy()
        .prepare(DirectResponsesRequest {
            model,
            provider,
            credential,
            codex_request: Request::new(
                Method::POST,
                "https://catalyst.invalid/v1/responses".to_string(),
            )
            .with_json(&json!({
                "model": product_model,
                "instructions": "Be concise. Follow tool instructions exactly.",
                "input": input,
                "tools": tools,
                "tool_choice": "auto",
                "parallel_tool_calls": true,
                "reasoning": {"effort": effort},
                "stream": stream
            })),
        })
        .expect("DeepSeek direct request should prepare")
}

async fn try_stream_events(
    prepared: PreparedDirectResponsesRequest,
) -> Result<Vec<Value>, TransportError> {
    let direct_policy = policy();
    let response = upstream()
        .stream(prepared.request)
        .await
        .map_err(|error| direct_policy.map_error(error))?;
    let guarded = direct_policy
        .guard_stream(response, prepared.stream_context)
        .await?;
    let bytes = guarded.bytes.try_collect::<Vec<Bytes>>().await?.concat();
    decode_events(&bytes).map_err(|message| TransportError::Build(message.to_string()))
}

async fn stream_events(prepared: PreparedDirectResponsesRequest) -> Vec<Value> {
    try_stream_events(prepared)
        .await
        .expect("DeepSeek guarded stream should complete")
}

fn decode_events(bytes: &[u8]) -> Result<Vec<Value>, &'static str> {
    let payload =
        std::str::from_utf8(bytes).map_err(|_| "Guarded model-service SSE is not UTF-8.")?;
    payload
        .lines()
        .filter_map(|line| line.strip_prefix("data: "))
        .filter(|data| *data != "[DONE]")
        .map(|data| {
            serde_json::from_str(data).map_err(|_| "Guarded model-service SSE is invalid JSON.")
        })
        .collect()
}

fn text_input(text: &str) -> Value {
    json!([{
        "type": "message",
        "role": "user",
        "content": [{"type": "input_text", "text": text}]
    }])
}

fn vision_input(prompt: &str, images: impl IntoIterator<Item = Value>) -> Value {
    let mut content = vec![json!({"type": "input_text", "text": prompt})];
    content.extend(images);
    json!([{"type": "message", "role": "user", "content": content}])
}

fn input_image(width: u32, height: u32) -> Value {
    let mut encoded_png = Cursor::new(Vec::new());
    DynamicImage::new_rgba8(width, height)
        .write_to(&mut encoded_png, ImageFormat::Png)
        .expect("deterministic PNG should encode");
    let encoded = STANDARD.encode(encoded_png.into_inner());
    json!({
        "type": "input_image",
        "image_url": format!("data:image/png;base64,{encoded}"),
        "detail": "original"
    })
}

fn function_tool(name: &str) -> Value {
    json!({
        "type": "function",
        "name": name,
        "description": format!("Return the requested test value from {name}."),
        "strict": false,
        "parameters": {
            "type": "object",
            "properties": {"value": {"type": "string"}},
            "required": ["value"],
            "additionalProperties": false
        }
    })
}

fn namespace_tool(namespace: &str, name: &str) -> Value {
    json!({
        "type": "namespace",
        "name": namespace,
        "description": "Live native namespace conformance probe.",
        "tools": [{
            "type": "function",
            "name": name,
            "description": "Return the requested test value.",
            "strict": false,
            "parameters": {
                "type": "object",
                "properties": {"value": {"type": "string"}},
                "required": ["value"],
                "additionalProperties": false
            }
        }]
    })
}

fn done_items(events: &[Value]) -> Vec<Value> {
    events
        .iter()
        .filter(|event| event["type"] == "response.output_item.done")
        .map(|event| event["item"].clone())
        .collect()
}

fn terminal_response(events: &[Value]) -> &Value {
    events
        .iter()
        .rev()
        .find(|event| event["type"] == "response.completed")
        .expect("DeepSeek stream should contain response.completed")
}

fn assert_completed(events: &[Value]) {
    assert_eq!(
        events.first().and_then(|event| event["type"].as_str()),
        Some("response.created")
    );
    terminal_response(events);
}

fn terminal_output_text(events: &[Value]) -> String {
    terminal_response(events)["response"]["output"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| item["type"] == "message")
        .filter_map(|item| item["content"].as_array())
        .flatten()
        .filter(|content| content["type"] == "output_text")
        .filter_map(|content| content["text"].as_str())
        .collect::<Vec<_>>()
        .join("")
}

fn assert_non_empty_output_text(events: &[Value]) {
    assert!(
        !terminal_output_text(events).trim().is_empty(),
        "DeepSeek terminal response should contain non-empty output text"
    );
}

fn assert_replay_history(
    prepared: &PreparedDirectResponsesRequest,
    call_id: &str,
    expected_name: &str,
    expected_namespace: Option<&str>,
    expected_output: &str,
) {
    let Some(RequestBody::Json(body)) = prepared.request.body.as_ref() else {
        panic!("prepared replay request should retain a JSON body")
    };
    let input = body["input"]
        .as_array()
        .expect("prepared replay input should be an array");
    assert!(
        input.iter().any(|item| item["type"] == "reasoning"),
        "prepared replay should send native reasoning history"
    );
    let call = input
        .iter()
        .find(|item| item["type"] == "function_call" && item["call_id"] == call_id)
        .expect("prepared replay should send the native function call history");
    assert_eq!(call["name"], expected_name);
    if let Some(namespace) = expected_namespace {
        assert_eq!(call["namespace"], namespace);
    }
    assert!(input.iter().any(|item| {
        item["type"] == "function_call_output"
            && item["call_id"] == call_id
            && item["output"] == expected_output
    }));
}

fn assert_sanitized_bad_request(error: TransportError) {
    let rendered = format!("{error:?}\n{error}");
    let TransportError::Http {
        status,
        url,
        headers,
        ..
    } = error
    else {
        panic!("provider validation should return a sanitized HTTP error: {rendered}")
    };
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(url.is_none());
    assert!(headers.is_none());
    assert!(!rendered.to_ascii_lowercase().contains("deepseek"));
    assert!(!rendered.contains("api.deepseek.com"));
}

#[tokio::test]
#[ignore = "authorized DeepSeek live conformance"]
async fn live_all_three_models_text() {
    for product_model in [
        DEEPSEEK_V4_PRO_PRODUCT_ID,
        DEEPSEEK_FLASH_PRODUCT_ID,
    ] {
        let events = stream_events(prepared_request(
            product_model,
            text_input("Reply with exactly TEXT_OK."),
            json!([]),
            "high",
            true,
        ))
        .await;
        assert_completed(&events);
        assert_non_empty_output_text(&events);
    }
}

#[tokio::test]
#[ignore = "authorized DeepSeek live conformance"]
async fn live_flash_stream_text() {
    let events = stream_events(prepared_request(
        DEEPSEEK_FLASH_PRODUCT_ID,
        text_input("Reply with exactly STREAM_OK."),
        json!([]),
        "high",
        true,
    ))
    .await;
    assert_completed(&events);
    let streamed_text = events
        .iter()
        .filter(|event| event["type"] == "response.output_text.delta")
        .filter_map(|event| event["delta"].as_str())
        .collect::<String>();
    assert!(
        !streamed_text.is_empty(),
        "Flash should stream text content"
    );
    assert_non_empty_output_text(&events);
}

#[tokio::test]
#[ignore = "authorized DeepSeek live conformance"]
async fn live_high_and_max_thinking() {
    for effort in ["high", "max"] {
        let events = stream_events(prepared_request(
            DEEPSEEK_V4_PRO_PRODUCT_ID,
            text_input("Compute 17 * 19, then give only the number."),
            json!([]),
            effort,
            true,
        ))
        .await;
        assert_completed(&events);
        assert!(
            done_items(&events)
                .iter()
                .any(|item| item["type"] == "reasoning"),
            "{effort} thinking should emit native reasoning"
        );
    }
}

#[tokio::test]
#[ignore = "authorized DeepSeek live conformance"]
async fn live_tool_call_result_and_reasoning_replay() {
    const RESULT_MARKER: &str = "ALPHA_RESULT_7F3C";
    let prompt = "Call lookup_value with value alpha. After the tool result arrives, include its exact value verbatim in your final answer.";
    let tools = json!([function_tool("lookup_value")]);
    let first = stream_events(prepared_request(
        DEEPSEEK_V4_PRO_PRODUCT_ID,
        text_input(prompt),
        tools.clone(),
        "high",
        true,
    ))
    .await;
    assert_completed(&first);
    let items = done_items(&first);
    assert!(items.iter().any(|item| item["type"] == "reasoning"));
    let call = items
        .iter()
        .find(|item| item["type"] == "function_call")
        .expect("DeepSeek should call lookup_value");
    let call_id = call["call_id"].as_str().expect("call_id").to_string();

    let mut replay = text_input(prompt).as_array().expect("array input").clone();
    replay.extend(items);
    replay.push(json!({
        "type": "function_call_output",
        "call_id": call_id.clone(),
        "output": RESULT_MARKER
    }));
    let second_request = prepared_request(
        DEEPSEEK_V4_PRO_PRODUCT_ID,
        Value::Array(replay),
        tools,
        "high",
        true,
    );
    assert_replay_history(
        &second_request,
        &call_id,
        "lookup_value",
        None,
        RESULT_MARKER,
    );
    let second = stream_events(second_request).await;
    assert_completed(&second);
    assert!(terminal_output_text(&second).contains(RESULT_MARKER));
}

#[tokio::test]
#[ignore = "authorized DeepSeek live conformance"]
async fn live_namespaced_tool_call_result_replay() {
    const RESULT_MARKER: &str = "BETA_RESULT_9D2E";
    let prompt = "Call catalyst_probe.run with value beta. After the tool result arrives, include its exact value verbatim in your final answer.";
    let tools = json!([namespace_tool("catalyst_probe", "run")]);
    let first = stream_events(prepared_request(
        DEEPSEEK_V4_PRO_PRODUCT_ID,
        text_input(prompt),
        tools.clone(),
        "high",
        true,
    ))
    .await;
    assert_completed(&first);
    let items = done_items(&first);
    let call = items
        .iter()
        .find(|item| {
            item["type"] == "function_call"
                && item["namespace"] == "catalyst_probe"
                && item["name"] == "run"
        })
        .expect("DeepSeek should preserve the native catalyst_probe.run call");
    let call_id = call["call_id"].as_str().expect("call_id").to_string();

    let mut replay = text_input(prompt).as_array().expect("array input").clone();
    replay.extend(items);
    replay.push(json!({
        "type": "function_call_output",
        "call_id": call_id.clone(),
        "output": RESULT_MARKER
    }));
    let second_request = prepared_request(
        DEEPSEEK_V4_PRO_PRODUCT_ID,
        Value::Array(replay),
        tools,
        "high",
        true,
    );
    assert_replay_history(
        &second_request,
        &call_id,
        "run",
        Some("catalyst_probe"),
        RESULT_MARKER,
    );
    let second = stream_events(second_request).await;
    assert_completed(&second);
    assert!(terminal_output_text(&second).contains(RESULT_MARKER));
}

#[tokio::test]
#[ignore = "authorized DeepSeek live conformance"]
async fn live_parallel_tools() {
    let events = stream_events(prepared_request(
        DEEPSEEK_V4_PRO_PRODUCT_ID,
        text_input(
            "Call both lookup_alpha with value alpha and lookup_beta with value beta before answering.",
        ),
        json!([function_tool("lookup_alpha"), function_tool("lookup_beta")]),
        "high",
        true,
    ))
    .await;
    assert_completed(&events);
    let items = done_items(&events);
    let call_names = items
        .iter()
        .filter(|item| item["type"] == "function_call")
        .filter_map(|item| item["name"].as_str())
        .collect::<BTreeSet<_>>();
    assert_eq!(call_names, BTreeSet::from(["lookup_alpha", "lookup_beta"]));
}

#[tokio::test]
#[ignore = "authorized DeepSeek live conformance"]
async fn live_flash_vision_image() {
    let events = stream_events(prepared_request(
        DEEPSEEK_FLASH_PRODUCT_ID,
        vision_input(
            "Describe this one-pixel PNG in one short sentence.",
            [input_image(1, 1)],
        ),
        json!([]),
        "high",
        true,
    ))
    .await;
    assert_completed(&events);
    assert_non_empty_output_text(&events);
}

#[tokio::test]
#[ignore = "authorized DeepSeek live conformance"]
async fn live_image_cache_is_observable() {
    let long_prefix = "stable-cache-prefix ".repeat(5_000);
    let input = vision_input(
        &format!("{long_prefix}\nDescribe the attached image in one word."),
        [input_image(1, 1)],
    );

    let first = stream_events(prepared_request(
        DEEPSEEK_FLASH_PRODUCT_ID,
        input.clone(),
        json!([]),
        "high",
        true,
    ))
    .await;
    assert_completed(&first);
    let second = stream_events(prepared_request(
        DEEPSEEK_FLASH_PRODUCT_ID,
        input,
        json!([]),
        "high",
        true,
    ))
    .await;
    let terminal = terminal_response(&second);
    let input_tokens = terminal["response"]["usage"]["input_tokens"]
        .as_u64()
        .expect("DeepSeek reports input_tokens");
    let cached = terminal["response"]["usage"]["input_tokens_details"]["cached_tokens"]
        .as_u64()
        .expect("DeepSeek reports cached_tokens");
    eprintln!("DeepSeek image cache observation: cached_tokens={cached}");
    assert!(cached <= input_tokens);
}

#[tokio::test]
#[ignore = "authorized DeepSeek live conformance"]
async fn live_accepts_600_images_and_rejects_601() {
    let image = input_image(1, 1);
    let accepted = stream_events(prepared_request(
        DEEPSEEK_FLASH_PRODUCT_ID,
        vision_input(
            "Acknowledge that the image batch was received.",
            std::iter::repeat_n(image.clone(), 600),
        ),
        json!([]),
        "low",
        true,
    ))
    .await;
    assert_completed(&accepted);

    let rejected = try_stream_events(prepared_request(
        DEEPSEEK_FLASH_PRODUCT_ID,
        vision_input(
            "Acknowledge that the image batch was received.",
            std::iter::repeat_n(image, 601),
        ),
        json!([]),
        "low",
        true,
    ))
    .await
    .expect_err("601 images should exceed the provider limit");
    assert_sanitized_bad_request(rejected);
}

#[tokio::test]
#[ignore = "authorized DeepSeek live conformance"]
async fn live_dimension_boundaries() {
    for (count, width) in [(1, 8_192), (15, 4_096)] {
        let image = input_image(width, 1);
        let events = stream_events(prepared_request(
            DEEPSEEK_FLASH_PRODUCT_ID,
            vision_input(
                "Acknowledge that the image dimensions were accepted.",
                std::iter::repeat_n(image, count),
            ),
            json!([]),
            "low",
            true,
        ))
        .await;
        assert_completed(&events);
    }

    for (count, width) in [(1, 8_193), (15, 4_097)] {
        let image = input_image(width, 1);
        let error = try_stream_events(prepared_request(
            DEEPSEEK_FLASH_PRODUCT_ID,
            vision_input(
                "Acknowledge that the image dimensions were accepted.",
                std::iter::repeat_n(image, count),
            ),
            json!([]),
            "low",
            true,
        ))
        .await
        .expect_err("the next documented dimension boundary should be rejected");
        assert_sanitized_bad_request(error);
    }
}

#[tokio::test]
#[ignore = "authorized DeepSeek live conformance"]
async fn live_invalid_key_is_sanitized() {
    let sentinel = "invalid-live-secret-marker-7f3c";
    let error = try_stream_events(prepared_request_with_credential(
        DEEPSEEK_FLASH_PRODUCT_ID,
        text_input("Reply OK."),
        json!([]),
        "high",
        true,
        SensitiveString::new(sentinel.to_string()),
    ))
    .await
    .expect_err("invalid credential should fail");
    let rendered = format!("{error:?}\n{error}");
    let TransportError::Http {
        status,
        url,
        headers,
        ..
    } = error
    else {
        panic!("invalid credential should return a sanitized HTTP authentication error: {rendered}")
    };
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(url.is_none());
    assert!(headers.is_none());
    let rendered = rendered.to_ascii_lowercase();
    for forbidden in [
        sentinel,
        "api.deepseek.com",
        "deepseek",
        "authorization",
        "bearer",
        "x-api-key",
    ] {
        assert!(!rendered.contains(&forbidden.to_ascii_lowercase()));
    }
}

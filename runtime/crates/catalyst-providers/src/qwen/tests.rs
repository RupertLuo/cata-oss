use super::QwenPolicy;
use super::normalize_request;
use crate::direct_responses::DirectFunctionTarget;
use crate::direct_responses::DirectResponsesPolicy;
use crate::direct_responses::DirectResponsesRequest;
use crate::direct_responses::DirectResponsesStreamContext;
use crate::qwen::image_request_adapter::decode_data_url_image;
use crate::qwen::image_request_adapter::encode_image_data_url;
use crate::qwen::tool_alias_codec::namespaced_function_alias;
use crate::qwen::tool_alias_codec::restore_function_aliases;
use bytes::Bytes;
use catalyst_provider_core::ids::DirectResponsesPolicyId;
use catalyst_provider_core::ids::ProductModelId;
use catalyst_provider_core::ids::ProviderId;
use catalyst_provider_core::provider_registry::CredentialValidationPolicy;
use catalyst_provider_core::provider_registry::ModelCapabilities;
use catalyst_provider_core::provider_registry::ModelSpec;
use catalyst_provider_core::provider_registry::ProviderKind;
use catalyst_provider_core::provider_registry::ProviderSpec;
use catalyst_provider_core::provider_registry::ProviderTransport;
use codex_client::Request;
use codex_client::RequestBody;
use codex_client::StreamResponse;
use codex_client::TransportError;
use codex_protocol::openai_models::ReasoningEffort;
use codex_utils_sensitive_string::SensitiveString;
use futures::StreamExt;
use futures::stream;
use http::HeaderMap;
use http::HeaderValue;
use http::Method;
use http::StatusCode;
use serde_json::Value;
use serde_json::json;
use std::collections::BTreeMap;

fn model() -> ModelSpec {
    ModelSpec {
        id: ProductModelId::new("qwen/qwen3.8-max").unwrap(),
        display_name: "Qwen3.8 Max".to_string(),
        description: "test".to_string(),
        provider_id: ProviderId::new("qwen").unwrap(),
        upstream_model_id: "qwen3.8-max".to_string(),
        is_default: false,
        capabilities: ModelCapabilities {
            context_window: 272_000,
            max_output_tokens: 65_536,
            supports_images: true,
            supports_parallel_tool_calls: false,
            supports_search_tool: false,
            supports_reasoning_summaries: false,
            reasoning_efforts: vec![ReasoningEffort::High],
            base_instructions: "test".to_string(),
        },
    }
}

#[test]
fn normalizes_supported_codex_request_and_empty_tools() {
    let request = json!({
        "model": "qwen/qwen3.8-max",
        "input": "hello",
        "stream": true,
        "tools": [],
        "tool_choice": "auto",
        "parallel_tool_calls": false,
        "reasoning": {"effort": "high"},
        "store": false,
        "include": ["reasoning.encrypted_content"],
        "prompt_cache_key": "cache-key",
        "previous_response_id": "response-prev",
        "client_metadata": {"origin": "codex"}
    });

    // `prompt_cache_key` survives while `store`, `include` and `client_metadata` do not: it is
    // Codex's cache-affinity hint and DashScope accepts it, so dropping it only cost hit rate.
    assert_eq!(
        normalize_request(request, &model()).unwrap(),
        json!({
            "model": "qwen3.8-max",
            "prompt_cache_key": "cache-key",
            "previous_response_id": "response-prev",
            "input": "hello",
            "stream": true,
            "reasoning": {"effort": "high"}
        })
    );
}

#[test]
fn keeps_images_and_sanitizes_supported_function_tools() {
    let request = json!({
        "model": "qwen/qwen3.8-max",
        "input": [{"role": "user", "content": [
            {"type": "input_text", "text": "read"},
            {"type": "input_image", "image_url": "https://example.test/image.png"},
            {"type": "input_image", "image_url": "data:image/png;base64,aW1hZ2U="}
        ]}],
        "stream": true,
        "tools": [{
            "type": "function",
            "name": "inspect",
            "description": "Inspect data",
            "parameters": {"type": "object", "properties": {}},
            "strict": false,
            "defer_loading": false
        }],
        "tool_choice": "auto",
        "parallel_tool_calls": false
    });

    let normalized = normalize_request(request, &model()).unwrap();
    assert_eq!(normalized["tools"][0].get("strict"), None);
    assert_eq!(normalized["tools"][0].get("defer_loading"), None);
    assert_eq!(
        normalized["input"][0]["content"].as_array().unwrap().len(),
        3
    );
}

/// Appending an image must leave every earlier item byte-identical.
///
/// This is the regression the per-image budget exists to prevent. The previous version kept a
/// running total across the request and replaced the oldest images that no longer fit, so
/// appending one screenshot rewrote an image that had already been sent and truncated
/// DashScope's cacheable prefix at that image — on every turn that added one. Production
/// evidence: a thread ran its first, image-free turn at a 65% cache hit rate and never
/// exceeded 15% again after the user attached a screenshot.
///
/// Two images at 1.5 MiB each once overflowed the 4 MiB running budget on the third; now they
/// are each judged alone, so the first request's bytes survive into the second.
#[test]
fn appending_an_image_leaves_earlier_history_byte_identical() {
    // Undecodable on purpose: `fit_image_to_budget` fails open and leaves these
    // alone, so this exercises the budget cap by itself rather than the JPEG re-encode.
    fn image(tag: char) -> String {
        format!(
            "data:image/png;base64,{}",
            tag.to_string().repeat(1_572_864)
        )
    }
    fn turn(images: &[char]) -> Value {
        let content: Vec<Value> = images
            .iter()
            .map(|tag| json!({"type": "input_image", "image_url": image(*tag)}))
            .collect();
        json!({
            "model": "qwen/qwen3.8-max",
            "input": content.into_iter().enumerate().map(|(index, part)| json!({
                "role": "user",
                "content": [{"type": "input_text", "text": format!("step {index}")}, part],
            })).collect::<Vec<_>>(),
            "stream": true,
            "tools": [],
            "tool_choice": "auto",
            "parallel_tool_calls": false
        })
    }

    let first = normalize_request(turn(&['a', 'b']), &model()).unwrap();
    let second = normalize_request(turn(&['a', 'b', 'c']), &model()).unwrap();

    // The whole shared prefix, not just the image: anything that differs truncates the cache
    // at that point, and an assertion on one field would miss a regression in a neighbour.
    let shared = first["input"].as_array().unwrap().len();
    assert_eq!(shared, 2, "the first request should hold both of its turns");
    for index in 0..shared {
        assert_eq!(
            first["input"][index], second["input"][index],
            "input[{index}] must be identical in both requests"
        );
    }
    // Undecodable fixtures are passed through, so this also pins that fail-open path: the
    // ladder must not touch an image it cannot measure.
    assert_eq!(
        second["input"][0]["content"][1]["type"], "input_image",
        "the oldest image should still be an image after another was appended"
    );
}

/// The JPEG re-encode is not the churn source, so a fix can leave it alone.
///
/// It runs over every historical image on every request, which would break the prefix
/// just as effectively if it were not byte-stable. It re-encodes from the item's
/// original bytes at a fixed quality, so it is not — worth pinning, because the
/// alternative would make the cache unrecoverable rather than merely truncated.
#[test]
fn re_encoding_the_same_history_image_is_byte_stable() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;

    // Noise rather than flat colour: a compressible image would encode below the
    // threshold and never exercise the re-encode at all.
    let mut pixels = image::RgbImage::new(2048, 2048);
    for (x, y, pixel) in pixels.enumerate_pixels_mut() {
        *pixel = image::Rgb([(x % 251) as u8, (y % 241) as u8, ((x * y) % 239) as u8]);
    }
    let mut png = Vec::new();
    image::DynamicImage::ImageRgb8(pixels)
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .unwrap();
    let source = format!("data:image/png;base64,{}", STANDARD.encode(&png));
    assert!(
        source.len() > 512 * 1024,
        "the fixture must be large enough that re-encoding it is a real shrink"
    );

    let decoded = decode_data_url_image(&source).expect("fixture should decode");
    let first = encode_image_data_url(&decoded, crate::qwen::QWEN_IMAGE_MAX_DIMENSION, 82);
    let second = encode_image_data_url(&decoded, crate::qwen::QWEN_IMAGE_MAX_DIMENSION, 82);
    assert_eq!(
        first, second,
        "re-encoding must be byte-stable across requests"
    );
    assert!(first.is_some(), "an oversized image should re-encode");
}

/// A request DashScope would reject is refused here, with something the user can act on.
///
/// Measured against the live API: 4.86 MiB of images is accepted and 6.48 MiB comes back as
/// `BadRequest.TooLarge: Exceeded limit on max bytes to request body : 6291456`. The removed
/// image budget used to shrink history to avoid this, which bought one request at the cost of
/// the prefix cache on every turn after it.
#[test]
fn a_request_over_the_body_limit_is_refused_rather_than_trimmed() {
    fn request_with(padding: usize) -> Value {
        json!({
            "model": "qwen/qwen3.8-max",
            "input": [{"role": "user", "content": [
                {"type": "input_text", "text": "x".repeat(padding)}
            ]}],
            "stream": true,
            "tools": [],
            "tool_choice": "auto",
            "parallel_tool_calls": false
        })
    }

    assert!(
        normalize_request(request_with(1024), &model()).is_ok(),
        "an ordinary request must still go through"
    );
    let error = normalize_request(
        request_with(crate::qwen::QWEN_MAX_REQUEST_BODY_BYTES + 1),
        &model(),
    )
    .expect_err("a body past the provider's limit must not be sent");
    assert!(
        error.to_string().contains("request body limit"),
        "the error should say what is wrong, got: {error}"
    );
}

#[test]
fn strips_openai_function_extensions_without_blocking_the_tool() {
    let request = json!({
        "model": "qwen/qwen3.8-max",
        "input": "use the tool",
        "stream": true,
        "tools": [{
            "type": "function",
            "name": "inspect",
            "description": "Inspect data",
            "parameters": {"type": "object", "properties": {}},
            "strict": true,
            "defer_loading": true,
            "output_schema": {"type": "object"}
        }],
        "tool_choice": "auto",
        "parallel_tool_calls": false
    });

    let normalized = normalize_request(request, &model()).unwrap();
    assert_eq!(normalized["tools"].as_array().unwrap().len(), 1);
    assert_eq!(normalized["tools"][0]["name"], "inspect");
    for field in ["strict", "defer_loading", "output_schema"] {
        assert_eq!(normalized["tools"][0].get(field), None);
    }
}

#[test]
fn drops_unsupported_tool_search_without_blocking_text_chat() {
    let request = json!({
        "model": "qwen/qwen3.8-max",
        "input": "hi",
        "stream": true,
        "tools": [{
            "type": "tool_search",
            "execution": "client",
            "description": "Search deferred tools",
            "parameters": {
                "type": "object",
                "properties": {"query": {"type": "string"}},
                "required": ["query"]
            }
        }],
        "tool_choice": "auto",
        "parallel_tool_calls": false
    });

    let normalized = normalize_request(request, &model()).unwrap();
    assert_eq!(normalized.get("tools"), None);
    assert_eq!(normalized.get("tool_choice"), None);
    assert_eq!(normalized.get("parallel_tool_calls"), None);
}

#[test]
fn flattens_namespace_tools_and_aliases_namespaced_history() {
    let request = json!({
        "model": "qwen/qwen3.8-max",
        "input": [{
            "type": "function_call",
            "name": "run",
            "namespace": "web",
            "call_id": "call-1",
            "arguments": "{\"q\":\"gpu\"}"
        }, {
            "type": "function_call_output",
            "call_id": "call-1",
            "output": "result"
        }],
        "stream": true,
        "tools": [{
            "type": "namespace",
            "name": "web",
            "description": "Web tools",
            "tools": [{
                "type": "function",
                "name": "run",
                "description": "Search the web",
                "parameters": {
                    "type": "object",
                    "properties": {"q": {"type": "string"}},
                    "required": ["q"]
                },
                "strict": false,
                "defer_loading": false
            }]
        }],
        "tool_choice": "auto",
        "parallel_tool_calls": false
    });

    let normalized = normalize_request(request, &model()).unwrap();
    assert_eq!(normalized["tools"].as_array().unwrap().len(), 1);
    assert_eq!(normalized["tools"][0]["type"], "function");
    let alias = normalized["tools"][0]["name"].as_str().unwrap();
    assert!(alias.starts_with("catalyst_ns_"));
    assert_eq!(normalized["input"][0]["name"], alias);
    assert_eq!(normalized["input"][0].get("namespace"), None);
}

#[test]
fn restores_namespaced_function_calls_in_stream_events() {
    let alias = namespaced_function_alias("web", "run");
    let aliases = BTreeMap::from([(
        alias.clone(),
        DirectFunctionTarget {
            namespace: "web".to_string(),
            name: "run".to_string(),
        },
    )]);
    for mut event in [
        json!({
            "type": "response.output_item.added",
            "item": {
                "type": "function_call",
                "name": alias,
                "call_id": "call-1",
                "arguments": ""
            }
        }),
        json!({
            "type": "response.completed",
            "response": {"output": [{
                "type": "function_call",
                "name": namespaced_function_alias("web", "run"),
                "call_id": "call-1",
                "arguments": "{\"q\":\"gpu\"}"
            }]}
        }),
    ] {
        restore_function_aliases(&mut event, &aliases);
        let item = event
            .get("item")
            .or_else(|| event.pointer("/response/output/0"))
            .unwrap();
        assert_eq!(item["name"], "run");
        assert_eq!(item["namespace"], "web");
    }
}

#[tokio::test]
async fn policy_restores_namespaced_calls_before_codex_consumes_the_stream() {
    let alias = namespaced_function_alias("web", "run");
    let aliases = BTreeMap::from([(
        alias.clone(),
        DirectFunctionTarget {
            namespace: "web".to_string(),
            name: "run".to_string(),
        },
    )]);
    let payload = format!(
        concat!(
            "data: {{\"type\":\"response.output_item.added\",\"item\":",
            "{{\"type\":\"function_call\",\"name\":\"{}\",",
            "\"call_id\":\"call-1\",\"arguments\":\"\"}}}}\n\n",
            "data: {{\"type\":\"response.completed\",\"response\":{{\"output\":[",
            "{{\"type\":\"function_call\",\"name\":\"{}\",",
            "\"call_id\":\"call-1\",\"arguments\":\"{{}}\"}}]}}}}\n\n"
        ),
        alias, alias
    );
    let response = StreamResponse {
        status: StatusCode::OK,
        headers: HeaderMap::new(),
        bytes: Box::pin(stream::iter([Ok(Bytes::from(payload))])),
    };
    let guarded = QwenPolicy::new(crate::qwen::API_BASE_URL)
        .guard_stream(
            response,
            DirectResponsesStreamContext {
                function_aliases: aliases,
            },
        )
        .await
        .unwrap();
    let chunks = guarded.bytes.collect::<Vec<_>>().await;
    let output = chunks
        .into_iter()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
        .concat();
    let output = String::from_utf8(output).unwrap();
    assert!(output.contains("\"name\":\"run\""));
    assert!(output.contains("\"namespace\":\"web\""));
    assert!(!output.contains(&alias));
}

#[tokio::test]
async fn policy_accepts_multiple_function_calls_in_one_response() {
    let first_alias = namespaced_function_alias("skills", "read");
    let second_alias = namespaced_function_alias("web", "run");
    let aliases = BTreeMap::from([
        (
            first_alias.clone(),
            DirectFunctionTarget {
                namespace: "skills".to_string(),
                name: "read".to_string(),
            },
        ),
        (
            second_alias.clone(),
            DirectFunctionTarget {
                namespace: "web".to_string(),
                name: "run".to_string(),
            },
        ),
    ]);
    let payload = format!(
        concat!(
            "data: {{\"type\":\"response.output_item.added\",\"item\":",
            "{{\"type\":\"function_call\",\"id\":\"item-1\",\"name\":\"{}\",",
            "\"call_id\":\"call-1\",\"arguments\":\"\"}}}}\n\n",
            "data: {{\"type\":\"response.output_item.done\",\"item\":",
            "{{\"type\":\"function_call\",\"id\":\"item-1\",\"name\":\"{}\",",
            "\"call_id\":\"call-1\",\"arguments\":\"{{}}\"}}}}\n\n",
            "data: {{\"type\":\"response.output_item.added\",\"item\":",
            "{{\"type\":\"function_call\",\"id\":\"item-2\",\"name\":\"{}\",",
            "\"call_id\":\"call-2\",\"arguments\":\"\"}}}}\n\n",
            "data: {{\"type\":\"response.output_item.done\",\"item\":",
            "{{\"type\":\"function_call\",\"id\":\"item-2\",\"name\":\"{}\",",
            "\"call_id\":\"call-2\",\"arguments\":\"{{}}\"}}}}\n\n",
            "data: {{\"type\":\"response.completed\",\"response\":{{\"output\":[",
            "{{\"type\":\"function_call\",\"id\":\"item-1\",\"name\":\"{}\",",
            "\"call_id\":\"call-1\",\"arguments\":\"{{}}\"}},",
            "{{\"type\":\"function_call\",\"id\":\"item-2\",\"name\":\"{}\",",
            "\"call_id\":\"call-2\",\"arguments\":\"{{}}\"}}]}}}}\n\n"
        ),
        first_alias, first_alias, second_alias, second_alias, first_alias, second_alias,
    );
    let response = StreamResponse {
        status: StatusCode::OK,
        headers: HeaderMap::new(),
        bytes: Box::pin(stream::iter([Ok(Bytes::from(payload))])),
    };
    let guarded = QwenPolicy::new(crate::qwen::API_BASE_URL)
        .guard_stream(
            response,
            DirectResponsesStreamContext {
                function_aliases: aliases,
            },
        )
        .await
        .unwrap();
    let mut stream = guarded.bytes;
    let mut output = Vec::new();
    while let Some(chunk) = stream.next().await {
        output.extend_from_slice(&chunk.unwrap());
    }

    assert!(!output.is_empty());
}

#[tokio::test]
async fn policy_accepts_qwen_reasoning_text_stream_events() {
    let payload = concat!(
        "data: {\"type\":\"response.created\"}\n\n",
        "data: {\"type\":\"response.reasoning_text.delta\",\"delta\":\"thinking\"}\n\n",
        "data: {\"type\":\"response.reasoning_text.done\",\"text\":\"thinking\"}\n\n",
        "data: {\"type\":\"response.completed\",\"response\":{\"output\":[]}}\n\n",
    );
    let response = StreamResponse {
        status: StatusCode::OK,
        headers: HeaderMap::new(),
        bytes: Box::pin(stream::iter([Ok(Bytes::from_static(payload.as_bytes()))])),
    };
    let guarded = QwenPolicy::new(crate::qwen::API_BASE_URL)
        .guard_stream(response, DirectResponsesStreamContext::default())
        .await
        .unwrap();
    let chunks = guarded.bytes.collect::<Vec<_>>().await;

    chunks.into_iter().collect::<Result<Vec<_>, _>>().unwrap();
}

#[test]
fn rejects_unsupported_semantics_without_echoing_values() {
    const SECRET: &str = "seeded-qwen-secret-marker-7f3c";
    for (path, request) in [
        (
            "text.format",
            json!({
                "model": "qwen/qwen3.8-max", "input": "x", "stream": true,
                "text": {"format": {"type": "json_schema", "name": SECRET}}
            }),
        ),
        (
            "parallel_tool_calls",
            json!({
                "model": "qwen/qwen3.8-max", "input": SECRET, "stream": true,
                "tools": [{"type": "function", "name": "x", "parameters": {"type": "object"}}],
                "parallel_tool_calls": true
            }),
        ),
        (
            "unexpected",
            json!({
                "model": "qwen/qwen3.8-max", "input": SECRET, "stream": true,
                "unexpected": SECRET
            }),
        ),
    ] {
        let error = normalize_request(request, &model()).unwrap_err();
        assert!(
            error
                .message()
                .starts_with("Qwen request is not supported:")
        );
        assert!(error.message().contains(path));
        assert!(!format!("{error:?}\n{error}").contains(SECRET));
    }
}

#[test]
fn accepts_all_documented_reasoning_efforts_and_sampling_ranges() {
    for effort in ["none", "minimal", "low", "medium", "high", "xhigh", "max"] {
        normalize_request(
            json!({
                "model": "qwen/qwen3.8-max", "input": "x", "stream": true,
                "reasoning": {"effort": effort}
            }),
            &model(),
        )
        .unwrap();
    }
    for request in [
        json!({"model":"qwen/qwen3.8-max","input":"x","stream":true,"temperature":0.0}),
        json!({"model":"qwen/qwen3.8-max","input":"x","stream":true,"temperature":1.999}),
        json!({"model":"qwen/qwen3.8-max","input":"x","stream":true,"top_p":0.01}),
        json!({"model":"qwen/qwen3.8-max","input":"x","stream":true,"top_p":1.0}),
    ] {
        normalize_request(request, &model()).unwrap();
    }
}

#[test]
fn moves_function_output_images_into_an_adjacent_user_message() {
    let normalized = normalize_request(
        json!({
            "model": "qwen/qwen3.8-max",
            "stream": true,
            "input": [{
                "type": "function_call_output",
                "call_id": "call-1",
                "output": [
                    {"type":"input_text","text":"result"},
                    {"type":"input_image","image_url":"data:image/jpeg;base64,aW1hZ2U="}
                ]
            }]
        }),
        &model(),
    )
    .unwrap();
    assert_eq!(
        normalized["input"][0]["output"],
        json!([{"type":"input_text","text":"result"}])
    );
    assert_eq!(normalized["input"][1]["role"], "user");
    assert_eq!(normalized["input"][1]["content"][0]["type"], "input_image");
}

#[test]
fn image_only_function_output_stays_an_array_when_image_is_relocated() {
    let normalized = normalize_request(
        json!({
            "model": "qwen/qwen3.8-max",
            "stream": true,
            "input": [{
                "type": "function_call_output",
                "call_id": "call-1",
                "output": [{
                    "type":"input_image",
                    "image_url":"data:image/jpeg;base64,aW1hZ2U="
                }]
            }]
        }),
        &model(),
    )
    .unwrap();

    assert_eq!(
        normalized["input"],
        json!([
            {"type":"function_call_output","call_id":"call-1","output":[]},
            {"type":"message","role":"user","content":[{
                "type":"input_image",
                "image_url":"data:image/jpeg;base64,aW1hZ2U="
            }]}
        ])
    );
}

#[test]
fn relocates_multiple_images_once_in_order() {
    let request = json!({
        "model": "qwen/qwen3.8-max",
        "stream": true,
        "input": [{
            "type": "function_call_output",
            "call_id": "call-1",
            "output": [
                {"type":"input_text","text":"result"},
                {"type":"input_image","image_url":"data:image/png;base64,YQ=="},
                {"type":"input_image","image_url":"data:image/png;base64,Yg=="}
            ]
        }]
    });
    let once = normalize_request(request, &model()).unwrap();
    let mut second_pass = once.clone();
    second_pass["model"] = json!("qwen/qwen3.8-max");
    let twice = normalize_request(second_pass, &model()).unwrap();

    assert_eq!(
        once["input"][1]["content"],
        json!([
            {"type":"input_image","image_url":"data:image/png;base64,YQ=="},
            {"type":"input_image","image_url":"data:image/png;base64,Yg=="}
        ])
    );
    assert_eq!(twice["input"], once["input"]);
}

#[test]
fn prepares_fresh_qwen_headers_url_and_snapshot_model() {
    const SECRET: &str = "qwen-policy-secret-marker";
    let mut request = Request::new(
        Method::GET,
        "https://catalyst.invalid/v1/responses".to_string(),
    )
    .with_json(&json!({
        "model":"qwen/qwen3.8-max", "input":"hello", "stream":true
    }));
    request.headers.insert(
        http::header::AUTHORIZATION,
        HeaderValue::from_static("Bearer stale"),
    );
    request
        .headers
        .insert(http::header::COOKIE, HeaderValue::from_static("private=1"));
    request.headers.insert(
        http::header::HOST,
        HeaderValue::from_static("catalyst.invalid"),
    );
    let prepared = QwenPolicy::new(crate::qwen::API_BASE_URL)
        .prepare(direct_request(request, SECRET))
        .unwrap();
    assert!(!format!("{prepared:?}").contains(SECRET));
    assert_eq!(prepared.request.method, Method::POST);
    assert_eq!(prepared.request.url, crate::qwen::RESPONSES_URL);
    // Exactly these three, replacing whatever the caller sent: the header set is rebuilt rather
    // than extended, so a stale Host or a caller's compression header cannot ride along.
    assert_eq!(prepared.request.headers.len(), 3);
    assert_eq!(
        prepared.request.headers[http::header::CONTENT_TYPE],
        "application/json"
    );
    assert_eq!(
        prepared.request.headers["x-dashscope-session-cache"],
        "enable"
    );
    assert_eq!(
        prepared.request.headers[http::header::AUTHORIZATION].as_bytes(),
        format!("Bearer {SECRET}").as_bytes()
    );
    let Some(RequestBody::Json(body)) = prepared.request.body else {
        panic!("expected JSON body");
    };
    assert_eq!(body["model"], "qwen3.8-max");
}

#[test]
fn flash_floating_alias_is_normalized_for_direct_responses() {
    let catalog = crate::catalog::parse_provider_catalog_toml(
        r#"
version = 2

[model_roles]
compact = "qwen/qwen3.8-flash"
title = "qwen/qwen3.8-flash"
schedule_text = "qwen/qwen3.8-flash"
schedule_vision = "qwen/qwen3.8-flash"

[[providers]]
id = "qwen"
display_name = "Qwen"
base_url = "https://dashscope.aliyuncs.com/compatible-mode/v1"
credential_env = "CATALYST_QWEN_API_KEY"
transport = "responses"
policy_id = "qwen-responses"

[[providers.models]]
id = "qwen/qwen3.8-flash"
display_name = "Qwen 3.8 Flash"
description = "Fast multimodal Qwen model"
upstream_model_id = "qwen3.8-flash"
is_default = true

[providers.models.capabilities]
context_window = 131072
max_output_tokens = 32768
supports_images = true
supports_parallel_tool_calls = true
supports_search_tool = false
supports_reasoning_summaries = false
reasoning_efforts = ["high", "custom:max"]
"#,
        "",
    )
    .unwrap();
    let flash = catalog
        .providers
        .iter()
        .flat_map(|definition| definition.models.iter())
        .find(|model| model.id.as_str() == "qwen/qwen3.8-flash")
        .expect("Qwen3.8 Flash should be registered");
    let request = Request::new(
        Method::POST,
        "https://catalyst.invalid/v1/responses".to_string(),
    )
    .with_json(&json!({
        "model": "qwen/qwen3.8-flash",
        "input": [{"role": "user", "content": [{
            "type": "input_image",
            "image_url": "data:image/png;base64,aW1hZ2U="
        }]}],
        "stream": true,
        "reasoning": {"effort": "max"}
    }));

    let prepared = QwenPolicy::new(crate::qwen::API_BASE_URL)
        .prepare(direct_request_with_model(
            request,
            "flash-secret",
            flash.clone(),
        ))
        .unwrap();
    let Some(RequestBody::Json(body)) = prepared.request.body else {
        panic!("expected JSON body");
    };
    assert_eq!(body["model"], "qwen3.8-flash");
    assert_eq!(body["reasoning"]["effort"], "max");
    assert_eq!(body["input"][0]["content"][0]["type"], "input_image");
}

#[test]
fn sanitizes_upstream_errors() {
    const SECRET: &str = "qwen-upstream-secret-marker";
    let policy = QwenPolicy::new(crate::qwen::API_BASE_URL);
    for status in [
        StatusCode::UNAUTHORIZED,
        StatusCode::FORBIDDEN,
        StatusCode::NOT_FOUND,
        StatusCode::TOO_MANY_REQUESTS,
        StatusCode::INTERNAL_SERVER_ERROR,
    ] {
        let mapped = policy.map_error(TransportError::Http {
            status,
            url: Some(format!("https://provider.invalid/?token={SECRET}")),
            headers: None,
            body: Some(format!(
                r#"{{"code":"InvalidParameter","api_key":"{SECRET}","message":"Qwen request failed"}}"#
            )),
        });
        let rendered = format!("{mapped:?}\n{mapped}");
        assert!(!rendered.contains(SECRET));
        assert!(rendered.contains("InvalidParameter"));
        assert!(rendered.contains("Qwen request failed"));
        assert!(matches!(mapped, TransportError::Http { status: mapped, .. } if mapped == status));
    }
}

#[test]
fn mapped_external_error_body_is_unchanged() {
    let mapped = QwenPolicy::new(crate::qwen::API_BASE_URL).map_error(TransportError::Http {
        status: StatusCode::BAD_REQUEST,
        url: Some("https://provider.invalid/private-path".to_string()),
        headers: Some(HeaderMap::new()),
        body: Some(r#"{"code":"InvalidParameter","message":"image too large"}"#.to_string()),
    });

    let TransportError::Http {
        status,
        url,
        headers,
        body,
    } = mapped
    else {
        panic!("expected mapped HTTP error");
    };
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(url.is_none());
    assert!(headers.is_none());
    assert_eq!(
        body.as_deref(),
        Some(
            r#"The model service request failed. [400: {"code":"InvalidParameter","message":"image too large"}]"#
        )
    );
}

fn direct_request(codex_request: Request, secret: &str) -> DirectResponsesRequest {
    direct_request_with_model(codex_request, secret, model())
}

fn direct_request_with_model(
    codex_request: Request,
    secret: &str,
    model: ModelSpec,
) -> DirectResponsesRequest {
    DirectResponsesRequest {
        model,
        provider: ProviderSpec {
            id: ProviderId::new("qwen").unwrap(),
            display_name: "Qwen".to_string(),
            credential_env: "CATALYST_QWEN_API_KEY".to_string(),
            transport: ProviderTransport::DirectResponses {
                policy_id: DirectResponsesPolicyId::new(crate::qwen::POLICY_ID).unwrap(),
            },
            kind: ProviderKind::ModelProvider,
            validation_policy: CredentialValidationPolicy::Eager,
        },
        credential: SensitiveString::new(secret.to_string()),
        codex_request,
    }
}

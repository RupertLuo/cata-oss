//! Synthetic offline evidence, not captured Qwen service responses.
//! Exercises the production transport, Qwen policy and Core incremental state machine.

use std::sync::{Arc, Mutex};

use bytes::Bytes;
use catalyst_runtime::adapter::AdapterRegistry;
use catalyst_runtime::credential_resolver::{CredentialResolver, EnvironmentSource};
use catalyst_runtime::credential_store::KeychainCredentialStore;
use catalyst_runtime::direct_responses::{DirectResponsesPolicy, DirectResponsesRegistry};
use catalyst_runtime::model_catalog::{
    build_model_catalog, build_model_runtime_policies, catalyst_model_provider,
};
use catalyst_runtime::qwen::policy::QwenPolicy;
use catalyst_runtime::redaction::{sanitize_external_diagnostic_text, upstream_status_message};
use catalyst_runtime::transport::CatalystTransport;
use codex_client::{HttpTransportHandle, RequestBody, StreamResponse, TransportError};
use codex_core::test_support::{
    TestCodexResponsesRequestKind, default_http_client_factory, responses_metadata,
};
use codex_core::{ModelClient, Prompt, ResponseEvent};
use codex_keyring_store::tests::MockKeyringStore;
use codex_login::auth::AgentIdentityAuthPolicy;
use codex_otel::SessionTelemetry;
use codex_protocol::ThreadId;
use codex_protocol::config_types::ReasoningSummary;
use codex_protocol::error::CodexErrorDetails;
use codex_protocol::models::{ContentItem, ResponseItem};
use codex_protocol::protocol::SessionSource;
use codex_rollout_trace::InferenceTraceContext;
use futures::StreamExt;
use http::{HeaderMap, StatusCode};
use serde_json::{Value, json};

#[derive(Debug)]
struct SyntheticEnvironment;

impl EnvironmentSource for SyntheticEnvironment {
    fn value(&self, name: &str) -> Option<String> {
        (name == "S4_SYNTHETIC_KEY").then(|| "synthetic-fixture-credential".to_owned())
    }
}

fn http_error(status: StatusCode, body: &str) -> TransportError {
    TransportError::Http {
        status,
        url: Some("https://qwen.invalid/responses?token=synthetic-url-secret".to_owned()),
        headers: Some(HeaderMap::from_iter([(
            http::header::AUTHORIZATION,
            http::HeaderValue::from_static("Bearer synthetic-header-secret"),
        )])),
        body: Some(body.to_owned()),
    }
}

// A single exact test intentionally runs the small comparison matrix sequentially.
// Recognized invalidation must recover through the production consumer.
#[tokio::test]
async fn synthetic_policy_to_core_fallback_matrix() {
    let marker = "previous_response_id not found";
    let cases = [
        ("json_redaction_400", 400, r#"{"error":{"message":"previous_response_id not found","api_key":"synthetic-body-secret"}}"#.to_owned(), true),
        ("inline_redaction_404", 404, format!("Bearer synthetic-body-secret {marker}"), true),
        ("code_only_404", 404, r#"{"code":"previous_response_not_found"}"#.to_owned(), true),
        ("marker_ends_at_600", 400, format!("{}{marker}", "界".repeat(600 - marker.chars().count())), true),
        ("marker_cut_at_600", 400, format!("{}{marker}", "界".repeat(601 - marker.chars().count())), true),
        ("marker_after_600", 404, format!("{}{marker}", "界".repeat(600)), true),
        ("nested_code_400", 400, r#"{"error":{"code":"PREVIOUS_RESPONSE_NOT_FOUND"}}"#.to_owned(), true),
        ("top_param_400", 400, r#"{"param":"previous_response_id","message":"NOT FOUND"}"#.to_owned(), true),
        ("nested_param_404", 404, r#"{"error":{"param":"previous_response_id","message":"Not Found"}}"#.to_owned(), true),
        ("text_underscore_400", 400, "PREVIOUS_RESPONSE_ID NOT_FOUND".to_owned(), true),
        ("unknown_code_404", 404, r#"{"code":"previous_response_expired"}"#.to_owned(), false),
        ("unknown_param_400", 400, r#"{"param":"response_id","message":"not found"}"#.to_owned(), false),
        ("wrong_status_422", 422, marker.to_owned(), false),
        ("image_baseline_404", 404, r#"{"code":"previous_response_not_found"}"#.to_owned(), true),
        ("full_also_invalid", 404, r#"{"code":"previous_response_not_found"}"#.to_owned(), true),
        ("unrelated_404", 404, "model not found".to_owned(), false),
        ("wrong_status_403", 403, marker.to_owned(), false),
    ];
    for (name, status, raw_body, expect_fallback) in cases {
        let fail_full = name == "full_also_invalid";
        let image_baseline = name == "image_baseline_404";
        let status = StatusCode::from_u16(status).unwrap();
        let policy = QwenPolicy::new("https://qwen.invalid");
        let mapped = policy.map_error(http_error(status, &raw_body));
        let TransportError::Http {
            status: mapped_status,
            url,
            headers,
            body,
        } = mapped
        else {
            panic!("{name}: HTTP status must survive policy mapping");
        };
        let mapped_body = body.unwrap();
        assert_eq!(mapped_status, status);
        assert!(url.is_none() && headers.is_none(), "{name}");
        let sanitized = sanitize_external_diagnostic_text(&raw_body);
        let prefix = if expect_fallback {
            "previous_response_id not found; "
        } else {
            ""
        };
        let detail: String = prefix.chars().chain(sanitized.chars()).take(600).collect();
        assert!(detail.chars().count() <= 600, "{name}");
        assert_eq!(
            mapped_body,
            format!(
                "{} [{}: {detail}]",
                upstream_status_message(status.as_u16()),
                status.as_u16()
            )
        );
        assert!(!mapped_body.contains("synthetic-body-secret"), "{name}");
        if name.contains("redaction") {
            assert!(mapped_body.contains("[REDACTED]"), "{name}");
        }

        let catalog = catalyst_runtime::catalog::parse_provider_catalog_toml(
            r#"
version = 2
[model_roles]
compact = "qwen/synthetic"
title = "qwen/synthetic"
schedule_text = "qwen/synthetic"
schedule_vision = "qwen/synthetic"
[[providers]]
id = "qwen"
display_name = "Synthetic Qwen"
base_url = "https://qwen.invalid"
credential_env = "S4_SYNTHETIC_KEY"
transport = "responses"
policy_id = "qwen-openai-responses"
[[providers.models]]
id = "qwen/synthetic"
display_name = "Synthetic"
upstream_model_id = "synthetic"
is_default = true
[providers.models.capabilities]
context_window = 272000
max_output_tokens = 65536
supports_images = true
reasoning_efforts = ["high"]
"#,
            "synthetic instructions",
        )
        .unwrap();
        let registry = Arc::new(catalog.registry().unwrap());
        let model = build_model_catalog(&registry)
            .unwrap()
            .unwrap()
            .models
            .remove(0);
        let runtime_policies = build_model_runtime_policies(&registry);
        let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
        let captured = Arc::clone(&requests);
        let upstream = HttpTransportHandle::new(
            |_| async { panic!("offline fixture must use streaming transport") },
            move |request| {
                let captured = Arc::clone(&captured);
                let raw_body = raw_body.clone();
                async move {
                    assert_eq!(request.url, "https://qwen.invalid/responses");
                    let body = match request.body.unwrap() {
                        RequestBody::Json(value) => value,
                        RequestBody::EncodedJson(value) => {
                            serde_json::from_slice(value.as_bytes()).unwrap()
                        }
                        RequestBody::Raw(_) => panic!("expected JSON request"),
                    };
                    assert_eq!(body["model"], "synthetic");
                    let index = {
                        let mut captured = captured.lock().unwrap();
                        captured.push(body);
                        captured.len()
                    };
                    assert!(
                        index <= if image_baseline { 4 } else { 3 },
                        "fallback must be bounded"
                    );
                    if index == 2 || (index == 3 && fail_full) {
                        return Err(http_error(status, &raw_body));
                    }
                    let id = if index == 1 {
                        "resp-first"
                    } else {
                        "resp-recovered"
                    };
                    let events = [
                        json!({"type":"response.created","response":{"id":id,"status":"in_progress","output":[]}}),
                        json!({"type":"response.completed","response":{"id":id,"status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}),
                    ];
                    let sse: String = events
                        .iter()
                        .map(|event| {
                            format!(
                                "event: {}\ndata: {event}\n\n",
                                event["type"].as_str().unwrap()
                            )
                        })
                        .collect();
                    Ok(StreamResponse {
                        status: StatusCode::OK,
                        headers: HeaderMap::new(),
                        bytes: Box::pin(futures::stream::iter([Ok(Bytes::from(sse))])),
                    })
                }
            },
        );
        let transport = CatalystTransport::new(
            registry,
            Arc::new(AdapterRegistry::new(vec![]).unwrap()),
            Arc::new(DirectResponsesRegistry::new(vec![Arc::new(policy)]).unwrap()),
            Arc::new(CredentialResolver::new(
                Arc::new(SyntheticEnvironment),
                Arc::new(KeychainCredentialStore::new(Arc::new(
                    MockKeyringStore::default(),
                ))),
            )),
            upstream,
        )
        .into_handle();
        let thread_id = ThreadId::new();
        let client = ModelClient::new(
            None,
            AgentIdentityAuthPolicy::JwtOnly,
            thread_id,
            catalyst_model_provider(),
            SessionSource::Cli,
            "s4-offline".to_owned(),
            None,
            false,
            false,
            false,
            None,
            false,
            None,
            default_http_client_factory(),
        )
        .with_http_transport(Some(transport))
        .with_model_runtime_policies(runtime_policies);
        let telemetry = SessionTelemetry::new(
            thread_id,
            &model.slug,
            &model.slug,
            None,
            None,
            None,
            "s4-offline".to_owned(),
            false,
            "synthetic".to_owned(),
            SessionSource::Cli,
        );
        let metadata = responses_metadata(
            "s4",
            "s4",
            &thread_id.to_string(),
            Some("turn"),
            "s4".to_owned(),
            &SessionSource::Cli,
            None,
            TestCodexResponsesRequestKind::Turn,
        );
        let mut prompt = Prompt::default();
        if image_baseline {
            // Synthetic completed tool history exercises both image-only and mixed arrays.
            // Remote image URLs remain inert in this in-memory transport fixture.
            prompt.input = serde_json::from_value(json!([
                {"type":"function_call","name":"fixture_image","arguments":"{}","call_id":"image-only"},
                {"type":"function_call_output","call_id":"image-only","output":[
                    {"type":"input_image","image_url":"https://images.invalid/first.png"}
                ]},
                {"type":"function_call","name":"fixture_image","arguments":"{}","call_id":"mixed"},
                {"type":"function_call_output","call_id":"mixed","output":[
                    {"type":"input_text","text":"retained caption"},
                    {"type":"input_image","image_url":"https://images.invalid/second.png"},
                    {"type":"input_image","image_url":"https://images.invalid/third.png"}
                ]}
            ])).unwrap();
        }
        let turns = if image_baseline {
            vec!["first turn", "second turn", "after recovery"]
        } else {
            vec!["first turn", "second turn"]
        };
        for turn in turns {
            prompt.input.push(ResponseItem::Message {
                id: None,
                role: "user".to_owned(),
                content: vec![ContentItem::InputText {
                    text: turn.to_owned(),
                }],
                phase: None,
                internal_chat_message_metadata_passthrough: None,
            });
            let result = client
                .new_session()
                .stream(
                    &prompt,
                    &model,
                    &telemetry,
                    None,
                    ReasoningSummary::None,
                    None,
                    &metadata,
                    &InferenceTraceContext::disabled(),
                )
                .await;
            if turn == "second turn" && (!expect_fallback || fail_full) {
                let error = result.err().expect(
                    "unrecognized invalidation or failed full request must return an error",
                );
                // Display has a separate byte limit; inspect the actual error payload.
                match error.details() {
                    CodexErrorDetails::UnexpectedStatus(response) => {
                        assert_eq!(response.status, status, "{name}");
                        assert_eq!(response.body, mapped_body, "{name}");
                        assert!(response.url.is_none(), "{name}");
                    }
                    CodexErrorDetails::InvalidRequest(message) => {
                        assert_eq!(status, StatusCode::BAD_REQUEST, "{name}");
                        assert_eq!(message, &mapped_body, "{name}");
                    }
                    _ => panic!("{name}: unexpected error category: {error:?}"),
                }
            } else {
                let mut stream = result.unwrap_or_else(|error| panic!("{name}: {error}"));
                let mut completed = false;
                while let Some(event) = stream.next().await {
                    if matches!(event.unwrap(), ResponseEvent::Completed { .. }) {
                        completed = true;
                    }
                }
                assert!(completed, "{name}: baseline/recovery must reach Completed");
            }
        }
        let bodies = requests.lock().unwrap();
        assert_eq!(
            bodies.len(),
            if image_baseline {
                4
            } else if expect_fallback {
                3
            } else {
                2
            },
            "{name}"
        );
        assert!(bodies[0].get("previous_response_id").is_none(), "{name}");
        assert_eq!(bodies[1]["previous_response_id"], "resp-first", "{name}");
        assert_eq!(bodies[1]["input"].as_array().unwrap().len(), 1, "{name}");
        assert!(
            bodies[1]["input"].to_string().contains("second turn"),
            "{name}"
        );
        if expect_fallback {
            assert!(bodies[2].get("previous_response_id").is_none(), "{name}");
            let mut expected = bodies[0]["input"].as_array().unwrap().clone();
            expected.extend(bodies[1]["input"].as_array().unwrap().clone());
            assert_eq!(bodies[2]["input"], json!(expected), "{name}");
        }
        if image_baseline {
            let input = bodies[0]["input"].as_array().unwrap();
            assert_eq!(input[1]["output"], json!([]));
            assert_eq!(input[2]["role"], "user");
            assert_eq!(
                input[2]["content"],
                json!([
                    {"type":"input_image","image_url":"https://images.invalid/first.png"}
                ])
            );
            assert_eq!(
                input[4]["output"],
                json!([
                    {"type":"input_text","text":"retained caption"}
                ])
            );
            assert_eq!(input[5]["role"], "user");
            assert_eq!(
                input[5]["content"],
                json!([
                    {"type":"input_image","image_url":"https://images.invalid/second.png"},
                    {"type":"input_image","image_url":"https://images.invalid/third.png"}
                ])
            );
            // A completed full retry becomes the next baseline; old images are not replayed.
            assert_eq!(bodies[3]["previous_response_id"], "resp-recovered");
            assert_eq!(
                bodies[3]["input"],
                json!([
                    {"type":"message","role":"user","content":[
                        {"type":"input_text","text":"after recovery"}
                    ]}
                ])
            );
        }
        eprintln!(
            "S4 synthetic case={name} status={status} requests={} fallback={expect_fallback} mapped_chars={}",
            bodies.len(),
            mapped_body.chars().count()
        );
    }
}

use crate::direct_responses::DirectResponsesPolicy;
use crate::direct_responses::DirectResponsesRequest;
use crate::direct_responses::DirectResponsesStreamContext;
use crate::direct_responses::DirectStreamFuture;
use crate::direct_responses::PreparedDirectResponsesRequest;
use crate::direct_responses::generic::GenericDirectResponsesPolicy;
use crate::direct_responses::generic::HeaderForwarding;
use crate::direct_responses::sse::map_responses_stream;
use catalyst_credentials::redaction::MODEL_SERVICE;
use catalyst_credentials::redaction::sanitize_external_diagnostic_text;
use catalyst_credentials::redaction::upstream_status_message;
use catalyst_provider_core::ids::DirectResponsesPolicyId;
use codex_client::StreamResponse;
use codex_client::TransportError;
use serde_json::Value;
use std::fmt;

const DIAGNOSTIC_CHAR_LIMIT: usize = 600;

#[derive(Clone)]
pub struct OpenAiPolicy {
    inner: GenericDirectResponsesPolicy,
}

impl OpenAiPolicy {
    pub fn new(base_url: impl Into<String>) -> Self {
        Self {
            inner: GenericDirectResponsesPolicy::new(
                DirectResponsesPolicyId::new(crate::openai::POLICY_ID)
                    .expect("fixed OpenAI policy ID is valid"),
                base_url,
                "OpenAI",
                HeaderForwarding::AllSafe,
                None,
            ),
        }
    }
}

impl fmt::Debug for OpenAiPolicy {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("OpenAiPolicy")
            .field("id", self.inner.id())
            .finish()
    }
}

impl DirectResponsesPolicy for OpenAiPolicy {
    fn id(&self) -> &DirectResponsesPolicyId {
        self.inner.id()
    }

    /// Re-target Codex's own Responses request at OpenAI.
    ///
    /// Unlike the providers that only approximate the Responses API, OpenAI *is* the contract Codex
    /// speaks, so the request body passes through untouched apart from the product model ID. Codex's
    /// own headers are preserved for parity with upstream Codex; only credentials and framing are
    /// re-derived.
    fn prepare(
        &self,
        routed: DirectResponsesRequest,
    ) -> Result<PreparedDirectResponsesRequest, TransportError> {
        self.inner.prepare(routed)
    }

    fn map_error(&self, error: TransportError) -> TransportError {
        match error {
            TransportError::Http {
                status,
                body: raw_body,
                ..
            } => {
                let base = upstream_status_message(status.as_u16());
                // The upstream body is the only signal that separates a bad key from an unavailable
                // model, so it is kept after credential-shaped values are removed.
                let detail = raw_body
                    .as_deref()
                    .map(sanitize_external_diagnostic_text)
                    .map(|raw| raw.chars().take(DIAGNOSTIC_CHAR_LIMIT).collect::<String>())
                    .filter(|raw| !raw.is_empty())
                    .map(|raw| format!(" [{}: {raw}]", status.as_u16()))
                    .unwrap_or_default();
                TransportError::Http {
                    status,
                    url: None,
                    headers: None,
                    body: Some(format!("{base}{detail}")),
                }
            }
            TransportError::Network(_) | TransportError::Connection(_) => {
                TransportError::Network(format!("{MODEL_SERVICE} could not be reached."))
            }
            TransportError::Build(_) => {
                TransportError::Build(format!("{MODEL_SERVICE} request could not be built."))
            }
            TransportError::Timeout => TransportError::Timeout,
            TransportError::RetryLimit => TransportError::RetryLimit,
        }
    }

    /// The response stream is the native Responses protocol Codex already parses, so its structure is
    /// forwarded as-is. Guarding it against a fixed event whitelist — as the approximating providers
    /// do — would turn every new upstream event type into a hard stream failure.
    ///
    /// Only the failure-carrying text is rewritten: those messages are authored upstream, reach the
    /// user verbatim and may contain credential-shaped values.
    fn guard_stream<'a>(
        &'a self,
        response: StreamResponse,
        _context: DirectResponsesStreamContext,
    ) -> DirectStreamFuture<'a> {
        Box::pin(async move { Ok(map_responses_stream(response, sanitize_stream_event)) })
    }
}

/// Redact and bound failure text without changing native error classification.
/// Rate-limit messages retain their full sanitized text: native Codex parses
/// retry delays from any position in that field.
fn sanitize_stream_event(event: &mut Value) {
    const TEXT_FIELDS: &[&str] = &["message", "reason", "detail", "description"];

    fn redact_object(value: &mut Value) {
        let Some(object) = value.as_object_mut() else {
            return;
        };
        let code = object
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let preserves_retry_delay = code == "rate_limit_exceeded";
        let preserves_previous_response = matches!(code, "invalid_prompt" | "bio_policy");
        for field in TEXT_FIELDS {
            if let Some(Value::String(text)) = object.get_mut(*field) {
                let sanitized = sanitize_external_diagnostic_text(text);
                if *field == "message" && preserves_retry_delay {
                    *text = sanitized;
                    continue;
                }
                // Native InvalidRequest recovery also recognizes this marker in
                // message text. Preserve it before discarding a long suffix.
                let marker = if *field == "message"
                    && preserves_previous_response
                    && sanitized.chars().count() > DIAGNOSTIC_CHAR_LIMIT
                    && has_previous_response_marker(&sanitized)
                {
                    "previous_response_id not found; "
                } else {
                    ""
                };
                *text = marker
                    .chars()
                    .chain(sanitized.chars())
                    .take(DIAGNOSTIC_CHAR_LIMIT)
                    .collect();
            }
        }
    }

    redact_object(event.get_mut("error").unwrap_or(&mut Value::Null));
    if let Some(response) = event.get_mut("response") {
        redact_object(response.get_mut("error").unwrap_or(&mut Value::Null));
        redact_object(
            response
                .get_mut("incomplete_details")
                .unwrap_or(&mut Value::Null),
        );
    }
    if event.get("type").and_then(Value::as_str) == Some("error") {
        redact_object(event);
    }
}

// Match native core/client/catalyst/host_http.rs before truncation loses JSON
// shape or a suffix used by InvalidRequest recovery.
fn has_previous_response_marker(text: &str) -> bool {
    if let Ok(value) = serde_json::from_str::<Value>(text) {
        let error = value.get("error").unwrap_or(&value);
        let code = error["code"]
            .as_str()
            .unwrap_or_default()
            .to_ascii_lowercase();
        let message = error["message"]
            .as_str()
            .unwrap_or_default()
            .to_ascii_lowercase();
        if (code.contains("previous_response") && code.contains("not_found"))
            || (error["param"].as_str() == Some("previous_response_id")
                && message.contains("not found"))
        {
            return true;
        }
    }
    let lowered = text.to_ascii_lowercase();
    lowered.contains("previous_response_id")
        && (lowered.contains("not found") || lowered.contains("not_found"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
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
    use codex_protocol::openai_models::ReasoningEffort;
    use codex_utils_sensitive_string::SensitiveString;
    use futures::StreamExt;
    use futures::stream;
    use http::HeaderMap;
    use http::HeaderName;
    use http::HeaderValue;
    use http::Method;
    use http::StatusCode;
    use serde_json::json;

    fn model() -> ModelSpec {
        ModelSpec {
            id: ProductModelId::new("openai/gpt-5.6-terra").unwrap(),
            display_name: "GPT-5.6 Terra".to_string(),
            description: "test".to_string(),
            provider_id: ProviderId::new("openai").unwrap(),
            upstream_model_id: "gpt-5.6-terra".to_string(),
            is_default: false,
            capabilities: ModelCapabilities {
                context_window: 272_000,
                max_output_tokens: 131_072,
                supports_images: true,
                supports_parallel_tool_calls: true,
                supports_search_tool: false,
                supports_reasoning_summaries: true,
                reasoning_efforts: vec![ReasoningEffort::Medium],
                base_instructions: "test".to_string(),
            },
        }
    }

    fn direct_request(codex_request: Request, secret: &str) -> DirectResponsesRequest {
        DirectResponsesRequest {
            model: model(),
            provider: ProviderSpec {
                id: ProviderId::new("openai").unwrap(),
                display_name: "OpenAI".to_string(),
                credential_env: "CATALYST_OPENAI_API_KEY".to_string(),
                transport: ProviderTransport::DirectResponses {
                    policy_id: DirectResponsesPolicyId::new(crate::openai::POLICY_ID).unwrap(),
                },
                kind: ProviderKind::ModelProvider,
                validation_policy: CredentialValidationPolicy::Eager,
            },
            credential: SensitiveString::new(secret.to_string()),
            codex_request,
        }
    }

    #[test]
    fn retargets_the_request_and_snapshots_the_upstream_model() {
        const SECRET: &str = "openai-policy-secret-marker";
        let mut request = Request::new(
            Method::GET,
            "https://catalyst.local.invalid/v1/responses".to_string(),
        )
        .with_json(&json!({
            "model": "openai/gpt-5.6-terra",
            "input": "hello",
            "stream": true,
            "include": ["reasoning.encrypted_content"],
            "tools": [{"type": "namespace", "name": "web", "tools": []}],
            "client_metadata": {"origin": "codex"}
        }));
        request.headers.insert(
            http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer stale"),
        );
        request
            .headers
            .insert(http::header::COOKIE, HeaderValue::from_static("private=1"));
        request.headers.insert(
            HeaderName::from_static("originator"),
            HeaderValue::from_static("codex_cli_rs"),
        );

        let prepared = OpenAiPolicy::new("https://api.openai.com/v1/")
            .prepare(direct_request(request, SECRET))
            .unwrap();

        assert!(!format!("{prepared:?}").contains(SECRET));
        assert_eq!(prepared.request.method, Method::POST);
        assert_eq!(prepared.request.url, "https://api.openai.com/v1/responses");
        assert_eq!(
            prepared.request.headers[http::header::AUTHORIZATION].as_bytes(),
            format!("Bearer {SECRET}").as_bytes()
        );
        assert!(!prepared.request.headers.contains_key(http::header::COOKIE));
        // Codex's own request headers survive, so the upstream sees the same client it would from
        // stock Codex.
        assert_eq!(prepared.request.headers["originator"], "codex_cli_rs");

        let Some(RequestBody::Json(body)) = prepared.request.body else {
            panic!("expected JSON body");
        };
        assert_eq!(body["model"], "gpt-5.6-terra");
        // Everything else is the native contract and must not be rewritten.
        assert_eq!(body["include"][0], "reasoning.encrypted_content");
        assert_eq!(body["tools"][0]["type"], "namespace");
        assert_eq!(body["client_metadata"]["origin"], "codex");
    }

    #[test]
    fn rejects_a_body_that_does_not_select_the_routed_model() {
        let request = Request::new(
            Method::POST,
            "https://catalyst.local.invalid/v1/responses".to_string(),
        )
        .with_json(&json!({"model": "openai/other", "input": "hi", "stream": true}));
        assert!(matches!(
            OpenAiPolicy::new("https://api.openai.com/v1")
                .prepare(direct_request(request, "secret"))
                .unwrap_err(),
            TransportError::Build(_)
        ));
    }

    #[test]
    fn sanitizes_upstream_errors() {
        const SECRET: &str = "openai-upstream-secret-marker";
        let policy = OpenAiPolicy::new("https://api.openai.com/v1");
        for status in [
            StatusCode::UNAUTHORIZED,
            StatusCode::FORBIDDEN,
            StatusCode::TOO_MANY_REQUESTS,
            StatusCode::INTERNAL_SERVER_ERROR,
        ] {
            let mapped = policy.map_error(TransportError::Http {
                status,
                url: Some(format!("https://api.openai.com/?token={SECRET}")),
                headers: None,
                body: None,
            });
            let rendered = format!("{mapped:?}\n{mapped}");
            assert!(!rendered.contains(SECRET));
            assert!(
                matches!(mapped, TransportError::Http { status: mapped, .. } if mapped == status)
            );
        }
    }

    #[test]
    fn keeps_short_diagnostic_identity_while_redacting_credentials() {
        const SECRET: &str = "openai-upstream-api-key-marker";
        let mapped =
            OpenAiPolicy::new("https://api.openai.com/v1").map_error(TransportError::Http {
                status: StatusCode::UNAUTHORIZED,
                url: None,
                headers: None,
                body: Some(
                    json!({
                        "error": "Invalid request for gpt-5.6-sol on api.openai.com",
                        "api_key": SECRET,
                    })
                    .to_string(),
                ),
            });
        let TransportError::Http {
            body: Some(body), ..
        } = mapped
        else {
            panic!("expected an HTTP error with a body");
        };
        assert!(body.starts_with("The model service rejected the configured credential. [401: "));
        assert!(body.contains("Invalid request"));
        let lowered = body.to_ascii_lowercase();
        assert!(lowered.contains("openai"));
        assert!(lowered.contains("gpt-5.6"));
        assert!(!body.contains(SECRET));
        assert!(body.contains("[REDACTED]"));
        assert!(body.len() < 800);
    }

    #[test]
    fn bounds_long_diagnostics_after_redacting_credentials() {
        const SECRET: &str = "openai-upstream-api-key-marker";
        let mapped =
            OpenAiPolicy::new("https://api.openai.com/v1").map_error(TransportError::Http {
                status: StatusCode::UNAUTHORIZED,
                url: None,
                headers: None,
                body: Some(json!({"api_key": SECRET, "detail": "界".repeat(2_000)}).to_string()),
            });
        let TransportError::Http {
            body: Some(body), ..
        } = mapped
        else {
            panic!("expected an HTTP error with a body");
        };
        let prefix = "The model service rejected the configured credential. [401: ";
        assert!(body.starts_with(prefix));
        assert!(body.ends_with(']'));
        assert!(!body.contains(SECRET));
        assert!(body.contains("[REDACTED]"));
        // The wire diagnostic is truncated after sanitizing, in characters rather than bytes.
        // Diagnostic field order must not determine this contract.
        assert_eq!(body.chars().count(), prefix.chars().count() + 600 + 1);
    }

    #[tokio::test]
    async fn keeps_failure_diagnostics_and_redacts_bearer_values() {
        const SECRET: &str = "stream-bearer-secret-marker";
        let payload = format!(
            concat!(
                "event: response.output_item.added\n",
                "data: {{\"type\":\"response.output_item.added\",\"item\":",
                "{{\"type\":\"reasoning\",\"encrypted_content\":\"gAAAA\"}}}}\n\n",
                "data: {{\"type\":\"error\",\"message\":\"OpenAI upstream for gpt-5.6-sol failed with Bearer {}\"}}\n\n",
                "data: {{\"type\":\"response.completed\",\"response\":{{\"output\":[],",
                "\"incomplete_details\":{{\"reason\":\"chatgpt backend overloaded\"}}}}}}\n\n"
            ),
            SECRET
        );
        let response = StreamResponse {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            bytes: Box::pin(stream::iter([Ok(Bytes::from(payload))])),
        };
        let guarded = OpenAiPolicy::new("https://api.openai.com/v1")
            .guard_stream(response, DirectResponsesStreamContext::default())
            .await
            .unwrap();
        let chunks = guarded.bytes.collect::<Vec<_>>().await;
        let output = String::from_utf8(
            chunks
                .into_iter()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
                .concat(),
        )
        .unwrap();

        let lowered = output.to_ascii_lowercase();
        assert!(lowered.contains("openai"));
        assert!(lowered.contains("gpt-5.6"));
        assert!(lowered.contains("chatgpt"));
        assert!(!output.contains(SECRET));
        assert!(output.contains("Bearer [REDACTED]"));
        // Everything Codex parses survives untouched.
        assert!(output.contains("\"encrypted_content\":\"gAAAA\""));
        assert!(output.contains("\"type\":\"response.completed\""));
        assert!(output.contains("upstream for"));
        assert!(output.contains("backend overloaded"));
    }

    #[test]
    fn bounds_stream_failure_text_after_redaction_and_preserves_recovery_markers() {
        let long_detail = format!("Bearer stream-secret {}", "界".repeat(2_000));
        for pointer in [
            "/error",
            "/response/error",
            "/response/incomplete_details",
            "",
        ] {
            let mut event = json!({
                "type": "error",
                "error": {},
                "response": {"error": {}, "incomplete_details": {}}
            });
            let object = event.pointer_mut(pointer).unwrap();
            for field in ["message", "reason", "detail", "description"] {
                object[field] = json!(long_detail);
            }
            sanitize_stream_event(&mut event);
            for field in ["message", "reason", "detail", "description"] {
                let text = event.pointer(pointer).unwrap()[field].as_str().unwrap();
                assert_eq!(text.chars().count(), DIAGNOSTIC_CHAR_LIMIT);
                assert!(!text.contains("stream-secret"));
                assert!(text.contains("[REDACTED]"));
            }
        }

        for code in ["invalid_prompt", "bio_policy"] {
            for message in [
                format!("{long_detail} previous_response_id not found"),
                json!({"error": {"code": "previous_response_not_found", "detail": long_detail}})
                    .to_string(),
            ] {
                let mut event = json!({
                    "type": "response.failed",
                    "response": {"error": {
                        "code": code,
                        "message": message
                    }}
                });
                sanitize_stream_event(&mut event);
                let error = &event["response"]["error"];
                assert_eq!(error["code"], code);
                let message = error["message"].as_str().unwrap();
                assert_eq!(message.chars().count(), DIAGNOSTIC_CHAR_LIMIT);
                assert!(message.starts_with("previous_response_id not found; "));
                assert!(!message.contains("stream-secret"));
            }
        }
    }

    #[test]
    fn stream_rate_limit_message_preserves_retry_delay_beyond_summary_budget() {
        let message = format!(
            "Bearer retry-secret {} Please try again in 11.054s.",
            "界".repeat(2_000)
        );
        let mut event = json!({
            "type": "response.failed",
            "response": {"error": {"code": "rate_limit_exceeded", "message": message}}
        });
        sanitize_stream_event(&mut event);
        let error = &event["response"]["error"];
        assert_eq!(error["code"], "rate_limit_exceeded");
        let sanitized = error["message"].as_str().unwrap();
        assert_eq!(sanitized, sanitize_external_diagnostic_text(&message));
        assert!(sanitized.chars().count() > DIAGNOSTIC_CHAR_LIMIT);
        assert!(sanitized.ends_with("Please try again in 11.054s."));
        assert!(!sanitized.contains("retry-secret"));
    }

    #[tokio::test]
    async fn forwards_the_response_stream_verbatim() {
        let payload = concat!(
            "event: response.output_item.added\n",
            "data: {\"type\":\"response.output_item.added\",\"item\":",
            "{\"type\":\"reasoning\",\"encrypted_content\":\"gAAAA\"}}\n\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"output\":[]}}\n\n"
        );
        let response = StreamResponse {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            bytes: Box::pin(stream::iter([Ok(Bytes::from_static(payload.as_bytes()))])),
        };
        let forwarded = OpenAiPolicy::new("https://api.openai.com/v1")
            .guard_stream(response, DirectResponsesStreamContext::default())
            .await
            .unwrap();
        let chunks = forwarded.bytes.collect::<Vec<_>>().await;
        let output = chunks
            .into_iter()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .concat();
        assert_eq!(String::from_utf8(output).unwrap(), payload);
    }
}

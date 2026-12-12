use crate::direct_responses::DirectResponsesPolicy;
use crate::direct_responses::DirectResponsesRequest;
use crate::direct_responses::DirectResponsesStreamContext;
use crate::direct_responses::DirectStreamFuture;
use crate::direct_responses::PreparedDirectResponsesRequest;
use crate::direct_responses::generic::GenericDirectResponsesPolicy;
use crate::direct_responses::generic::HeaderForwarding;
use crate::direct_responses::sse::map_responses_stream_minimal_on_change;
use catalyst_credentials::redaction::MODEL_SERVICE;
use catalyst_credentials::redaction::upstream_status_message;
use catalyst_provider_core::ids::DirectResponsesPolicyId;
use codex_client::StreamResponse;
use codex_client::TransportError;
use futures::StreamExt;
use serde_json::Map;
use serde_json::Value;
use std::fmt;
use std::sync::Arc;

const FORWARDED_HEADERS: &[&str] = &[
    "accept",
    "content-type",
    "originator",
    "traceparent",
    "tracestate",
    "user-agent",
];
const SAFE_STREAM_FAILURE_CODE: &str = "model_service_error";
const SAFE_STREAM_FAILURE_MESSAGE: &str = "The model service response failed.";

#[derive(Clone)]
pub struct DeepSeekPolicy {
    inner: GenericDirectResponsesPolicy,
}

impl DeepSeekPolicy {
    pub fn new(base_url: impl Into<String>) -> Self {
        Self {
            inner: GenericDirectResponsesPolicy::new(
                DirectResponsesPolicyId::new(crate::deepseek::POLICY_ID)
                    .expect("fixed DeepSeek policy ID is valid"),
                base_url,
                MODEL_SERVICE,
                HeaderForwarding::AllowList(FORWARDED_HEADERS),
                Some(crate::deepseek::MAX_REQUEST_BODY_BYTES),
            ),
        }
    }

    pub fn new_dynamic(base_url: Arc<dyn Fn() -> String + Send + Sync>) -> Self {
        Self {
            inner: GenericDirectResponsesPolicy::new_dynamic(
                DirectResponsesPolicyId::new(crate::deepseek::POLICY_ID)
                    .expect("fixed DeepSeek policy ID is valid"),
                base_url,
                MODEL_SERVICE,
                HeaderForwarding::AllowList(FORWARDED_HEADERS),
                Some(crate::deepseek::MAX_REQUEST_BODY_BYTES),
            ),
        }
    }
}

impl fmt::Debug for DeepSeekPolicy {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("DeepSeekPolicy")
            .field("id", self.inner.id())
            .finish()
    }
}

impl DirectResponsesPolicy for DeepSeekPolicy {
    fn id(&self) -> &DirectResponsesPolicyId {
        self.inner.id()
    }

    fn prepare(
        &self,
        routed: DirectResponsesRequest,
    ) -> Result<PreparedDirectResponsesRequest, TransportError> {
        self.inner.prepare_with(routed, |body| {
            let root = body.as_object_mut().ok_or_else(|| {
                TransportError::Build(format!(
                    "{MODEL_SERVICE} request body must be a JSON object."
                ))
            })?;
            normalize_persistence_fields(root)
        })
    }

    fn map_error(&self, error: TransportError) -> TransportError {
        match error {
            TransportError::Http { status, .. } => TransportError::Http {
                status,
                url: None,
                headers: None,
                body: Some(upstream_status_message(status.as_u16())),
            },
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

    fn guard_stream<'a>(
        &'a self,
        response: StreamResponse,
        _context: DirectResponsesStreamContext,
    ) -> DirectStreamFuture<'a> {
        let policy = self.clone();
        Box::pin(async move {
            let StreamResponse {
                status,
                headers,
                bytes,
            } = map_responses_stream_minimal_on_change(response, redact_stream_event);
            let bytes = bytes.map(move |result| result.map_err(|error| policy.map_error(error)));
            Ok(StreamResponse {
                status,
                headers,
                bytes: Box::pin(bytes),
            })
        })
    }
}

fn normalize_persistence_fields(root: &mut Map<String, Value>) -> Result<(), TransportError> {
    for field in ["store", "background"] {
        match root.get(field) {
            None => {}
            Some(Value::Null | Value::Bool(false)) => {
                root.remove(field);
            }
            Some(_) => return Err(unsupported_persistence()),
        }
    }
    for field in ["prompt_cache_key", "prompt_cache_retention"] {
        root.remove(field);
    }
    if ["previous_response_id", "conversation"]
        .iter()
        .any(|field| root.contains_key(*field))
    {
        return Err(unsupported_persistence());
    }
    Ok(())
}

fn unsupported_persistence() -> TransportError {
    TransportError::Build(format!(
        "{MODEL_SERVICE} request contains unsupported persistence state."
    ))
}

#[cfg(test)]
fn validate_body_size(body: &Value) -> Result<(), TransportError> {
    let encoded_len = serde_json::to_vec(body)
        .map_err(|_| TransportError::Build(format!("{MODEL_SERVICE} request JSON is invalid.")))?
        .len();
    if encoded_len > crate::deepseek::MAX_REQUEST_BODY_BYTES {
        return Err(TransportError::Build(format!(
            "{MODEL_SERVICE} request is too large."
        )));
    }
    Ok(())
}

fn redact_stream_event(event: &mut Value) {
    let Some(event_type) = event.get("type").and_then(Value::as_str) else {
        return;
    };
    let safe_event = match event_type {
        "error" => {
            let mut safe = Map::new();
            safe.insert("type".to_string(), Value::String("error".to_string()));
            safe.insert(
                "code".to_string(),
                Value::String(SAFE_STREAM_FAILURE_CODE.to_string()),
            );
            safe.insert(
                "message".to_string(),
                Value::String(SAFE_STREAM_FAILURE_MESSAGE.to_string()),
            );
            Value::Object(safe)
        }
        "response.failed" => {
            terminal_response_event("response.failed", "error", safe_failure_object())
        }
        "response.incomplete" => {
            let mut details = Map::new();
            details.insert(
                "reason".to_string(),
                Value::String("model_service_incomplete".to_string()),
            );
            terminal_response_event(
                "response.incomplete",
                "incomplete_details",
                Value::Object(details),
            )
        }
        _ => return,
    };
    *event = safe_event;
}

fn terminal_response_event(event_type: &str, field: &str, value: Value) -> Value {
    let mut response = Map::new();
    response.insert(field.to_string(), value);
    let mut event = Map::new();
    event.insert("type".to_string(), Value::String(event_type.to_string()));
    event.insert("response".to_string(), Value::Object(response));
    Value::Object(event)
}

fn safe_failure_object() -> Value {
    let mut error = Map::new();
    error.insert(
        "code".to_string(),
        Value::String(SAFE_STREAM_FAILURE_CODE.to_string()),
    );
    error.insert(
        "message".to_string(),
        Value::String(SAFE_STREAM_FAILURE_MESSAGE.to_string()),
    );
    Value::Object(error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::direct_responses::DirectResponsesPolicy;
    use crate::direct_responses::DirectResponsesRequest;
    use crate::direct_responses::DirectResponsesStreamContext;
    use crate::direct_responses::sse::ResponseRules;
    use crate::direct_responses::sse::guard_responses_stream;
    const DEEPSEEK_MAX_REQUEST_BODY_BYTES: usize = crate::deepseek::MAX_REQUEST_BODY_BYTES;
    const DEEPSEEK_FLASH_PRODUCT_ID: &str = "deepseek/deepseek-flash";
    const DEEPSEEK_FLASH_UPSTREAM_ID: &str = "deepseek-flash";
    use bytes::Bytes;
    use codex_client::EncodedJsonBody;
    use codex_client::Request;
    use codex_client::RequestBody;
    use codex_client::StreamResponse;
    use codex_utils_sensitive_string::SensitiveString;
    use futures::StreamExt;
    use futures::stream;
    use http::HeaderMap;
    use http::HeaderName;
    use http::HeaderValue;
    use http::Method;
    use http::StatusCode;
    use serde_json::json;

    fn direct_request(codex_request: Request, secret: &str) -> DirectResponsesRequest {
        let catalog = crate::catalog::parse_provider_catalog_toml(
            include_str!("../../../../example.toml"),
            "",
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
            .find(|model| model.id.as_str() == DEEPSEEK_FLASH_PRODUCT_ID)
            .unwrap()
            .clone();
        DirectResponsesRequest {
            model,
            provider,
            credential: SensitiveString::new(secret.to_string()),
            codex_request,
        }
    }

    #[test]
    fn retargets_native_request_without_rewriting_tools_or_history() {
        let request = Request::new(
            Method::GET,
            "https://catalyst.invalid/v1/responses".to_string(),
        )
        .with_json(&json!({
            "model": DEEPSEEK_FLASH_PRODUCT_ID,
            "input": [{"type":"function_call","namespace":"catalyst_web","name":"run","call_id":"call-1","arguments":"{}"}],
            "tools": [{"type":"namespace","name":"catalyst_web","tools":[]}],
            "reasoning": {"effort":"high"},
            "stream": true
        }));
        let prepared = DeepSeekPolicy::new("https://api.deepseek.test/")
            .prepare(direct_request(request, "secret-marker"))
            .unwrap();
        assert_eq!(prepared.request.method, Method::POST);
        assert_eq!(prepared.request.url, "https://api.deepseek.test/responses");
        let RequestBody::Json(body) = prepared.request.body.unwrap() else {
            panic!("JSON body required")
        };
        assert_eq!(body["model"], DEEPSEEK_FLASH_UPSTREAM_ID);
        assert_eq!(body["tools"][0]["type"], "namespace");
        assert_eq!(body["input"][0]["namespace"], "catalyst_web");
    }

    #[test]
    fn removes_disabled_persistence_fields_from_the_prepared_body() {
        for disabled in [Value::Bool(false), Value::Null] {
            let request = Request::new(
                Method::POST,
                "https://catalyst.invalid/v1/responses".to_string(),
            )
            .with_json(&json!({
                "model": DEEPSEEK_FLASH_PRODUCT_ID,
                "input": "hi",
                "stream": true,
                "store": disabled,
                "background": disabled,
                "prompt_cache_key": "core-cache-affinity-secret-marker"
            }));

            let prepared = DeepSeekPolicy::new(crate::deepseek::API_BASE_URL)
                .prepare(direct_request(request, "secret"))
                .unwrap();
            let RequestBody::Json(body) = prepared.request.body.unwrap() else {
                panic!("JSON body required")
            };
            assert!(body.get("store").is_none());
            assert!(body.get("background").is_none());
            assert!(body.get("prompt_cache_key").is_none());
        }
    }

    #[test]
    fn removes_explicit_prompt_cache_controls_from_the_prepared_body() {
        let request = Request::new(
            Method::POST,
            "https://catalyst.invalid/v1/responses".to_string(),
        )
        .with_json(&json!({
            "model": DEEPSEEK_FLASH_PRODUCT_ID,
            "input": "hi",
            "stream": true,
            "prompt_cache_key": "manual-cache-affinity-secret-marker",
            "prompt_cache_retention": "24h"
        }));

        let prepared = DeepSeekPolicy::new(crate::deepseek::API_BASE_URL)
            .prepare(direct_request(request, "secret"))
            .unwrap();
        let RequestBody::Json(body) = prepared.request.body.unwrap() else {
            panic!("JSON body required")
        };
        assert!(body.get("prompt_cache_key").is_none());
        assert!(body.get("prompt_cache_retention").is_none());
    }

    #[test]
    fn rejects_persistence_and_incremental_fields_without_echoing_values() {
        for (field, value) in [
            ("store", Value::Bool(true)),
            ("background", Value::Bool(true)),
            (
                "previous_response_id",
                Value::String("response-secret-marker".to_string()),
            ),
            ("previous_response_id", Value::Null),
            (
                "conversation",
                Value::String("conversation-secret-marker".to_string()),
            ),
        ] {
            let mut body = json!({
                "model": DEEPSEEK_FLASH_PRODUCT_ID,
                "input": "hi",
                "stream": true
            });
            body[field] = value;
            let request = Request::new(
                Method::POST,
                "https://catalyst.invalid/v1/responses".to_string(),
            )
            .with_json(&body);

            let error = DeepSeekPolicy::new(crate::deepseek::API_BASE_URL)
                .prepare(direct_request(request, "secret"))
                .unwrap_err();
            let TransportError::Build(message) = error else {
                panic!("safe build error required")
            };
            assert!(message.contains(MODEL_SERVICE));
            assert!(!message.contains("secret-marker"));
            assert!(!message.to_ascii_lowercase().contains("deepseek"));
        }
    }

    #[test]
    fn prepare_validation_errors_are_generic_and_identity_free() {
        for (body, expected) in [
            (
                json!(["DeepSeek upstream secret-marker"]),
                format!("{MODEL_SERVICE} request body must be a JSON object."),
            ),
            (
                json!({"model":"deepseek/other-secret-marker","input":"hi"}),
                format!("{MODEL_SERVICE} request must select the routed product model."),
            ),
        ] {
            let request = Request::new(
                Method::POST,
                "https://catalyst.invalid/v1/responses".to_string(),
            )
            .with_json(&body);
            let error = DeepSeekPolicy::new(crate::deepseek::API_BASE_URL)
                .prepare(direct_request(request, "secret"))
                .unwrap_err();
            let TransportError::Build(message) = error else {
                panic!("safe build error required")
            };

            assert_eq!(message, expected);
            assert!(!message.to_ascii_lowercase().contains("deepseek"));
            assert!(!message.contains(DEEPSEEK_FLASH_UPSTREAM_ID));
            assert!(!message.contains("secret-marker"));
        }
    }

    #[test]
    fn encoded_json_accepts_exact_limit_and_rejects_one_byte_over() {
        let exact = encoded_request_with_rewritten_size(DEEPSEEK_MAX_REQUEST_BODY_BYTES);
        let prepared = DeepSeekPolicy::new(crate::deepseek::API_BASE_URL)
            .prepare(direct_request(exact, "secret"))
            .unwrap();
        let RequestBody::Json(exact_body) = prepared.request.body.unwrap() else {
            panic!("JSON body required")
        };
        assert_eq!(
            serde_json::to_vec(&exact_body).unwrap().len(),
            DEEPSEEK_MAX_REQUEST_BODY_BYTES
        );
        assert!(validate_body_size(&exact_body).is_ok());
        drop(exact_body);

        let over = encoded_request_with_rewritten_size(DEEPSEEK_MAX_REQUEST_BODY_BYTES + 1);
        assert!(
            DeepSeekPolicy::new(crate::deepseek::API_BASE_URL)
                .prepare(direct_request(over, "secret"))
                .is_err()
        );
    }

    fn encoded_request_with_rewritten_size(target: usize) -> Request {
        let mut body = json!({
            "model": DEEPSEEK_FLASH_UPSTREAM_ID,
            "input": ""
        });
        let base_len = serde_json::to_vec(&body).unwrap().len();
        assert!(target >= base_len);
        body["input"] = Value::String("x".repeat(target - base_len));
        assert_eq!(serde_json::to_vec(&body).unwrap().len(), target);
        body["model"] = Value::String(DEEPSEEK_FLASH_PRODUCT_ID.to_string());

        let mut request = Request::new(
            Method::POST,
            "https://catalyst.invalid/v1/responses".to_string(),
        );
        request.body = Some(RequestBody::EncodedJson(
            EncodedJsonBody::encode(&body).unwrap(),
        ));
        request
    }

    #[test]
    fn forwards_only_explicitly_allowed_headers_with_a_fresh_bearer_credential() {
        const SECRET: &str = "deepseek-policy-secret-marker";
        let mut request = Request::new(
            Method::POST,
            "https://catalyst.invalid/v1/responses".to_string(),
        )
        .with_json(&json!({"model":DEEPSEEK_FLASH_PRODUCT_ID,"input":"hi"}));
        request.headers.insert(
            http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer stale"),
        );
        request
            .headers
            .insert(http::header::COOKIE, HeaderValue::from_static("private=1"));
        request.headers.insert(
            HeaderName::from_static("x-auth-token"),
            HeaderValue::from_static("unknown-secret-marker"),
        );
        request.headers.insert(
            HeaderName::from_static("x-forwarded-authorization"),
            HeaderValue::from_static("Bearer forwarded-secret-marker"),
        );
        request.headers.insert(
            HeaderName::from_static("x-benign-but-unlisted"),
            HeaderValue::from_static("must-not-cross-provider-boundary"),
        );
        for (name, value) in [
            ("api-key", "stale-api-key-secret-marker"),
            ("x-api-key", "stale-x-api-key-secret-marker"),
            ("x-goog-api-key", "stale-google-api-key-secret-marker"),
            ("x-goog-user-project", "stale-google-project-marker"),
            ("proxy-authorization", "Bearer stale-proxy-secret-marker"),
            ("anthropic-version", "stale-provider-version"),
            ("anthropic-beta", "stale-provider-feature-route"),
            ("chatgpt-account-id", "stale-account-secret-marker"),
            ("openai-organization", "stale-org-secret-marker"),
            ("openai-project", "stale-project-secret-marker"),
            ("x-openai-account-id", "stale-x-account-secret-marker"),
            ("x-openai-organization", "stale-x-org-secret-marker"),
            ("x-openai-project", "stale-x-project-secret-marker"),
        ] {
            request.headers.insert(
                HeaderName::from_static(name),
                HeaderValue::from_static(value),
            );
        }
        request.headers.insert(
            HeaderName::from_static("originator"),
            HeaderValue::from_static("codex_cli_rs"),
        );
        request.headers.insert(
            http::header::ACCEPT,
            HeaderValue::from_static("text/event-stream"),
        );
        request.headers.insert(
            http::header::USER_AGENT,
            HeaderValue::from_static("catalyst-test/1.2.3"),
        );
        request.headers.insert(
            HeaderName::from_static("traceparent"),
            HeaderValue::from_static("00-00000000000000000000000000000001-0000000000000001-01"),
        );
        request.headers.insert(
            HeaderName::from_static("tracestate"),
            HeaderValue::from_static("catalyst=test"),
        );
        request.headers.insert(
            HeaderName::from_static("x-codex-beta-features"),
            HeaderValue::from_static("responses=v1"),
        );

        let prepared = DeepSeekPolicy::new("https://api.deepseek.test")
            .prepare(direct_request(request, SECRET))
            .unwrap();
        assert!(!format!("{prepared:?}").contains(SECRET));
        assert_eq!(
            prepared.request.headers[http::header::AUTHORIZATION].as_bytes(),
            format!("Bearer {SECRET}").as_bytes()
        );
        assert!(!prepared.request.headers.contains_key(http::header::COOKIE));
        for stripped in [
            "x-auth-token",
            "x-forwarded-authorization",
            "x-benign-but-unlisted",
            "x-codex-beta-features",
        ] {
            assert!(!prepared.request.headers.contains_key(stripped));
        }
        for stripped in [
            "api-key",
            "x-api-key",
            "x-goog-api-key",
            "x-goog-user-project",
            "proxy-authorization",
            "anthropic-version",
            "anthropic-beta",
            "chatgpt-account-id",
            "openai-organization",
            "openai-project",
            "x-openai-account-id",
            "x-openai-organization",
            "x-openai-project",
        ] {
            assert!(!prepared.request.headers.contains_key(stripped));
        }
        assert_eq!(prepared.request.headers["originator"], "codex_cli_rs");
        assert_eq!(
            prepared.request.headers[http::header::ACCEPT],
            "text/event-stream"
        );
        assert_eq!(
            prepared.request.headers[http::header::USER_AGENT],
            "catalyst-test/1.2.3"
        );
        assert_eq!(
            prepared.request.headers["traceparent"],
            "00-00000000000000000000000000000001-0000000000000001-01"
        );
        assert_eq!(prepared.request.headers["tracestate"], "catalyst=test");
    }

    #[test]
    fn debug_output_is_credential_free() {
        let rendered = format!(
            "{:?}",
            DeepSeekPolicy::new("https://api.deepseek.test/?token=secret-marker")
        );
        assert!(!rendered.contains("secret-marker"));
        assert!(!rendered.contains("api.deepseek.test"));
    }

    #[test]
    fn maps_http_errors_to_fixed_safe_messages() {
        let mapped =
            DeepSeekPolicy::new("https://api.deepseek.test").map_error(TransportError::Http {
                status: StatusCode::UNAUTHORIZED,
                url: Some("https://api.deepseek.test/?token=secret-marker".to_string()),
                headers: None,
                body: Some(format!(
                    "DeepSeek rejected sk-secret-marker API key {}",
                    "x".repeat(2_000)
                )),
            });
        let TransportError::Http {
            url,
            headers,
            body: Some(body),
            ..
        } = mapped
        else {
            panic!("sanitized HTTP error required")
        };
        assert!(url.is_none());
        assert!(headers.is_none());
        assert_eq!(
            body,
            upstream_status_message(StatusCode::UNAUTHORIZED.as_u16())
        );
        assert!(!body.to_ascii_lowercase().contains("deepseek"));
        assert!(!body.contains("secret-marker"));
        assert!(!body.contains("sk-"));
    }

    #[tokio::test]
    async fn forwards_native_sse_without_rewriting_protocol_data() {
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
        let forwarded = DeepSeekPolicy::new("https://api.deepseek.test")
            .guard_stream(response, DirectResponsesStreamContext::default())
            .await
            .unwrap();
        let output = forwarded
            .bytes
            .collect::<Vec<_>>()
            .await
            .into_iter()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .concat();
        assert_eq!(String::from_utf8(output).unwrap(), payload);
    }

    #[tokio::test]
    async fn replaces_terminal_failure_text_and_codes_with_fixed_safe_values() {
        let payload = concat!(
            "data: {\"type\":\"error\",\"sequence_number\":7,",
            "\"code\":\"api_key_sk-secret-marker\",",
            "\"message\":\"DeepSeek leaked secret-marker\",",
            "\"detail\":\"Bearer api-secret-marker\"}\n\n",
            "data: {\"type\":\"response.failed\",\"response\":{",
            "\"id\":\"resp-safe-structure\",",
            "\"error\":{\"code\":\"provider-secret-marker\",",
            "\"message\":\"API key sk-response-secret-marker failed\",",
            "\"detail\":\"Bearer nested-secret-marker\"}}}\n\n",
            "data: {\"type\":\"response.incomplete\",\"response\":{",
            "\"id\":\"resp-incomplete-secret-marker\",",
            "\"incomplete_details\":{",
            "\"reason\":\"sk-incomplete-secret-marker\"}}}\n\n"
        );
        let response = StreamResponse {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            bytes: Box::pin(stream::iter([Ok(Bytes::from_static(payload.as_bytes()))])),
        };
        let guarded = DeepSeekPolicy::new("https://api.deepseek.test")
            .guard_stream(response, DirectResponsesStreamContext::default())
            .await
            .unwrap();
        let output = String::from_utf8(
            guarded
                .bytes
                .collect::<Vec<_>>()
                .await
                .into_iter()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
                .concat(),
        )
        .unwrap();
        assert!(!output.to_ascii_lowercase().contains("deepseek"));
        assert!(!output.contains("secret-marker"));
        assert!(!output.contains("sk-"));
        assert!(!output.contains("resp-safe-structure"));
        assert!(output.matches("model_service_error").count() >= 2);
        assert!(output.matches("The model service response failed.").count() >= 2);
        assert!(output.contains("model_service_incomplete"));
    }

    #[tokio::test]
    async fn drops_untrusted_outer_metadata_from_rewritten_failure_frames() {
        let payload = concat!(
            ": DeepSeek leaked secret-marker\n",
            "id: sk-secret-marker\n",
            "retry: 1000\n",
            "event: response.failed\n",
            "x-provider-extension: Bearer extension-secret-marker\n",
            "data: {\"type\":\"response.failed\",\"response\":{\"error\":{",
            "\"code\":\"provider-secret-marker\",",
            "\"message\":\"DeepSeek secret-marker\"}}}\n\n"
        );
        let response = StreamResponse {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            bytes: Box::pin(stream::iter([Ok(Bytes::from_static(payload.as_bytes()))])),
        };
        let guarded = DeepSeekPolicy::new("https://api.deepseek.test")
            .guard_stream(response, DirectResponsesStreamContext::default())
            .await
            .unwrap();
        let output = String::from_utf8(
            guarded
                .bytes
                .collect::<Vec<_>>()
                .await
                .into_iter()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
                .concat(),
        )
        .unwrap();

        assert!(!output.to_ascii_lowercase().contains("deepseek"));
        assert!(!output.contains("secret-marker"));
        assert!(!output.contains("\nid:"));
        assert!(!output.contains("\nretry:"));
        assert!(!output.contains("x-provider-extension"));
        assert!(output.starts_with("event: response.failed\ndata: "));
        assert!(output.contains("\"code\":\"model_service_error\""));
        assert!(output.ends_with("\n\n"));
    }

    #[tokio::test]
    async fn redacts_outer_failure_event_when_json_type_is_missing() {
        let payload = concat!(
            "event: error\n",
            "data: {\"message\":\"DeepSeek sk-secret-marker\"}\n\n"
        );
        let output = collect_guarded_payload(payload).await;

        assert!(!output.to_ascii_lowercase().contains("deepseek"));
        assert!(!output.contains("secret-marker"));
        assert!(!output.contains("sk-"));
        assert!(output.starts_with("event: error\ndata: "));
        assert!(output.contains("\"code\":\"model_service_error\""));
        assert!(output.contains("The model service response failed."));
        assert!(output.ends_with("\n\n"));
    }

    #[tokio::test]
    async fn redacts_outer_failure_event_when_json_type_is_mismatched() {
        for (payload, expected_event, expected_marker) in [
            (
                "event: response.failed\ndata: {\"type\":\"error\",\"message\":\"DeepSeek sk-secret-marker\"}\n\n",
                "response.failed",
                "model_service_error",
            ),
            (
                "event: response.incomplete\ndata: {\"type\":\"response.completed\",\"response\":{\"output\":[\"DeepSeek secret-marker\"]}}\n\n",
                "response.incomplete",
                "model_service_incomplete",
            ),
        ] {
            let output = collect_guarded_payload(payload).await;

            assert!(!output.to_ascii_lowercase().contains("deepseek"));
            assert!(!output.contains("secret-marker"));
            assert!(output.starts_with(&format!("event: {expected_event}\ndata: ")));
            assert!(output.contains(expected_marker));
        }
    }

    #[tokio::test]
    async fn redacts_malformed_outer_failure_and_core_accepts_the_terminal_frame() {
        let payload = concat!(
            ": DeepSeek comment secret-marker\n",
            "id: sk-secret-marker\n",
            "retry: 1000\n",
            "x-provider-extension: Bearer extension-secret-marker\n",
            "event: response.failed\n",
            "data: not-json\n\n"
        );
        let output = collect_guarded_payload(payload).await;

        assert!(!output.to_ascii_lowercase().contains("deepseek"));
        assert!(!output.contains("secret-marker"));
        assert!(!output.contains("sk-"));
        assert!(!output.contains("id:"));
        assert!(!output.contains("retry:"));
        assert!(!output.contains("x-provider-extension"));
        assert!(output.starts_with("event: response.failed\ndata: "));
        assert!(output.contains("\"code\":\"model_service_error\""));

        const RULES: ResponseRules = ResponseRules {
            event_types: &["response.failed"],
            output_item_types: &[],
            allow_multiple_function_calls: false,
        };
        let response = StreamResponse {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            bytes: Box::pin(stream::iter([Ok(Bytes::from(output))])),
        };
        let checked = guard_responses_stream(response, RULES)
            .bytes
            .collect::<Vec<_>>()
            .await
            .into_iter()
            .collect::<Result<Vec<_>, _>>();
        assert!(checked.is_ok());
    }

    #[tokio::test]
    async fn redacts_invalid_utf8_outer_failure_and_core_accepts_the_terminal_frame() {
        let output = collect_guarded_bytes(Bytes::from_static(
            b"event: response.failed\ndata: \xFFDeepSeek secret-marker\n\n",
        ))
        .await;

        assert!(!output.contains(&0xFF));
        let output = String::from_utf8(output).unwrap();
        assert!(!output.to_ascii_lowercase().contains("deepseek"));
        assert!(!output.contains("secret-marker"));
        assert!(output.starts_with("event: response.failed\ndata: "));
        assert!(output.contains("\"code\":\"model_service_error\""));

        const RULES: ResponseRules = ResponseRules {
            event_types: &["response.failed"],
            output_item_types: &[],
            allow_multiple_function_calls: false,
        };
        let response = StreamResponse {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            bytes: Box::pin(stream::iter([Ok(Bytes::from(output))])),
        };
        let checked = guard_responses_stream(response, RULES)
            .bytes
            .collect::<Vec<_>>()
            .await
            .into_iter()
            .collect::<Result<Vec<_>, _>>();
        assert!(checked.is_ok());
    }

    #[tokio::test]
    async fn preserves_malformed_data_for_non_failure_outer_events_byte_for_byte() {
        for payload in [
            "event: response.completed\ndata: not-json DeepSeek secret-marker\n\n",
            "event: response.provider_progress\ndata: not-json DeepSeek secret-marker\n\n",
        ] {
            assert_eq!(collect_guarded_payload(payload).await, payload);
        }
    }

    #[tokio::test]
    async fn preserves_invalid_utf8_for_non_failure_outer_events_byte_for_byte() {
        for payload in [
            &b"event: response.completed\ndata: \xFFDeepSeek secret-marker\n\n"[..],
            &b"event: response.provider_progress\ndata: \xFFDeepSeek secret-marker\n\n"[..],
        ] {
            assert_eq!(
                collect_guarded_bytes(Bytes::from_static(payload)).await,
                payload
            );
        }
    }

    #[tokio::test]
    async fn sanitizes_transport_errors_that_arrive_mid_stream() {
        let response = StreamResponse {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            bytes: Box::pin(stream::iter([
                Ok(Bytes::from_static(
                    b"data: {\"type\":\"response.created\"}\n\n",
                )),
                Err(TransportError::Network(
                    "DeepSeek stream leaked secret-marker".to_string(),
                )),
            ])),
        };
        let guarded = DeepSeekPolicy::new("https://api.deepseek.test")
            .guard_stream(response, DirectResponsesStreamContext::default())
            .await
            .unwrap();
        let mut bytes = guarded.bytes;

        assert!(bytes.next().await.unwrap().is_ok());
        let error = bytes.next().await.unwrap().unwrap_err();
        let TransportError::Network(message) = error else {
            panic!("sanitized network error required")
        };
        assert_eq!(message, format!("{MODEL_SERVICE} could not be reached."));
        assert!(!message.to_ascii_lowercase().contains("deepseek"));
        assert!(!message.contains("secret-marker"));
    }

    async fn collect_guarded_payload(payload: &'static str) -> String {
        String::from_utf8(collect_guarded_bytes(Bytes::from_static(payload.as_bytes())).await)
            .unwrap()
    }

    async fn collect_guarded_bytes(payload: Bytes) -> Vec<u8> {
        let response = StreamResponse {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            bytes: Box::pin(stream::iter([Ok(payload)])),
        };
        let guarded = DeepSeekPolicy::new("https://api.deepseek.test")
            .guard_stream(response, DirectResponsesStreamContext::default())
            .await
            .unwrap();
        guarded
            .bytes
            .collect::<Vec<_>>()
            .await
            .into_iter()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .concat()
    }
}

use super::DirectResponsesPolicy;
use super::DirectResponsesRequest;
use super::DirectResponsesStreamContext;
use super::DirectStreamFuture;
use super::PreparedDirectResponsesRequest;
use crate::direct_responses::sse::map_responses_stream;
use catalyst_credentials::redaction::MODEL_SERVICE;
use catalyst_credentials::redaction::upstream_status_message;
use catalyst_provider_core::ids::DirectResponsesPolicyId;
use codex_client::RequestBody;
use codex_client::StreamResponse;
use codex_client::TransportError;
use futures::StreamExt;
use http::HeaderMap;
use http::HeaderName;
use http::HeaderValue;
use http::Method;
use serde_json::Value;
use std::fmt;
use std::sync::Arc;

const STRIPPED_HEADERS: &[HeaderName] = &[
    http::header::AUTHORIZATION,
    http::header::COOKIE,
    http::header::HOST,
    http::header::CONTENT_LENGTH,
    http::header::CONTENT_TYPE,
    http::header::CONTENT_ENCODING,
];
const SENSITIVE_FORWARDING_HEADERS: &[&str] = &[
    "api-key",
    "x-api-key",
    "x-auth-token",
    "x-forwarded-authorization",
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
];

#[derive(Clone, Copy, Debug)]
pub enum HeaderForwarding {
    AllSafe,
    AllowList(&'static [&'static str]),
}

pub type DynamicBaseUrlResolver = Arc<dyn Fn() -> String + Send + Sync>;

#[derive(Clone)]
enum BaseUrlSource {
    Static(String),
    Dynamic(DynamicBaseUrlResolver),
}

impl BaseUrlSource {
    fn resolve(&self) -> String {
        match self {
            Self::Static(url) => url.clone(),
            Self::Dynamic(resolver) => resolver().trim_end_matches('/').to_string(),
        }
    }
}

#[derive(Clone)]
pub struct GenericDirectResponsesPolicy {
    id: DirectResponsesPolicyId,
    base_url: BaseUrlSource,
    request_label: &'static str,
    header_forwarding: HeaderForwarding,
    max_request_body_bytes: Option<usize>,
    additional_headers: &'static [(&'static str, &'static str)],
}

impl GenericDirectResponsesPolicy {
    pub fn new(
        id: DirectResponsesPolicyId,
        base_url: impl Into<String>,
        request_label: &'static str,
        header_forwarding: HeaderForwarding,
        max_request_body_bytes: Option<usize>,
    ) -> Self {
        Self {
            id,
            base_url: BaseUrlSource::Static(base_url.into().trim_end_matches('/').to_string()),
            request_label,
            header_forwarding,
            max_request_body_bytes,
            additional_headers: &[],
        }
    }

    pub fn new_dynamic(
        id: DirectResponsesPolicyId,
        base_url: DynamicBaseUrlResolver,
        request_label: &'static str,
        header_forwarding: HeaderForwarding,
        max_request_body_bytes: Option<usize>,
    ) -> Self {
        Self {
            id,
            base_url: BaseUrlSource::Dynamic(base_url),
            request_label,
            header_forwarding,
            max_request_body_bytes,
            additional_headers: &[],
        }
    }

    pub fn with_additional_headers(
        mut self,
        headers: &'static [(&'static str, &'static str)],
    ) -> Self {
        self.additional_headers = headers;
        self
    }

    /// Prepare a native Responses request, allowing a provider to normalize a
    /// small body subset before the common model/header handling runs.
    pub fn prepare_with<F>(
        &self,
        routed: DirectResponsesRequest,
        normalize: F,
    ) -> Result<PreparedDirectResponsesRequest, TransportError>
    where
        F: FnOnce(&mut Value) -> Result<(), TransportError>,
    {
        self.prepare_with_context(routed, |body| {
            normalize(body)?;
            Ok(DirectResponsesStreamContext::default())
        })
    }

    pub fn prepare_with_context<F>(
        &self,
        routed: DirectResponsesRequest,
        normalize: F,
    ) -> Result<PreparedDirectResponsesRequest, TransportError>
    where
        F: FnOnce(&mut Value) -> Result<DirectResponsesStreamContext, TransportError>,
    {
        self.prepare_with_context_inner(routed, normalize, true)
    }

    /// Use this boundary when the policy's normalizer validates compatible model aliases itself.
    /// Qwen, for example, validates both its floating product alias and its routed model before
    /// replacing the field with the upstream ID.
    pub fn prepare_with_context_without_model_validation<F>(
        &self,
        routed: DirectResponsesRequest,
        normalize: F,
    ) -> Result<PreparedDirectResponsesRequest, TransportError>
    where
        F: FnOnce(&mut Value) -> Result<DirectResponsesStreamContext, TransportError>,
    {
        self.prepare_with_context_inner(routed, normalize, false)
    }

    fn prepare_with_context_inner<F>(
        &self,
        mut routed: DirectResponsesRequest,
        normalize: F,
        validate_model: bool,
    ) -> Result<PreparedDirectResponsesRequest, TransportError>
    where
        F: FnOnce(&mut Value) -> Result<DirectResponsesStreamContext, TransportError>,
    {
        let body = match routed.codex_request.body.take() {
            Some(RequestBody::Json(value)) => value,
            Some(RequestBody::EncodedJson(value)) => serde_json::from_slice(value.as_bytes())
                .map_err(|_| self.build_error("request JSON is invalid."))?,
            Some(RequestBody::Raw(_)) | None => {
                return Err(self.build_error("A JSON Responses request body is required."));
            }
        };
        let mut body = body;
        let stream_context = normalize(&mut body)?;
        let root = body
            .as_object_mut()
            .ok_or_else(|| self.build_error("request body must be a JSON object."))?;
        if validate_model {
            match root.get("model").and_then(Value::as_str) {
                Some(id) if id == routed.model.id.as_str() => {}
                _ => return Err(self.build_error("request must select the routed product model.")),
            }
        }
        root.insert(
            "model".to_string(),
            Value::String(routed.model.upstream_model_id.clone()),
        );
        if let Some(limit) = self.max_request_body_bytes {
            let encoded_len = serde_json::to_vec(&body)
                .map_err(|_| self.build_error("request JSON is invalid."))?
                .len();
            if encoded_len > limit {
                return Err(self.build_error("request is too large."));
            }
        }

        let mut authorization =
            HeaderValue::from_str(&format!("Bearer {}", routed.credential.expose_secret()))
                .map_err(|_| self.build_error("credential is invalid."))?;
        authorization.set_sensitive(true);
        let mut headers = HeaderMap::new();
        for (name, value) in routed.codex_request.headers.iter() {
            if self.should_forward(name) {
                headers.append(name.clone(), value.clone());
            }
        }
        headers.insert(http::header::AUTHORIZATION, authorization);
        headers.insert(
            http::header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        for &(name, value) in self.additional_headers {
            headers.insert(
                HeaderName::from_static(name),
                HeaderValue::from_static(value),
            );
        }
        routed.codex_request.method = Method::POST;
        routed.codex_request.url = format!("{}/responses", self.base_url.resolve());
        routed.codex_request.headers = headers;
        routed.codex_request.body = Some(RequestBody::Json(body));
        Ok(PreparedDirectResponsesRequest {
            request: routed.codex_request,
            stream_context,
        })
    }

    fn should_forward(&self, name: &HeaderName) -> bool {
        match self.header_forwarding {
            HeaderForwarding::AllSafe => {
                !STRIPPED_HEADERS.contains(name)
                    && !SENSITIVE_FORWARDING_HEADERS.contains(&name.as_str())
            }
            HeaderForwarding::AllowList(allowed) => allowed.contains(&name.as_str()),
        }
    }

    fn build_error(&self, detail: &str) -> TransportError {
        TransportError::Build(format!("{} {detail}", self.request_label))
    }
}

impl fmt::Debug for GenericDirectResponsesPolicy {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("GenericDirectResponsesPolicy")
            .field("id", &self.id)
            .finish_non_exhaustive()
    }
}

impl DirectResponsesPolicy for GenericDirectResponsesPolicy {
    fn id(&self) -> &DirectResponsesPolicyId {
        &self.id
    }

    fn prepare(
        &self,
        request: DirectResponsesRequest,
    ) -> Result<PreparedDirectResponsesRequest, TransportError> {
        self.prepare_with(request, |_| Ok(()))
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
            let response = map_responses_stream(response, |_| {});
            let bytes = response
                .bytes
                .map(move |result| result.map_err(|error| policy.map_error(error)));
            Ok(StreamResponse {
                status: response.status,
                headers: response.headers,
                bytes: Box::pin(bytes),
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use catalyst_provider_core::ids::ProductModelId;
    use catalyst_provider_core::ids::ProviderId;
    use catalyst_provider_core::provider_registry::CredentialValidationPolicy;
    use catalyst_provider_core::provider_registry::ModelCapabilities;
    use catalyst_provider_core::provider_registry::ModelSpec;
    use catalyst_provider_core::provider_registry::ProviderKind;
    use catalyst_provider_core::provider_registry::ProviderSpec;
    use catalyst_provider_core::provider_registry::ProviderTransport;
    use codex_client::Request;
    use codex_protocol::openai_models::ReasoningEffort;
    use codex_utils_sensitive_string::SensitiveString;
    use http::HeaderValue;
    use serde_json::json;

    #[test]
    fn routes_an_arbitrary_provider_and_model_without_provider_code() {
        let policy = GenericDirectResponsesPolicy::new(
            DirectResponsesPolicyId::new("arbitrary-responses").unwrap(),
            "https://provider.example.test/v1/",
            MODEL_SERVICE,
            HeaderForwarding::AllowList(&["originator"]),
            None,
        );
        let model = ModelSpec {
            id: ProductModelId::new("arbitrary/model-alpha").unwrap(),
            display_name: "Alpha".to_string(),
            description: "test".to_string(),
            provider_id: ProviderId::new("arbitrary").unwrap(),
            upstream_model_id: "vendor-model-42".to_string(),
            is_default: true,
            capabilities: ModelCapabilities {
                context_window: 128_000,
                max_output_tokens: 8_192,
                supports_images: false,
                supports_parallel_tool_calls: false,
                supports_search_tool: false,
                supports_reasoning_summaries: false,
                reasoning_efforts: vec![ReasoningEffort::Medium],
                base_instructions: "test".to_string(),
            },
        };
        let provider = ProviderSpec {
            id: ProviderId::new("arbitrary").unwrap(),
            display_name: "Arbitrary".to_string(),
            credential_env: "ARBITRARY_API_KEY".to_string(),
            transport: ProviderTransport::DirectResponses {
                policy_id: DirectResponsesPolicyId::new("arbitrary-responses").unwrap(),
            },
            kind: ProviderKind::ModelProvider,
            validation_policy: CredentialValidationPolicy::Eager,
        };
        let mut request = Request::new(Method::GET, "https://catalyst.invalid/responses".into())
            .with_json(&json!({"model":"arbitrary/model-alpha","input":"hi"}));
        request
            .headers
            .insert("originator", HeaderValue::from_static("codex"));
        request.headers.insert(
            http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer stale"),
        );
        request
            .headers
            .insert("x-api-key", HeaderValue::from_static("stale"));
        let prepared = policy
            .prepare(DirectResponsesRequest {
                model,
                provider,
                credential: SensitiveString::new("secret".to_string()),
                codex_request: request,
            })
            .unwrap();
        assert_eq!(
            prepared.request.url,
            "https://provider.example.test/v1/responses"
        );
        let RequestBody::Json(body) = prepared.request.body.unwrap() else {
            panic!("JSON body expected");
        };
        assert_eq!(body["model"], "vendor-model-42");
        assert_eq!(prepared.request.headers["originator"], "codex");
        assert_eq!(
            prepared.request.headers[http::header::AUTHORIZATION].as_bytes(),
            b"Bearer secret"
        );
        assert!(prepared.request.headers[http::header::AUTHORIZATION].is_sensitive());
        assert!(!prepared.request.headers.contains_key("x-api-key"));
    }

    #[test]
    fn maps_transport_failures_without_upstream_details() {
        let policy = GenericDirectResponsesPolicy::new(
            DirectResponsesPolicyId::new("arbitrary-responses").unwrap(),
            "https://provider.example.test/v1",
            MODEL_SERVICE,
            HeaderForwarding::AllSafe,
            None,
        );
        let mapped = policy.map_error(TransportError::Http {
            status: http::StatusCode::BAD_GATEWAY,
            url: Some("https://provider.example.test/?token=secret".to_string()),
            headers: None,
            body: Some("provider secret body".to_string()),
        });
        let rendered = format!("{mapped:?}\n{mapped}");
        assert!(!rendered.contains("provider secret body"));
        assert!(!rendered.contains("token=secret"));
        assert!(rendered.contains("The model service is temporarily unavailable."));
    }
}

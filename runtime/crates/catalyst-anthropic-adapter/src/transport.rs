use crate::MAX_ANTHROPIC_REQUEST_BYTES;
use crate::MAX_NON_STREAM_BODY_BYTES;
use crate::MAX_PROVIDER_ERROR_BODY_BYTES;
use crate::non_stream::convert_non_stream_response;
use crate::policy::AnthropicProviderPolicy;
use crate::reasoning_envelope::ReasoningEnvelopeCodec;
use crate::request::convert_request;
use crate::responses_types::ResponsesRequest;
use crate::stream::AnthropicStreamDecoder;
use crate::tool_names::ToolNameCodec;
use crate::types::AnthropicRequest;
use crate::types::AnthropicResponse;
use bytes::Bytes;
use catalyst_provider_core::adapter::AdapterFuture;
use catalyst_provider_core::adapter::ModelAdapter;
use catalyst_provider_core::adapter::RoutedModelRequest;
use catalyst_provider_core::error::CatalystError;
use catalyst_provider_core::ids::AdapterId;
use catalyst_provider_core::provider_registry::ModelSpec;
use codex_client::ByteStream;
use codex_client::HttpTransport;
use codex_client::HttpTransportHandle;
use codex_client::Request;
use codex_client::RequestBody;
use codex_client::RequestCompression;
use codex_client::Response;
use codex_client::StreamResponse;
use codex_client::TransportError;
use codex_utils_sensitive_string::SensitiveString;
use futures::StreamExt;
use futures::stream;
use http::HeaderMap;
use http::HeaderValue;
use http::Method;
use http::StatusCode;
use serde_json::Value;
use std::collections::BTreeMap;
use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;
use std::time::Instant;

const STREAM_CIRCUIT_DURATION: Duration = Duration::from_secs(5 * 60);

#[derive(Debug)]
pub struct RoutedRequest {
    pub model: ModelSpec,
    pub request: ResponsesRequest,
    pub credential: SensitiveString,
    pub timeout: Option<Duration>,
}

#[derive(Debug, Default)]
struct StreamCircuit {
    opened_at: Mutex<BTreeMap<String, Instant>>,
}

impl StreamCircuit {
    fn is_open(&self, route: &str) -> bool {
        let mut opened_at = self.opened_at.lock().unwrap();
        let Some(opened) = opened_at.get(route).copied() else {
            return false;
        };
        if opened.elapsed() < STREAM_CIRCUIT_DURATION {
            true
        } else {
            opened_at.remove(route);
            false
        }
    }

    fn open(&self, route: &str) {
        self.opened_at
            .lock()
            .unwrap()
            .insert(route.to_string(), Instant::now());
    }

    fn close(&self, route: &str) {
        self.opened_at.lock().unwrap().remove(route);
    }
}

#[derive(Clone, Debug)]
pub struct AnthropicAdapter {
    id: AdapterId,
    upstream: HttpTransportHandle,
    policy: Arc<dyn AnthropicProviderPolicy>,
    circuit: Arc<StreamCircuit>,
}

impl AnthropicAdapter {
    pub fn new(upstream: HttpTransportHandle, policy: Arc<dyn AnthropicProviderPolicy>) -> Self {
        Self {
            id: policy.adapter_id().clone(),
            upstream,
            policy,
            circuit: Arc::new(StreamCircuit::default()),
        }
    }

    pub async fn execute(&self, routed: RoutedRequest) -> Result<Response, TransportError> {
        let converted = convert_routed(routed, self.policy.as_ref()).map_err(|error| *error)?;
        let translated = self
            .execute_non_stream(
                converted.body,
                converted.tool_names,
                converted.reasoning_codec,
                converted.credential,
                converted.timeout,
            )
            .await?;
        Ok(Response {
            status: StatusCode::OK,
            headers: translated.headers,
            body: translated.body,
        })
    }

    pub async fn stream(&self, routed: RoutedRequest) -> Result<StreamResponse, TransportError> {
        let route = format!("{}:{}", self.id, routed.model.id);
        let converted = convert_routed(routed, self.policy.as_ref()).map_err(|error| *error)?;
        if self.circuit.is_open(&route) {
            let translated = self
                .execute_non_stream(
                    converted.body,
                    converted.tool_names,
                    converted.reasoning_codec,
                    converted.credential,
                    converted.timeout,
                )
                .await?;
            return Ok(synthetic_stream(translated));
        }

        let mut stream_body = converted.body.clone();
        stream_body.stream = true;
        let streaming_request = build_upstream_request(
            self.policy.as_ref(),
            &stream_body,
            &converted.credential,
            converted.timeout,
        )
        .map_err(|error| *error)?;
        let upstream_response = self
            .upstream
            .stream(streaming_request)
            .await
            .map_err(|error| sanitize_transport_error(self.policy.as_ref(), error))?;
        let response_headers = translated_headers(self.policy.as_ref(), &upstream_response.headers);

        let mut fallback_body = converted.body;
        fallback_body.stream = false;
        let fallback_request = build_upstream_request(
            self.policy.as_ref(),
            &fallback_body,
            &converted.credential,
            converted.timeout,
        )
        .map_err(|error| *error)?;
        let state = TranslationState {
            upstream: Some(upstream_response.bytes),
            decoder: AnthropicStreamDecoder::new(
                converted.tool_names.clone(),
                converted.reasoning_codec.clone(),
            ),
            pending: VecDeque::new(),
            fallback_request: Some(fallback_request),
            fallback_tool_names: converted.tool_names,
            fallback_reasoning_codec: converted.reasoning_codec,
            transport: self.upstream.clone(),
            policy: self.policy.clone(),
            circuit: self.circuit.clone(),
            route,
            done: false,
        };
        let bytes: ByteStream = Box::pin(stream::try_unfold(state, next_translated));
        Ok(StreamResponse {
            status: StatusCode::OK,
            headers: response_headers,
            bytes,
        })
    }

    async fn execute_non_stream(
        &self,
        mut body: AnthropicRequest,
        tool_names: ToolNameCodec,
        reasoning_codec: ReasoningEnvelopeCodec,
        credential: SensitiveString,
        timeout: Option<Duration>,
    ) -> Result<TranslatedBody, TransportError> {
        body.stream = false;
        let request = build_upstream_request(self.policy.as_ref(), &body, &credential, timeout)
            .map_err(|error| *error)?;
        execute_fallback(
            &self.upstream,
            self.policy.as_ref(),
            request,
            &tool_names,
            &reasoning_codec,
        )
        .await
    }
}

impl ModelAdapter for AnthropicAdapter {
    fn id(&self) -> &AdapterId {
        &self.id
    }

    fn execute<'a>(&'a self, request: RoutedModelRequest) -> AdapterFuture<'a, Response> {
        Box::pin(async move {
            let timeout = request.codex_request.timeout;
            let parsed = parse_responses_request(&request.codex_request)
                .map_err(|error| *error)?
                .ok_or_else(|| {
                    TransportError::Build(
                        "Catalyst routed a request without a Responses body.".to_string(),
                    )
                })?;
            AnthropicAdapter::execute(
                self,
                RoutedRequest {
                    model: request.model,
                    request: parsed,
                    credential: request.credential,
                    timeout,
                },
            )
            .await
        })
    }

    fn stream<'a>(&'a self, request: RoutedModelRequest) -> AdapterFuture<'a, StreamResponse> {
        Box::pin(async move {
            let timeout = request.codex_request.timeout;
            let parsed = parse_responses_request(&request.codex_request)
                .map_err(|error| *error)?
                .ok_or_else(|| {
                    TransportError::Build(
                        "Catalyst routed a request without a Responses body.".to_string(),
                    )
                })?;
            AnthropicAdapter::stream(
                self,
                RoutedRequest {
                    model: request.model,
                    request: parsed,
                    credential: request.credential,
                    timeout,
                },
            )
            .await
        })
    }
}

struct ConvertedRoutedRequest {
    body: AnthropicRequest,
    tool_names: ToolNameCodec,
    reasoning_codec: ReasoningEnvelopeCodec,
    credential: SensitiveString,
    timeout: Option<Duration>,
}

fn convert_routed(
    routed: RoutedRequest,
    policy: &dyn AnthropicProviderPolicy,
) -> Result<ConvertedRoutedRequest, Box<TransportError>> {
    let reasoning_codec = ReasoningEnvelopeCodec::from_api_key(
        policy.envelope_policy(),
        routed.credential.expose_secret(),
    );
    let converted = convert_request(routed.request, &routed.model, policy, &reasoning_codec)
        .map_err(catalyst_transport_error)
        .map_err(Box::new)?;
    Ok(ConvertedRoutedRequest {
        body: converted.body,
        tool_names: converted.tool_names,
        reasoning_codec,
        credential: routed.credential,
        timeout: routed.timeout,
    })
}

struct TranslationState {
    upstream: Option<ByteStream>,
    decoder: AnthropicStreamDecoder,
    pending: VecDeque<Bytes>,
    fallback_request: Option<Request>,
    fallback_tool_names: ToolNameCodec,
    fallback_reasoning_codec: ReasoningEnvelopeCodec,
    transport: HttpTransportHandle,
    policy: Arc<dyn AnthropicProviderPolicy>,
    circuit: Arc<StreamCircuit>,
    route: String,
    done: bool,
}

async fn next_translated(
    mut state: TranslationState,
) -> Result<Option<(Bytes, TranslationState)>, TransportError> {
    loop {
        if let Some(bytes) = state.pending.pop_front() {
            return Ok(Some((bytes, state)));
        }
        if state.done {
            return Ok(None);
        }
        let next = match state.upstream.as_mut() {
            Some(upstream) => upstream.next().await,
            None => None,
        };
        match next {
            Some(Ok(bytes)) => match state.decoder.push(&bytes) {
                Ok(frames) => state.pending.extend(frames.into_iter().map(Bytes::from)),
                Err(error) => {
                    if state.decoder.emitted_semantic_event() {
                        return Err(catalyst_transport_error(error));
                    }
                    state.circuit.open(&state.route);
                    fallback(&mut state).await?;
                }
            },
            Some(Err(error)) => {
                if state.decoder.emitted_semantic_event() {
                    return Err(sanitize_transport_error(state.policy.as_ref(), error));
                }
                fallback(&mut state).await?;
            }
            None => match state.decoder.finish() {
                Ok(()) => {
                    state.circuit.close(&state.route);
                    state.done = true;
                }
                Err(error) => {
                    if state.decoder.emitted_semantic_event() {
                        return Err(catalyst_transport_error(error));
                    }
                    state.circuit.open(&state.route);
                    fallback(&mut state).await?;
                }
            },
        }
    }
}

async fn fallback(state: &mut TranslationState) -> Result<(), TransportError> {
    let request = state.fallback_request.take().ok_or_else(|| {
        TransportError::Build("Anthropic stream fallback was already attempted.".into())
    })?;
    let translated = execute_fallback(
        &state.transport,
        state.policy.as_ref(),
        request,
        &state.fallback_tool_names,
        &state.fallback_reasoning_codec,
    )
    .await?;
    state.pending.push_back(translated.body);
    state.upstream = None;
    state.done = true;
    Ok(())
}

async fn execute_fallback(
    transport: &HttpTransportHandle,
    policy: &dyn AnthropicProviderPolicy,
    request: Request,
    tool_names: &ToolNameCodec,
    reasoning_codec: &ReasoningEnvelopeCodec,
) -> Result<TranslatedBody, TransportError> {
    let response = transport
        .execute(request)
        .await
        .map_err(|error| sanitize_transport_error(policy, error))?;
    if response.body.len() > MAX_NON_STREAM_BODY_BYTES {
        return Err(TransportError::Network(format!(
            "{} returned an oversized non-stream response.",
            policy.provider_label()
        )));
    }
    let headers = translated_headers(policy, &response.headers);
    let response: AnthropicResponse = serde_json::from_slice(&response.body).map_err(|_| {
        TransportError::Network(format!(
            "{} returned an invalid non-stream response.",
            policy.provider_label()
        ))
    })?;
    let body = convert_non_stream_response(response, tool_names, reasoning_codec)
        .map(Bytes::from)
        .map_err(catalyst_transport_error)?;
    Ok(TranslatedBody { body, headers })
}

pub fn parse_responses_request(
    request: &Request,
) -> Result<Option<ResponsesRequest>, Box<TransportError>> {
    let Some(body) = request.body.as_ref() else {
        return Ok(None);
    };
    if request.compression != RequestCompression::None
        || request.headers.contains_key(http::header::CONTENT_ENCODING)
    {
        return Err(Box::new(TransportError::Build(
            "Compressed Catalyst model requests are not supported.".to_string(),
        )));
    }
    let value = match body {
        RequestBody::Json(value) => value.clone(),
        RequestBody::EncodedJson(value) => {
            serde_json::from_slice(value.as_bytes()).map_err(|_| {
                Box::new(TransportError::Build(
                    "Catalyst model request JSON is invalid.".to_string(),
                ))
            })?
        }
        RequestBody::Raw(_) => {
            return Err(Box::new(TransportError::Build(
                "Raw Catalyst model requests are not supported.".to_string(),
            )));
        }
    };
    if value.get("model").and_then(Value::as_str).is_none() {
        return Ok(None);
    }
    serde_json::from_value(value).map(Some).map_err(|_| {
        Box::new(TransportError::Build(
            "Catalyst model request is invalid.".to_string(),
        ))
    })
}

pub fn build_upstream_request(
    policy: &dyn AnthropicProviderPolicy,
    body: &AnthropicRequest,
    credential: &SensitiveString,
    timeout: Option<Duration>,
) -> Result<Request, Box<TransportError>> {
    let encoded = serde_json::to_vec(body).map_err(|_| {
        Box::new(TransportError::Build(format!(
            "{} request could not be encoded.",
            policy.provider_label()
        )))
    })?;
    if encoded.len() > MAX_ANTHROPIC_REQUEST_BYTES {
        return Err(Box::new(TransportError::Build(format!(
            "{} request exceeds the encoded size limit.",
            policy.provider_label()
        ))));
    }
    let mut request =
        Request::new(Method::POST, policy.messages_url()).with_raw_body(Bytes::from(encoded));
    request.timeout = timeout;
    request.headers.insert(
        http::header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    request.headers.extend(
        policy
            .auth_headers(credential)
            .map_err(|error| Box::new(sanitize_transport_error(policy, *error)))?,
    );
    Ok(request)
}

#[derive(Debug)]
struct TranslatedBody {
    body: Bytes,
    headers: HeaderMap,
}

fn synthetic_stream(translated: TranslatedBody) -> StreamResponse {
    StreamResponse {
        status: StatusCode::OK,
        headers: translated.headers,
        bytes: Box::pin(stream::iter([Ok(translated.body)])),
    }
}

fn sse_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        http::header::CONTENT_TYPE,
        HeaderValue::from_static("text/event-stream"),
    );
    headers
}

fn translated_headers(policy: &dyn AnthropicProviderPolicy, source: &HeaderMap) -> HeaderMap {
    let mut headers = sse_headers();
    policy.copy_diagnostic_headers(source, &mut headers);
    headers
}

fn catalyst_transport_error(error: CatalystError) -> TransportError {
    TransportError::Network(error.to_string())
}

fn sanitize_transport_error(
    policy: &dyn AnthropicProviderPolicy,
    error: TransportError,
) -> TransportError {
    let bounded = match error {
        TransportError::Http {
            status,
            url,
            headers,
            body,
        } => TransportError::Http {
            status,
            url,
            headers,
            body: body.filter(|body| body.len() <= MAX_PROVIDER_ERROR_BODY_BYTES),
        },
        other => other,
    };
    policy.sanitize_transport_error(bounded)
}

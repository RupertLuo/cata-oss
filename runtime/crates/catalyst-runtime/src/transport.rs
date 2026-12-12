use crate::adapter::AdapterRegistry;
use crate::adapter::ModelAdapter;
use crate::adapter::RoutedModelRequest;
use crate::credential_resolver::CredentialResolver;
use crate::direct_responses::DirectResponsesPolicy;
use crate::direct_responses::DirectResponsesRegistry;
use crate::direct_responses::DirectResponsesRequest;
use crate::error::CatalystError;
use crate::ids::ProviderId;
use crate::provider_registry::ProviderRegistry;
use crate::provider_registry::ProviderTransport;
use codex_client::HttpTransport;
use codex_client::HttpTransportHandle;
use codex_client::Request;
use codex_client::RequestBody;
use codex_client::RequestCompression;
use codex_client::Response;
use codex_client::StreamResponse;
use codex_client::TransportError;
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::Arc;

#[derive(Clone, Debug)]
pub struct CatalystTransport {
    registry: Arc<ProviderRegistry>,
    adapters: Arc<AdapterRegistry>,
    direct_responses: Arc<DirectResponsesRegistry>,
    credentials: Arc<CredentialResolver>,
    upstream: HttpTransportHandle,
    /// Providers that need their own HTTP client rather than the shared one — currently only to
    /// opt a provider out of the ambient proxy. See [`CatalystTransport::with_provider_upstream`].
    provider_upstreams: BTreeMap<ProviderId, HttpTransportHandle>,
}

enum RouteDecision {
    Adapter {
        adapter: Arc<dyn ModelAdapter>,
        request: Box<RoutedModelRequest>,
    },
    DirectResponses {
        policy: Arc<dyn DirectResponsesPolicy>,
        request: Box<DirectResponsesRequest>,
        upstream: HttpTransportHandle,
    },
    Upstream(Box<Request>),
}

impl CatalystTransport {
    pub fn new(
        registry: Arc<ProviderRegistry>,
        adapters: Arc<AdapterRegistry>,
        direct_responses: Arc<DirectResponsesRegistry>,
        credentials: Arc<CredentialResolver>,
        upstream: HttpTransportHandle,
    ) -> Self {
        Self {
            registry,
            adapters,
            direct_responses,
            credentials,
            upstream,
            provider_upstreams: BTreeMap::new(),
        }
    }

    /// Send one provider's direct Responses traffic over its own HTTP client.
    ///
    /// Everything else keeps the shared client, so this stays an explicit, per-provider exception
    /// rather than a global transport switch.
    pub fn with_provider_upstream(
        mut self,
        provider: ProviderId,
        upstream: HttpTransportHandle,
    ) -> Self {
        self.provider_upstreams.insert(provider, upstream);
        self
    }

    pub fn into_handle(self) -> HttpTransportHandle {
        HttpTransportHandle::from_transport(self)
    }

    fn upstream_for(&self, provider: &ProviderId) -> HttpTransportHandle {
        self.provider_upstreams
            .get(provider)
            .cloned()
            .unwrap_or_else(|| self.upstream.clone())
    }

    fn route(&self, request: Request) -> Result<RouteDecision, Box<TransportError>> {
        if !request.url.trim_end_matches('/').ends_with("/responses") {
            return Ok(RouteDecision::Upstream(Box::new(request)));
        }
        let Some(product_model) = parse_product_model(&request)? else {
            return Ok(RouteDecision::Upstream(Box::new(request)));
        };
        let route = self
            .registry
            .route(&product_model)
            .map_err(public_transport_error)
            .map_err(Box::new)?;
        let credential = self
            .credentials
            .resolve(route.provider)
            .map_err(public_transport_error)
            .map_err(Box::new)?
            .ok_or_else(|| {
                Box::new(public_transport_error(CatalystError::new(
                    crate::error::CREDENTIAL_MISSING,
                    format!(
                        "No credential is available for provider {}.",
                        route.provider.id
                    ),
                    Some("Open /credentials to add one.".to_string()),
                )))
            })?;
        match route.transport {
            ProviderTransport::Adapter { adapter_id } => {
                let adapter = self
                    .adapters
                    .get(adapter_id)
                    .map_err(public_transport_error)
                    .map_err(Box::new)?;
                Ok(RouteDecision::Adapter {
                    adapter,
                    request: Box::new(RoutedModelRequest {
                        model: route.model.clone(),
                        provider: route.provider.clone(),
                        credential: credential.secret,
                        codex_request: request,
                    }),
                })
            }
            ProviderTransport::DirectResponses { policy_id } => {
                let policy = self
                    .direct_responses
                    .get(policy_id)
                    .map_err(public_transport_error)
                    .map_err(Box::new)?;
                Ok(RouteDecision::DirectResponses {
                    policy,
                    upstream: self.upstream_for(&route.provider.id),
                    request: Box::new(DirectResponsesRequest {
                        model: route.model.clone(),
                        provider: route.provider.clone(),
                        credential: credential.secret,
                        codex_request: request,
                    }),
                })
            }
        }
    }
}

impl HttpTransport for CatalystTransport {
    async fn execute(&self, request: Request) -> Result<Response, TransportError> {
        match self.route(request).map_err(|error| *error)? {
            RouteDecision::Adapter { adapter, request } => adapter.execute(*request).await,
            RouteDecision::DirectResponses {
                policy,
                request,
                upstream,
            } => {
                let prepared = policy.prepare(*request)?;
                upstream
                    .execute(prepared.request)
                    .await
                    .map_err(|error| policy.map_error(error))
            }
            RouteDecision::Upstream(request) => self.upstream.execute(*request).await,
        }
    }

    async fn stream(&self, request: Request) -> Result<StreamResponse, TransportError> {
        match self.route(request).map_err(|error| *error)? {
            RouteDecision::Adapter { adapter, request } => adapter.stream(*request).await,
            RouteDecision::DirectResponses {
                policy,
                request,
                upstream,
            } => {
                let prepared = policy.prepare(*request)?;
                let response = upstream
                    .stream(prepared.request)
                    .await
                    .map_err(|error| policy.map_error(error))?;
                policy.guard_stream(response, prepared.stream_context).await
            }
            RouteDecision::Upstream(request) => self.upstream.stream(*request).await,
        }
    }
}

fn parse_product_model(
    request: &Request,
) -> Result<Option<crate::ids::ProductModelId>, Box<TransportError>> {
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
    let Some(model) = value.get("model").and_then(Value::as_str) else {
        return Ok(None);
    };
    if !model.contains('/') {
        return Ok(None);
    }
    crate::ids::ProductModelId::new(model.to_string())
        .map(Some)
        .map_err(public_transport_error)
        .map_err(Box::new)
}

fn public_transport_error(error: CatalystError) -> TransportError {
    TransportError::Build(error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter::AdapterFuture;
    use crate::adapter::ModelAdapter;
    use crate::credential_resolver::EnvironmentSource;
    use crate::credential_store::CredentialRecordStore;
    use crate::credential_store::KeychainCredentialStore;
    use crate::ids::AdapterId;
    use crate::ids::ProductModelId;
    use crate::ids::ProviderId;
    use crate::provider_registry::AdapterRegistration;
    use crate::provider_registry::CredentialValidationPolicy;
    use crate::provider_registry::DirectResponsesRegistration;
    use crate::provider_registry::ModelCapabilities;
    use crate::provider_registry::ModelSpec;
    use crate::provider_registry::ProviderKind;
    use crate::provider_registry::ProviderSpec;
    use bytes::Bytes;
    use codex_keyring_store::tests::MockKeyringStore;
    use codex_protocol::openai_models::ReasoningEffort;
    use futures::stream;
    use http::HeaderMap;
    use http::Method;
    use http::StatusCode;
    use serde_json::json;
    use std::sync::Mutex;
    use std::sync::atomic::AtomicUsize;
    use std::sync::atomic::Ordering;

    const SENTINEL: &str = "adapter-route-secret-marker";
    type CapturedRoute = (String, String, String, String);
    type CapturedRoutes = Arc<Mutex<Vec<CapturedRoute>>>;

    #[derive(Debug)]
    struct FakeEnvironment;

    impl EnvironmentSource for FakeEnvironment {
        fn value(&self, name: &str) -> Option<String> {
            (name == "FAKE_API_KEY").then(|| SENTINEL.to_string())
        }
    }

    #[derive(Clone, Debug)]
    struct CapturingAdapter {
        id: AdapterId,
        captured: CapturedRoutes,
    }

    impl ModelAdapter for CapturingAdapter {
        fn id(&self) -> &AdapterId {
            &self.id
        }

        fn execute<'a>(&'a self, request: RoutedModelRequest) -> AdapterFuture<'a, Response> {
            let captured = self.captured.clone();
            Box::pin(async move {
                captured.lock().unwrap().push((
                    request.model.id.to_string(),
                    request.provider.id.to_string(),
                    request.credential.expose_secret().to_string(),
                    request.codex_request.url,
                ));
                Ok(Response {
                    status: StatusCode::OK,
                    headers: HeaderMap::new(),
                    body: Bytes::from_static(b"adapter-response"),
                })
            })
        }

        fn stream<'a>(&'a self, _request: RoutedModelRequest) -> AdapterFuture<'a, StreamResponse> {
            Box::pin(async move {
                Ok(StreamResponse {
                    status: StatusCode::OK,
                    headers: HeaderMap::new(),
                    bytes: Box::pin(stream::empty()),
                })
            })
        }
    }

    fn registry() -> Arc<ProviderRegistry> {
        let provider = ProviderSpec {
            id: ProviderId::new("fake").unwrap(),
            display_name: "Fake".to_string(),
            credential_env: "FAKE_API_KEY".to_string(),
            transport: ProviderTransport::Adapter {
                adapter_id: AdapterId::new("fake-adapter").unwrap(),
            },
            kind: ProviderKind::ModelProvider,
            validation_policy: CredentialValidationPolicy::Eager,
        };
        let model = ModelSpec {
            id: ProductModelId::new("fake/model").unwrap(),
            display_name: "Fake Model".to_string(),
            description: "test".to_string(),
            provider_id: provider.id.clone(),
            upstream_model_id: "upstream-model".to_string(),
            is_default: true,
            capabilities: ModelCapabilities {
                context_window: 128_000,
                max_output_tokens: 16_384,
                supports_images: false,
                supports_parallel_tool_calls: true,
                supports_search_tool: false,
                supports_reasoning_summaries: false,
                reasoning_efforts: vec![ReasoningEffort::High],
                base_instructions: "test".to_string(),
            },
        };
        Arc::new(
            ProviderRegistry::new(
                vec![provider],
                vec![model],
                vec![AdapterRegistration {
                    id: AdapterId::new("fake-adapter").unwrap(),
                    production_ready: true,
                }],
                vec![],
            )
            .unwrap(),
        )
    }

    fn direct_model(provider_id: &str, model_id: &str, upstream_model_id: &str) -> ModelSpec {
        ModelSpec {
            id: ProductModelId::new(model_id).unwrap(),
            display_name: "Test Model".to_string(),
            description: "test".to_string(),
            provider_id: ProviderId::new(provider_id).unwrap(),
            upstream_model_id: upstream_model_id.to_string(),
            is_default: true,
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

    fn credentials() -> Arc<CredentialResolver> {
        let store = Arc::new(KeychainCredentialStore::new(Arc::new(
            MockKeyringStore::default(),
        )));
        let store: Arc<dyn CredentialRecordStore> = store;
        Arc::new(CredentialResolver::new(Arc::new(FakeEnvironment), store))
    }

    #[tokio::test]
    async fn routes_registered_models_to_their_runtime_adapter() {
        let captured = Arc::new(Mutex::new(Vec::new()));
        let adapter: Arc<dyn ModelAdapter> = Arc::new(CapturingAdapter {
            id: AdapterId::new("fake-adapter").unwrap(),
            captured: captured.clone(),
        });
        let adapters = Arc::new(AdapterRegistry::new(vec![adapter]).unwrap());
        let upstream = HttpTransportHandle::new(
            |_request| async {
                Err(TransportError::Build(
                    "upstream must not receive routed models".to_string(),
                ))
            },
            |_request| async {
                Err(TransportError::Build(
                    "upstream must not receive routed models".to_string(),
                ))
            },
        );
        let transport = CatalystTransport::new(
            registry(),
            adapters,
            Arc::new(DirectResponsesRegistry::new(vec![]).unwrap()),
            credentials(),
            upstream,
        );
        let request = Request::new(
            Method::POST,
            "https://catalyst.invalid/v1/responses".to_string(),
        )
        .with_json(&json!({"model":"fake/model"}));

        let response = transport.execute(request).await.unwrap();

        assert_eq!(response.body, Bytes::from_static(b"adapter-response"));
        assert_eq!(
            captured.lock().unwrap().as_slice(),
            [(
                "fake/model".to_string(),
                "fake".to_string(),
                SENTINEL.to_string(),
                "https://catalyst.invalid/v1/responses".to_string(),
            )]
        );
    }

    #[tokio::test]
    async fn non_responses_requests_continue_to_the_original_upstream() {
        let upstream = HttpTransportHandle::new(
            |request| async move {
                assert!(matches!(request.body, Some(RequestBody::Json(_))));
                Ok(Response {
                    status: StatusCode::OK,
                    headers: HeaderMap::new(),
                    body: Bytes::from_static(b"upstream-response"),
                })
            },
            |_request| async { Err(TransportError::Build("stream not used".to_string())) },
        );
        let transport = CatalystTransport::new(
            registry(),
            Arc::new(AdapterRegistry::new(vec![]).unwrap()),
            Arc::new(DirectResponsesRegistry::new(vec![]).unwrap()),
            credentials(),
            upstream,
        );
        let request = Request::new(
            Method::POST,
            "https://catalyst.invalid/v1/models".to_string(),
        )
        .with_json(&json!({"model":"fake/model"}));

        let response = transport.execute(request).await.unwrap();

        assert_eq!(response.body, Bytes::from_static(b"upstream-response"));
    }

    #[tokio::test]
    async fn a_provider_override_takes_that_provider_off_the_shared_client() {
        // The override exists so one provider can leave the ambient proxy behind; if routing ever
        // fell back to the shared client the traffic would silently go back through it.
        let provider = ProviderSpec {
            id: ProviderId::new("openai").unwrap(),
            display_name: "OpenAI".to_string(),
            credential_env: "FAKE_API_KEY".to_string(),
            transport: ProviderTransport::DirectResponses {
                policy_id: crate::ids::DirectResponsesPolicyId::new(crate::openai::POLICY_ID)
                    .unwrap(),
            },
            kind: ProviderKind::ModelProvider,
            validation_policy: CredentialValidationPolicy::Eager,
        };
        let models = vec![direct_model("openai", "openai/gpt-5.6-sol", "gpt-5.6-sol")];
        let registry = Arc::new(
            ProviderRegistry::new(
                vec![provider],
                models,
                vec![],
                vec![DirectResponsesRegistration {
                    id: crate::ids::DirectResponsesPolicyId::new(crate::openai::POLICY_ID).unwrap(),
                    production_ready: true,
                }],
            )
            .unwrap(),
        );
        let shared = HttpTransportHandle::new(
            |_request| async {
                Err(TransportError::Build(
                    "the shared client must not carry this provider".to_string(),
                ))
            },
            |_request| async {
                Err(TransportError::Build(
                    "the shared client must not carry this provider".to_string(),
                ))
            },
        );
        let dedicated_calls = Arc::new(AtomicUsize::new(0));
        let dedicated = HttpTransportHandle::new(
            |_request| async { Err(TransportError::Build("execute not used".to_string())) },
            {
                let dedicated_calls = dedicated_calls.clone();
                move |_request| {
                    let dedicated_calls = dedicated_calls.clone();
                    async move {
                        dedicated_calls.fetch_add(1, Ordering::SeqCst);
                        Ok(StreamResponse {
                            status: StatusCode::OK,
                            headers: HeaderMap::new(),
                            bytes: Box::pin(stream::iter(vec![Ok(Bytes::from_static(
                                b"data: {\"type\":\"response.completed\",\"response\":{\"output\":[]}}\n\n",
                            ))])),
                        })
                    }
                }
            },
        );
        let policies: Vec<Arc<dyn DirectResponsesPolicy>> = vec![Arc::new(
            crate::openai::policy::OpenAiPolicy::new("https://openai.example.test/v1"),
        )];
        let transport = CatalystTransport::new(
            registry,
            Arc::new(AdapterRegistry::new(vec![]).unwrap()),
            Arc::new(DirectResponsesRegistry::new(policies).unwrap()),
            credentials(),
            shared,
        )
        .with_provider_upstream(ProviderId::new("openai").unwrap(), dedicated);

        let request = Request::new(
            Method::POST,
            "https://catalyst.invalid/v1/responses".to_string(),
        )
        .with_json(&json!({
            "model": "openai/gpt-5.6-sol",
            "input": "hi",
            "stream": true
        }));
        let output = String::from_utf8(
            consume(transport.stream(request).await.unwrap())
                .await
                .unwrap(),
        )
        .unwrap();

        assert!(output.contains("response.completed"), "{output}");
        assert_eq!(dedicated_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn providers_without_an_override_keep_the_shared_client() {
        let shared_calls = Arc::new(AtomicUsize::new(0));
        let shared = HttpTransportHandle::new(
            {
                let shared_calls = shared_calls.clone();
                move |_request| {
                    let shared_calls = shared_calls.clone();
                    async move {
                        shared_calls.fetch_add(1, Ordering::SeqCst);
                        Ok(Response {
                            status: StatusCode::OK,
                            headers: HeaderMap::new(),
                            body: Bytes::from_static(b"upstream-response"),
                        })
                    }
                }
            },
            |_request| async { Err(TransportError::Build("stream not used".to_string())) },
        );
        let dedicated = HttpTransportHandle::new(
            |_request| async {
                Err(TransportError::Build(
                    "an unrelated provider must not borrow this client".to_string(),
                ))
            },
            |_request| async {
                Err(TransportError::Build(
                    "an unrelated provider must not borrow this client".to_string(),
                ))
            },
        );
        let transport = CatalystTransport::new(
            registry(),
            Arc::new(AdapterRegistry::new(vec![]).unwrap()),
            Arc::new(DirectResponsesRegistry::new(vec![]).unwrap()),
            credentials(),
            shared,
        )
        .with_provider_upstream(ProviderId::new("openai").unwrap(), dedicated);
        let request = Request::new(
            Method::POST,
            "https://catalyst.invalid/v1/models".to_string(),
        )
        .with_json(&json!({"model":"fake/model"}));

        let response = transport.execute(request).await.unwrap();

        assert_eq!(response.body, Bytes::from_static(b"upstream-response"));
        assert_eq!(shared_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn qwen_direct_agent_loop() {
        let provider = ProviderSpec {
            id: ProviderId::new("qwen").unwrap(),
            display_name: "Qwen".to_string(),
            credential_env: "FAKE_API_KEY".to_string(),
            transport: ProviderTransport::DirectResponses {
                policy_id: crate::ids::DirectResponsesPolicyId::new(crate::qwen::POLICY_ID)
                    .unwrap(),
            },
            kind: ProviderKind::ModelProvider,
            validation_policy: CredentialValidationPolicy::Eager,
        };
        let models = vec![direct_model("qwen", "qwen/qwen3.8-max", "qwen3.8-max")];
        let registry = Arc::new(
            ProviderRegistry::new(
                vec![provider],
                models,
                vec![],
                vec![DirectResponsesRegistration {
                    id: crate::ids::DirectResponsesPolicyId::new(crate::qwen::POLICY_ID).unwrap(),
                    production_ready: true,
                }],
            )
            .unwrap(),
        );
        let captured = Arc::new(Mutex::new(Vec::<Request>::new()));
        let call_index = Arc::new(AtomicUsize::new(0));
        let upstream = HttpTransportHandle::new(
            |_request| async { Err(TransportError::Build("execute not used".to_string())) },
            {
                let captured = captured.clone();
                let call_index = call_index.clone();
                move |request| {
                    let captured = captured.clone();
                    let call_index = call_index.clone();
                    async move {
                        let function_name = request
                            .body
                            .as_ref()
                            .and_then(|body| match body {
                                RequestBody::Json(body) => body.pointer("/tools/0/name"),
                                RequestBody::EncodedJson(_) | RequestBody::Raw(_) => None,
                            })
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("inspect")
                            .to_string();
                        captured.lock().unwrap().push(request);
                        let bytes = match call_index.fetch_add(1, Ordering::SeqCst) {
                            0 => Bytes::from(format!(
                                concat!(
                                    "data: {{\"type\":\"response.output_item.added\",\"item\":{{\"type\":\"function_call\",\"call_id\":\"call-1\",\"name\":\"{}\",\"arguments\":\"{{}}\"}}}}\n\n",
                                    "data: {{\"type\":\"response.completed\",\"response\":{{\"output\":[{{\"type\":\"function_call\",\"call_id\":\"call-1\",\"name\":\"{}\",\"arguments\":\"{{}}\"}}]}}}}\n\n"
                                ),
                                function_name, function_name
                            )),
                            1 => Bytes::from_static(concat!(
                                "data: {\"type\":\"response.output_text.delta\",\"delta\":\"done\"}\n\n",
                                "data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\"}]}}\n\n"
                            ).as_bytes()),
                            _ => return Err(TransportError::Build("unexpected call".to_string())),
                        };
                        Ok(StreamResponse {
                            status: StatusCode::OK,
                            headers: HeaderMap::new(),
                            bytes: Box::pin(stream::iter(vec![Ok(bytes)])),
                        })
                    }
                }
            },
        );
        let policies: Vec<Arc<dyn DirectResponsesPolicy>> = vec![Arc::new(
            crate::qwen::policy::QwenPolicy::new("https://qwen.example.test/v1"),
        )];
        let transport = CatalystTransport::new(
            registry,
            Arc::new(AdapterRegistry::new(vec![]).unwrap()),
            Arc::new(DirectResponsesRegistry::new(policies).unwrap()),
            credentials(),
            upstream,
        );
        let tools = json!([{
            "type":"namespace", "name":"web", "description":"web tools",
            "tools":[{
                "type":"function", "name":"run", "description":"run search",
                "parameters":{"type":"object","properties":{}},
                "strict":false,
                "defer_loading":false
            }]
        }]);
        let first = Request::new(
            Method::POST,
            "https://catalyst.invalid/v1/responses".to_string(),
        )
        .with_json(&json!({
            "model": "qwen/qwen3.8-max",
            "input": "inspect",
            "stream": true,
            "tools": tools,
            "tool_choice": "auto",
            "parallel_tool_calls": false
        }));
        let first_output = consume(transport.stream(first).await.unwrap())
            .await
            .unwrap();
        let first_output = String::from_utf8(first_output).unwrap();
        assert!(first_output.contains("\"name\":\"run\""));
        assert!(first_output.contains("\"namespace\":\"web\""));

        let second = Request::new(
            Method::POST,
            "https://catalyst.invalid/v1/responses".to_string(),
        )
        .with_json(&json!({
            "model": "qwen/qwen3.8-max",
            "input": [
                {"type":"function_call","call_id":"call-1","name":"run","namespace":"web","arguments":"{}"},
                {"type":"function_call_output","call_id":"call-1","output":"result"}
            ],
            "stream": true,
            "tools": tools,
            "tool_choice": "auto",
            "parallel_tool_calls": false
        }));
        consume(transport.stream(second).await.unwrap())
            .await
            .unwrap();

        let captured = captured.lock().unwrap();
        assert_eq!(captured.len(), 2);
        for request in captured.iter() {
            assert_eq!(request.url, "https://qwen.example.test/v1/responses");
            let Some(RequestBody::Json(body)) = request.body.as_ref() else {
                panic!("expected normalized JSON");
            };
            assert_eq!(body["model"], "qwen3.8-max");
            assert_eq!(body["tools"].as_array().unwrap().len(), 1);
            assert_eq!(body["tools"][0]["type"], "function");
            assert!(
                body["tools"][0]["name"]
                    .as_str()
                    .unwrap()
                    .starts_with("catalyst_ns_")
            );
        }
        let Some(RequestBody::Json(second)) = captured[1].body.as_ref() else {
            panic!("expected second JSON body");
        };
        assert_eq!(second["input"][1]["type"], "function_call_output");
        assert_eq!(second["input"][1]["output"], "result");
        assert_eq!(second["input"][0].get("namespace"), None);
        assert_eq!(second["input"][0]["name"], second["tools"][0]["name"]);
    }

    async fn consume(mut response: StreamResponse) -> Result<Vec<u8>, TransportError> {
        use futures::StreamExt;
        let mut output = Vec::new();
        while let Some(chunk) = response.bytes.next().await {
            output.extend_from_slice(&chunk?);
        }
        Ok(output)
    }
}

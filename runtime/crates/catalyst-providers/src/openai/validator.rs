use catalyst_credentials::credential_validation::CredentialValidator;
use catalyst_credentials::credential_validation::ValidationFuture;
use catalyst_credentials::credential_validation::ValidationOutcome;
use catalyst_provider_core::provider_registry::ProviderSpec;
use codex_client::HttpTransport;
use codex_client::HttpTransportHandle;
use codex_client::Request;
use codex_client::TransportError;
use codex_utils_sensitive_string::SensitiveString;
use http::HeaderValue;
use http::Method;
use serde_json::Value;

/// Validates an OpenAI key with a listing call rather than a generation call: it is free, has no
/// model-availability coupling, and still exercises the exact credential path.
#[derive(Clone, Debug)]
pub struct OpenAiCredentialValidator {
    transport: HttpTransportHandle,
    models_url: String,
}

impl OpenAiCredentialValidator {
    pub fn new(transport: HttpTransportHandle, base_url: impl Into<String>) -> Self {
        Self {
            transport,
            models_url: format!("{}/models", base_url.into().trim_end_matches('/')),
        }
    }
}

impl CredentialValidator for OpenAiCredentialValidator {
    fn validate<'a>(
        &'a self,
        _provider: &'a ProviderSpec,
        credential: &'a SensitiveString,
    ) -> ValidationFuture<'a> {
        Box::pin(async move {
            let mut authorization =
                match HeaderValue::from_str(&format!("Bearer {}", credential.expose_secret())) {
                    Ok(value) => value,
                    Err(_) => return ValidationOutcome::AuthenticationRejected,
                };
            authorization.set_sensitive(true);
            let mut request = Request::new(Method::GET, self.models_url.clone());
            request
                .headers
                .insert(http::header::AUTHORIZATION, authorization);
            match self.transport.execute(request).await {
                Ok(response) => {
                    let valid = serde_json::from_slice::<Value>(&response.body)
                        .ok()
                        .is_some_and(|value| {
                            value.get("object").and_then(Value::as_str) == Some("list")
                                && value.get("data").is_some_and(Value::is_array)
                        });
                    if valid {
                        ValidationOutcome::Valid
                    } else {
                        ValidationOutcome::InvalidValidationResponse
                    }
                }
                Err(TransportError::Http { status, .. })
                    if matches!(status.as_u16(), 401 | 403) =>
                {
                    ValidationOutcome::AuthenticationRejected
                }
                Err(_) => ValidationOutcome::TransientUnavailable {
                    warning: "Credential validation is temporarily unavailable.".to_string(),
                },
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use catalyst_provider_core::ids::DirectResponsesPolicyId;
    use catalyst_provider_core::ids::ProviderId;
    use catalyst_provider_core::provider_registry::CredentialValidationPolicy;
    use catalyst_provider_core::provider_registry::ProviderKind;
    use catalyst_provider_core::provider_registry::ProviderTransport;
    use codex_client::Response;
    use http::HeaderMap;
    use http::StatusCode;
    use std::sync::Arc;
    use std::sync::Mutex;

    fn provider() -> ProviderSpec {
        ProviderSpec {
            id: ProviderId::new("openai").unwrap(),
            display_name: "OpenAI".to_string(),
            credential_env: "CATALYST_OPENAI_API_KEY".to_string(),
            transport: ProviderTransport::DirectResponses {
                policy_id: DirectResponsesPolicyId::new(crate::openai::POLICY_ID).unwrap(),
            },
            kind: ProviderKind::ModelProvider,
            validation_policy: CredentialValidationPolicy::Eager,
        }
    }

    fn validator(
        result: Result<Response, TransportError>,
        captured: Arc<Mutex<Vec<Request>>>,
    ) -> OpenAiCredentialValidator {
        let result = Arc::new(Mutex::new(Some(result)));
        OpenAiCredentialValidator::new(
            HttpTransportHandle::new(
                move |request| {
                    let result = result.clone();
                    let captured = captured.clone();
                    async move {
                        captured.lock().unwrap().push(request);
                        result.lock().unwrap().take().unwrap()
                    }
                },
                |_request| async {
                    Err(TransportError::Build("stream must not be used".to_string()))
                },
            ),
            "https://api.example.test/v1",
        )
    }

    #[tokio::test]
    async fn lists_models_with_the_credential_and_accepts_a_list_response() {
        const SECRET: &str = "openai-validator-secret-marker";
        let captured = Arc::new(Mutex::new(Vec::new()));
        let response = Response {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            body: Bytes::from_static(br#"{"object":"list","data":[{"id":"gpt-5.6-terra"}]}"#),
        };
        let outcome = validator(Ok(response), captured.clone())
            .validate(&provider(), &SensitiveString::new(SECRET.to_string()))
            .await;
        assert_eq!(outcome, ValidationOutcome::Valid);
        let request = captured.lock().unwrap().pop().unwrap();
        assert_eq!(request.method, Method::GET);
        assert_eq!(request.url, "https://api.example.test/v1/models");
        assert_eq!(
            request.headers[http::header::AUTHORIZATION].as_bytes(),
            format!("Bearer {SECRET}").as_bytes()
        );
        assert!(!format!("{request:?}").contains(SECRET));
    }

    #[tokio::test]
    async fn classifies_auth_transient_and_malformed_without_leaking_the_credential() {
        const SECRET: &str = "openai-validator-error-secret";
        let key = SensitiveString::new(SECRET.to_string());
        for status in [StatusCode::UNAUTHORIZED, StatusCode::FORBIDDEN] {
            let outcome = validator(
                Err(TransportError::Http {
                    status,
                    url: None,
                    headers: None,
                    body: Some(SECRET.to_string()),
                }),
                Arc::new(Mutex::new(Vec::new())),
            )
            .validate(&provider(), &key)
            .await;
            assert_eq!(outcome, ValidationOutcome::AuthenticationRejected);
        }
        let transient = validator(
            Err(TransportError::Network(SECRET.to_string())),
            Arc::new(Mutex::new(Vec::new())),
        )
        .validate(&provider(), &key)
        .await;
        assert!(
            matches!(transient, ValidationOutcome::TransientUnavailable { warning } if !warning.contains(SECRET))
        );
        let malformed = Response {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            body: Bytes::from_static(b"not-json"),
        };
        assert_eq!(
            validator(Ok(malformed), Arc::new(Mutex::new(Vec::new())))
                .validate(&provider(), &key)
                .await,
            ValidationOutcome::InvalidValidationResponse
        );
    }
}

use crate::model_list_validator::ModelListCredentialValidator;
use crate::model_list_validator::bearer_headers;
use crate::model_list_validator::openai_list_envelope;
use catalyst_credentials::credential_validation::CredentialValidator;
use catalyst_credentials::credential_validation::ValidationFuture;
use catalyst_provider_core::provider_registry::ProviderSpec;
use codex_client::HttpTransportHandle;
use codex_utils_sensitive_string::SensitiveString;

#[derive(Clone, Debug)]
pub struct QwenCredentialValidator {
    inner: ModelListCredentialValidator,
}

impl QwenCredentialValidator {
    pub fn new(transport: HttpTransportHandle, base_url: impl Into<String>) -> Self {
        Self {
            inner: ModelListCredentialValidator::new(
                transport,
                format!("{}/models", base_url.into().trim_end_matches('/')),
                bearer_headers,
                openai_list_envelope,
            ),
        }
    }
}

impl CredentialValidator for QwenCredentialValidator {
    fn validate<'a>(
        &'a self,
        _provider: &'a ProviderSpec,
        credential: &'a SensitiveString,
    ) -> ValidationFuture<'a> {
        self.inner.validate(credential)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use catalyst_credentials::credential_validation::ValidationOutcome;
    use catalyst_provider_core::ids::DirectResponsesPolicyId;
    use catalyst_provider_core::ids::ProviderId;
    use catalyst_provider_core::provider_registry::CredentialValidationPolicy;
    use catalyst_provider_core::provider_registry::ProviderKind;
    use catalyst_provider_core::provider_registry::ProviderTransport;
    use codex_client::Request;
    use codex_client::Response;
    use codex_client::TransportError;
    use http::HeaderMap;
    use http::Method;
    use http::StatusCode;
    use std::sync::Arc;
    use std::sync::Mutex;

    fn provider() -> ProviderSpec {
        ProviderSpec {
            id: ProviderId::new("qwen").unwrap(),
            display_name: "Qwen".to_string(),
            credential_env: "CATALYST_QWEN_API_KEY".to_string(),
            transport: ProviderTransport::DirectResponses {
                policy_id: DirectResponsesPolicyId::new(crate::qwen::POLICY_ID).unwrap(),
            },
            kind: ProviderKind::ModelProvider,
            validation_policy: CredentialValidationPolicy::Eager,
        }
    }

    fn validator(
        result: Result<Response, TransportError>,
        captured: Arc<Mutex<Vec<Request>>>,
    ) -> QwenCredentialValidator {
        let result = Arc::new(Mutex::new(Some(result)));
        QwenCredentialValidator::new(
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
            "https://example.test/compatible-mode/v1",
        )
    }

    #[tokio::test]
    async fn lists_models_without_a_generation_body() {
        const SECRET: &str = "qwen-validator-secret-marker";
        let captured = Arc::new(Mutex::new(Vec::new()));
        let response = Response {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            body: Bytes::from_static(br#"{"object":"list","data":[]}"#),
        };
        let outcome = validator(Ok(response), captured.clone())
            .validate(&provider(), &SensitiveString::new(SECRET.to_string()))
            .await;
        assert_eq!(outcome, ValidationOutcome::Valid);
        let request = captured.lock().unwrap().pop().unwrap();
        assert_eq!(
            request.url,
            "https://example.test/compatible-mode/v1/models"
        );
        assert_eq!(request.method, Method::GET);
        assert_eq!(
            request.headers[http::header::AUTHORIZATION],
            format!("Bearer {SECRET}")
        );
        assert!(request.body.is_none());
    }

    #[tokio::test]
    async fn classifies_auth_transient_and_malformed_without_leaking_provider_body() {
        const SECRET: &str = "qwen-validator-error-secret";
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
        let deferred = validator(
            Err(TransportError::Http {
                status: StatusCode::NOT_FOUND,
                url: None,
                headers: None,
                body: Some(SECRET.to_string()),
            }),
            Arc::new(Mutex::new(Vec::new())),
        )
        .validate(&provider(), &key)
        .await;
        assert!(
            matches!(deferred, ValidationOutcome::Deferred { warning } if !warning.contains(SECRET))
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

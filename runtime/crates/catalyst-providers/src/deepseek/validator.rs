use crate::model_list_validator::ModelListCredentialValidator;
use crate::model_list_validator::bearer_headers;
use crate::model_list_validator::openai_list_envelope;
use catalyst_credentials::credential_validation::CredentialValidator;
use catalyst_credentials::credential_validation::ValidationFuture;
use catalyst_provider_core::provider_registry::ProviderSpec;
use codex_client::HttpTransportHandle;
use codex_utils_sensitive_string::SensitiveString;

#[derive(Clone, Debug)]
pub struct DeepSeekCredentialValidator {
    inner: ModelListCredentialValidator,
}

impl DeepSeekCredentialValidator {
    pub fn new(transport: HttpTransportHandle, base_url: impl Into<String>) -> Self {
        let api_root = base_url.into().trim_end_matches('/').to_string();
        Self {
            inner: ModelListCredentialValidator::new(
                transport,
                format!("{api_root}/models"),
                bearer_headers,
                openai_list_envelope,
            ),
        }
    }
}

impl CredentialValidator for DeepSeekCredentialValidator {
    fn validate<'a>(
        &'a self,
        _provider: &'a ProviderSpec,
        credential: &'a SensitiveString,
    ) -> ValidationFuture<'a> {
        self.inner.validate(credential)
    }

    fn validate_with_base_url<'a>(
        &'a self,
        _provider: &'a ProviderSpec,
        credential: &'a SensitiveString,
        base_url: Option<&'a str>,
    ) -> ValidationFuture<'a> {
        match base_url.map(str::trim).filter(|value| !value.is_empty()) {
            Some(custom) => {
                let endpoint = format!("{}/models", custom.trim_end_matches('/'));
                self.inner.validate_at_endpoint(endpoint, credential)
            }
            None => self.inner.validate(credential),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use catalyst_credentials::credential_validation::ValidationOutcome;
    use codex_client::Request;
    use codex_client::Response;
    use codex_client::TransportError;
    use http::HeaderMap;
    use http::StatusCode;
    use std::sync::Arc;
    use std::sync::Mutex;

    fn provider() -> ProviderSpec {
        ProviderSpec {
            id: crate::ids::ProviderId::new("deepseek").unwrap(),
            display_name: "DeepSeek".to_string(),
            credential_env: "CATALYST_DEEPSEEK_API_KEY".to_string(),
            transport: crate::provider_registry::ProviderTransport::DirectResponses {
                policy_id: crate::ids::DirectResponsesPolicyId::new(crate::deepseek::POLICY_ID)
                    .unwrap(),
            },
            kind: crate::provider_registry::ProviderKind::ModelProvider,
            validation_policy: crate::provider_registry::CredentialValidationPolicy::Eager,
        }
    }

    fn validator(result: Result<Response, TransportError>) -> DeepSeekCredentialValidator {
        let result = Arc::new(Mutex::new(Some(result)));
        DeepSeekCredentialValidator::new(
            HttpTransportHandle::new(
                move |_request| {
                    let result = result.clone();
                    async move { result.lock().unwrap().take().unwrap() }
                },
                |_request| async move {
                    Err(TransportError::Build(
                        "stream should not be used for validation".to_string(),
                    ))
                },
            ),
            "https://example.test",
        )
    }

    fn success() -> Response {
        Response {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            body: Bytes::from_static(br#"{"object":"list","data":[]}"#),
        }
    }

    #[tokio::test]
    async fn lists_models_without_a_generation_body() {
        const SECRET: &str = "deepseek-validator-secret";
        let captured = Arc::new(Mutex::new(None::<Request>));
        let request_slot = captured.clone();
        let validator = DeepSeekCredentialValidator::new(
            HttpTransportHandle::new(
                move |request| {
                    *request_slot.lock().unwrap() = Some(request);
                    async move {
                        Ok(Response {
                            status: StatusCode::OK,
                            headers: HeaderMap::new(),
                            body: Bytes::from_static(br#"{"object":"list","data":[]}"#),
                        })
                    }
                },
                |_request| async move {
                    Err(TransportError::Build("stream must not be used".to_string()))
                },
            ),
            "https://example.test",
        );
        assert_eq!(
            validator
                .validate(&provider(), &SensitiveString::new(SECRET.to_string()))
                .await,
            ValidationOutcome::Valid
        );
        let captured = captured.lock().unwrap();
        let request = captured.as_ref().unwrap();
        assert_eq!(request.method, http::Method::GET);
        assert_eq!(request.url, "https://example.test/models");
        assert_eq!(
            request.headers[http::header::AUTHORIZATION],
            format!("Bearer {SECRET}")
        );
        assert!(request.body.is_none());
    }

    #[tokio::test]
    async fn maps_valid_auth_transient_and_malformed_responses() {
        let key = SensitiveString::new("seeded-secret-marker-7f3c".to_string());
        assert_eq!(
            validator(Ok(success())).validate(&provider(), &key).await,
            ValidationOutcome::Valid
        );
        assert_eq!(
            validator(Err(TransportError::Http {
                status: StatusCode::UNAUTHORIZED,
                url: None,
                headers: None,
                body: Some("seeded-secret-marker-7f3c".to_string()),
            }))
            .validate(&provider(), &key)
            .await,
            ValidationOutcome::AuthenticationRejected
        );
        assert!(matches!(
            validator(Err(TransportError::Http {
                status: StatusCode::TOO_MANY_REQUESTS,
                url: None,
                headers: None,
                body: Some("seeded-secret-marker-7f3c".to_string()),
            }))
            .validate(&provider(), &key)
            .await,
            ValidationOutcome::TransientUnavailable { warning }
                if !warning.contains("seeded-secret-marker-7f3c")
        ));
        let malformed = Response {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            body: Bytes::from_static(b"not-json"),
        };
        assert_eq!(
            validator(Ok(malformed)).validate(&provider(), &key).await,
            ValidationOutcome::InvalidValidationResponse
        );
    }
}

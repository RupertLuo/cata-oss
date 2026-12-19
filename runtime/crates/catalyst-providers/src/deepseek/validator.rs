use crate::model_list_validator::ModelListCredentialValidator;
use crate::model_list_validator::bearer_headers;
use crate::model_list_validator::openai_list_envelope;
use catalyst_credentials::credential_validation::CredentialValidator;
use catalyst_credentials::credential_validation::ValidationFuture;
use catalyst_credentials::credential_validation::ValidationOutcome;
use catalyst_provider_core::provider_registry::ProviderSpec;
use codex_client::HttpTransport;
use codex_client::HttpTransportHandle;
use codex_client::Request;
use codex_client::TransportError;
use http::Method;
use http::StatusCode;
use serde_json::Value;
use url::Url;
use codex_utils_sensitive_string::SensitiveString;

const OFFICIAL_DEEPSEEK_HOST: &str = "api.deepseek.com";
const INSUFFICIENT_BALANCE_WARNING: &str = "Credential saved, but the DeepSeek account has insufficient balance. Top up on the DeepSeek platform and revalidate.";

#[derive(Clone, Debug)]
pub struct DeepSeekCredentialValidator {
    transport: HttpTransportHandle,
    api_root: String,
    inner: ModelListCredentialValidator,
}

impl DeepSeekCredentialValidator {
    pub fn new(transport: HttpTransportHandle, base_url: impl Into<String>) -> Self {
        let api_root = base_url.into().trim_end_matches('/').to_string();
        Self {
            transport: transport.clone(),
            api_root: api_root.clone(),
            inner: ModelListCredentialValidator::new(
                transport,
                format!("{api_root}/models"),
                bearer_headers,
                openai_list_envelope,
            ),
        }
    }

    async fn validate_root(
        &self,
        api_root: String,
        credential: &SensitiveString,
    ) -> ValidationOutcome {
        let models_endpoint = format!("{api_root}/models");
        let outcome = self
            .inner
            .validate_at_endpoint(models_endpoint, credential)
            .await;
        if outcome != ValidationOutcome::Valid || !is_official_deepseek_base_url(&api_root) {
            return outcome;
        }
        self.check_official_balance(&api_root, credential).await
    }

    async fn check_official_balance(
        &self,
        api_root: &str,
        credential: &SensitiveString,
    ) -> ValidationOutcome {
        let Ok(headers) = bearer_headers(credential) else {
            return ValidationOutcome::AuthenticationRejected;
        };
        let mut request = Request::new(Method::GET, format!("{api_root}/user/balance"));
        request.headers.extend(headers);
        match self.transport.execute(request).await {
            Ok(response) => {
                let is_available = serde_json::from_slice::<Value>(&response.body)
                    .ok()
                    .and_then(|value| value.get("is_available").and_then(Value::as_bool));
                if is_available == Some(false) {
                    ValidationOutcome::Deferred {
                        warning: INSUFFICIENT_BALANCE_WARNING.to_string(),
                    }
                } else {
                    ValidationOutcome::Valid
                }
            }
            Err(TransportError::Http { status, .. }) if status == StatusCode::PAYMENT_REQUIRED => {
                ValidationOutcome::Deferred {
                    warning: INSUFFICIENT_BALANCE_WARNING.to_string(),
                }
            }
            Err(error) => {
                tracing::warn!(
                    error = %error,
                    "DeepSeek /user/balance preflight check unavailable; keeping /models verification result"
                );
                ValidationOutcome::Valid
            }
        }
    }
}

fn is_official_deepseek_base_url(api_root: &str) -> bool {
    Url::parse(api_root)
        .ok()
        .and_then(|url| url.host_str().map(str::to_ascii_lowercase))
        .is_some_and(|host| host == OFFICIAL_DEEPSEEK_HOST)
}

impl CredentialValidator for DeepSeekCredentialValidator {
    fn validate<'a>(
        &'a self,
        _provider: &'a ProviderSpec,
        credential: &'a SensitiveString,
    ) -> ValidationFuture<'a> {
        let api_root = self.api_root.clone();
        Box::pin(async move { self.validate_root(api_root, credential).await })
    }

    fn validate_with_base_url<'a>(
        &'a self,
        _provider: &'a ProviderSpec,
        credential: &'a SensitiveString,
        base_url: Option<&'a str>,
    ) -> ValidationFuture<'a> {
        let api_root = match base_url.map(str::trim).filter(|value| !value.is_empty()) {
            Some(custom) => custom.trim_end_matches('/').to_string(),
            None => self.api_root.clone(),
        };
        Box::pin(async move { self.validate_root(api_root, credential).await })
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

    fn queued_validator(
        base_url: &str,
        responses: Vec<Result<Response, TransportError>>,
    ) -> (DeepSeekCredentialValidator, Arc<Mutex<Vec<String>>>) {
        let queue = Arc::new(Mutex::new(std::collections::VecDeque::from(responses)));
        let urls = Arc::new(Mutex::new(Vec::new()));
        let urls_ref = urls.clone();
        let validator = DeepSeekCredentialValidator::new(
            HttpTransportHandle::new(
                move |request| {
                    urls_ref.lock().unwrap().push(request.url.clone());
                    let queue = queue.clone();
                    async move { queue.lock().unwrap().pop_front().unwrap() }
                },
                |_request| async move {
                    Err(TransportError::Build(
                        "stream should not be used for validation".to_string(),
                    ))
                },
            ),
            base_url,
        );
        (validator, urls)
    }

    #[tokio::test]
    async fn official_endpoint_flags_zero_balance_instead_of_verified() {
        let key = SensitiveString::new("sk-deepseek-zero-balance-secret".to_string());
        let zero_balance = Response {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            body: Bytes::from_static(
                br#"{"is_available":false,"balance_infos":[{"currency":"CNY","total_balance":"0.00"}]}"#,
            ),
        };
        let (validator, urls) =
            queued_validator("https://api.deepseek.com", vec![Ok(success()), Ok(zero_balance)]);
        let outcome = validator.validate(&provider(), &key).await;
        assert_eq!(
            outcome,
            ValidationOutcome::Deferred {
                warning: INSUFFICIENT_BALANCE_WARNING.to_string(),
            }
        );
        assert_eq!(
            *urls.lock().unwrap(),
            vec![
                "https://api.deepseek.com/models".to_string(),
                "https://api.deepseek.com/user/balance".to_string(),
            ]
        );
    }

    #[tokio::test]
    async fn official_endpoint_accepts_available_balance_and_degrades_gracefully_on_balance_error()
    {
        let key = SensitiveString::new("sk-deepseek-funded-secret".to_string());
        let funded = Response {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            body: Bytes::from_static(
                br#"{"is_available":true,"balance_infos":[{"currency":"CNY","total_balance":"450.00"}]}"#,
            ),
        };
        let (validator, _) =
            queued_validator("https://api.deepseek.com", vec![Ok(success()), Ok(funded)]);
        assert_eq!(
            validator.validate(&provider(), &key).await,
            ValidationOutcome::Valid
        );

        let (validator, _) = queued_validator(
            "https://api.deepseek.com",
            vec![
                Ok(success()),
                Err(TransportError::Http {
                    status: StatusCode::NOT_FOUND,
                    url: None,
                    headers: None,
                    body: None,
                }),
            ],
        );
        assert_eq!(
            validator.validate(&provider(), &key).await,
            ValidationOutcome::Valid
        );

        let (validator, _) = queued_validator(
            "https://api.deepseek.com",
            vec![
                Ok(success()),
                Err(TransportError::Http {
                    status: StatusCode::PAYMENT_REQUIRED,
                    url: None,
                    headers: None,
                    body: None,
                }),
            ],
        );
        assert_eq!(
            validator.validate(&provider(), &key).await,
            ValidationOutcome::Deferred {
                warning: INSUFFICIENT_BALANCE_WARNING.to_string(),
            }
        );
    }

    #[tokio::test]
    async fn custom_base_url_skips_official_balance_endpoint() {
        let key = SensitiveString::new("sk-custom-proxy".to_string());
        let (validator, urls) = queued_validator("https://api.deepseek.com", vec![Ok(success())]);
        assert_eq!(
            validator
                .validate_with_base_url(&provider(), &key, Some("https://proxy.example.test/v1"))
                .await,
            ValidationOutcome::Valid
        );
        assert_eq!(
            *urls.lock().unwrap(),
            vec!["https://proxy.example.test/v1/models".to_string()]
        );
    }
}

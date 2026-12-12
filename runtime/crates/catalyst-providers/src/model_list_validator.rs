use std::fmt;

use codex_client::{HttpTransport, HttpTransportHandle, Request, TransportError};
use codex_utils_sensitive_string::SensitiveString;
use http::{HeaderMap, Method, StatusCode};
use serde_json::Value;

use catalyst_credentials::credential_validation::CredentialValidator;
use catalyst_credentials::credential_validation::{ValidationFuture, ValidationOutcome};
use catalyst_provider_core::provider_registry::ProviderSpec;

pub(crate) type CredentialHeaderBuilder = fn(&SensitiveString) -> Result<HeaderMap, ()>;
pub(crate) type ModelListEnvelopeRule = fn(&Value) -> bool;

#[derive(Clone)]
pub(crate) struct ModelListCredentialValidator {
    transport: HttpTransportHandle,
    endpoint: String,
    headers: CredentialHeaderBuilder,
    envelope_rule: ModelListEnvelopeRule,
}

#[derive(Clone)]
pub struct StandardResponsesCredentialValidator {
    inner: ModelListCredentialValidator,
}

impl fmt::Debug for StandardResponsesCredentialValidator {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("StandardResponsesCredentialValidator")
            .finish_non_exhaustive()
    }
}

impl StandardResponsesCredentialValidator {
    pub fn new(transport: HttpTransportHandle, endpoint: impl Into<String>) -> Self {
        Self {
            inner: ModelListCredentialValidator::new(
                transport,
                format!("{}/models", endpoint.into().trim_end_matches('/')),
                bearer_headers,
                openai_list_envelope,
            ),
        }
    }
}

impl CredentialValidator for StandardResponsesCredentialValidator {
    fn validate<'a>(
        &'a self,
        _provider: &'a ProviderSpec,
        credential: &'a SensitiveString,
    ) -> ValidationFuture<'a> {
        self.inner.validate(credential)
    }
}

impl fmt::Debug for ModelListCredentialValidator {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ModelListCredentialValidator")
            .field("endpoint", &self.endpoint)
            .finish_non_exhaustive()
    }
}

impl ModelListCredentialValidator {
    pub(crate) fn new(
        transport: HttpTransportHandle,
        endpoint: impl Into<String>,
        headers: CredentialHeaderBuilder,
        envelope_rule: ModelListEnvelopeRule,
    ) -> Self {
        Self {
            transport,
            endpoint: endpoint.into(),
            headers,
            envelope_rule,
        }
    }

    pub(crate) fn validate<'a>(&'a self, credential: &'a SensitiveString) -> ValidationFuture<'a> {
        self.validate_at_endpoint(self.endpoint.clone(), credential)
    }

    pub(crate) fn validate_at_endpoint<'a>(
        &'a self,
        endpoint: String,
        credential: &'a SensitiveString,
    ) -> ValidationFuture<'a> {
        Box::pin(async move {
            let headers = match (self.headers)(credential) {
                Ok(headers) => headers,
                Err(()) => return ValidationOutcome::AuthenticationRejected,
            };
            let mut request = Request::new(Method::GET, endpoint);
            request.headers.extend(headers);
            match self.transport.execute(request).await {
                Ok(response) => {
                    let parsed = serde_json::from_slice::<Value>(&response.body).ok();
                    let valid = parsed.as_ref().is_some_and(self.envelope_rule);
                    if valid {
                        ValidationOutcome::Valid
                    } else {
                        ValidationOutcome::InvalidValidationResponse
                    }
                }
                Err(TransportError::Http { status, .. }) if is_auth_rejection(status) => {
                    ValidationOutcome::AuthenticationRejected
                }
                Err(TransportError::Http { status, .. })
                    if status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error() =>
                {
                    temporarily_unavailable()
                }
                Err(TransportError::Network(_) | TransportError::Timeout) => {
                    temporarily_unavailable()
                }
                Err(TransportError::Http { .. }) => ValidationOutcome::Deferred {
                    warning: "Credential saved; this provider does not currently support metadata validation."
                        .to_string(),
                },
                Err(_) => ValidationOutcome::InvalidValidationResponse,
            }
        })
    }
}

pub(crate) fn bearer_headers(credential: &SensitiveString) -> Result<HeaderMap, ()> {
    let mut authorization =
        http::HeaderValue::from_str(&format!("Bearer {}", credential.expose_secret()))
            .map_err(|_| ())?;
    authorization.set_sensitive(true);
    let mut headers = HeaderMap::new();
    headers.insert(http::header::AUTHORIZATION, authorization);
    Ok(headers)
}

pub(crate) fn openai_list_envelope(value: &Value) -> bool {
    value.get("object").and_then(Value::as_str) == Some("list")
        && value.get("data").is_some_and(Value::is_array)
}

fn is_auth_rejection(status: StatusCode) -> bool {
    matches!(status.as_u16(), 401 | 403)
}

fn temporarily_unavailable() -> ValidationOutcome {
    ValidationOutcome::TransientUnavailable {
        warning: "Credential validation is temporarily unavailable.".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bearer_header_preserves_value_and_redacts_debug() {
        const SECRET: &str = "model-list-validator-secret-marker";
        let headers = bearer_headers(&SensitiveString::new(SECRET.to_string())).unwrap();

        assert_eq!(
            headers[http::header::AUTHORIZATION].as_bytes(),
            format!("Bearer {SECRET}").as_bytes()
        );
        assert!(!format!("{headers:?}").contains(SECRET));
    }
}

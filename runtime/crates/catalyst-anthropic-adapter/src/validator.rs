use crate::policy::AnthropicProviderPolicy;
use crate::transport::build_upstream_request;
use crate::types::AnthropicContentBlock;
use crate::types::AnthropicMessage;
use crate::types::AnthropicRequest;
use crate::types::AnthropicResponse;
use crate::types::AnthropicRole;
use catalyst_credentials::credential_validation::CredentialValidator;
use catalyst_credentials::credential_validation::ValidationFuture;
use catalyst_credentials::credential_validation::ValidationOutcome;
use catalyst_provider_core::provider_registry::ProviderSpec;
use codex_client::HttpTransport;
use codex_client::HttpTransportHandle;
use codex_client::TransportError;
use codex_utils_sensitive_string::SensitiveString;
use http::StatusCode;
use std::fmt;
use std::sync::Arc;

#[derive(Clone)]
pub struct AnthropicCredentialValidator {
    transport: HttpTransportHandle,
    policy: Arc<dyn AnthropicProviderPolicy>,
    upstream_model_id: String,
}

impl AnthropicCredentialValidator {
    pub fn new(
        transport: HttpTransportHandle,
        policy: Arc<dyn AnthropicProviderPolicy>,
        upstream_model_id: impl Into<String>,
    ) -> Self {
        Self {
            transport,
            policy,
            upstream_model_id: upstream_model_id.into(),
        }
    }
}

impl fmt::Debug for AnthropicCredentialValidator {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AnthropicCredentialValidator")
            .field("provider", &self.policy.provider_label())
            .field("upstream_model_id", &self.upstream_model_id)
            .finish()
    }
}

impl CredentialValidator for AnthropicCredentialValidator {
    fn validate<'a>(
        &'a self,
        _provider: &'a ProviderSpec,
        credential: &'a SensitiveString,
    ) -> ValidationFuture<'a> {
        Box::pin(async move {
            let body = AnthropicRequest {
                model: self.upstream_model_id.clone(),
                max_tokens: 1,
                system: None,
                messages: vec![AnthropicMessage {
                    role: AnthropicRole::User,
                    content: vec![AnthropicContentBlock::Text {
                        text: "Reply OK.".to_string(),
                    }],
                }],
                tools: Vec::new(),
                tool_choice: None,
                thinking: None,
                output_config: None,
                stream: false,
            };
            let request =
                match build_upstream_request(self.policy.as_ref(), &body, credential, None) {
                    Ok(request) => request,
                    Err(_) => return ValidationOutcome::InvalidValidationResponse,
                };
            match self.transport.execute(request).await {
                Ok(response) => match serde_json::from_slice::<AnthropicResponse>(&response.body) {
                    Ok(response)
                        if response.r#type == "message"
                            && response.role == AnthropicRole::Assistant =>
                    {
                        ValidationOutcome::Valid
                    }
                    Ok(_) | Err(_) => ValidationOutcome::InvalidValidationResponse,
                },
                Err(TransportError::Http { status, .. })
                    if matches!(status.as_u16(), 401 | 403) =>
                {
                    ValidationOutcome::AuthenticationRejected
                }
                Err(TransportError::Http { status, .. })
                    if status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error() =>
                {
                    self.temporarily_unavailable()
                }
                Err(TransportError::Network(_) | TransportError::Timeout) => {
                    self.temporarily_unavailable()
                }
                Err(_) => ValidationOutcome::InvalidValidationResponse,
            }
        })
    }
}

impl AnthropicCredentialValidator {
    fn temporarily_unavailable(&self) -> ValidationOutcome {
        ValidationOutcome::TransientUnavailable {
            warning: "Credential saved, but validation is temporarily unavailable.".to_string(),
        }
    }
}

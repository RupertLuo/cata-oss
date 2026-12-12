use crate::reasoning_envelope::ReasoningEnvelopePolicy;
use crate::types::AnthropicEffort;
use crate::types::OutputConfig;
use crate::types::ThinkingConfig;
use catalyst_provider_core::error::CatalystResult;
use catalyst_provider_core::ids::AdapterId;
use catalyst_provider_core::provider_registry::ModelSpec;
use codex_client::TransportError;
use codex_protocol::openai_models::ReasoningEffort;
use codex_utils_sensitive_string::SensitiveString;
use http::HeaderMap;
use std::fmt;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReasoningConfig {
    pub thinking: Option<ThinkingConfig>,
    pub output_config: Option<OutputConfig>,
}

impl ReasoningConfig {
    pub fn disabled() -> Self {
        Self {
            thinking: Some(ThinkingConfig::Disabled),
            output_config: None,
        }
    }

    pub fn enabled(effort: Option<AnthropicEffort>) -> Self {
        Self {
            thinking: Some(ThinkingConfig::Enabled),
            output_config: effort.map(|effort| OutputConfig { effort }),
        }
    }

    pub fn omitted() -> Self {
        Self {
            thinking: None,
            output_config: None,
        }
    }

    pub fn thinking_enabled(&self) -> bool {
        self.thinking == Some(ThinkingConfig::Enabled)
    }
}

pub trait AnthropicProviderPolicy: Send + Sync + fmt::Debug {
    fn adapter_id(&self) -> &AdapterId;
    fn provider_label(&self) -> &'static str;
    fn messages_url(&self) -> String;
    fn auth_headers(&self, credential: &SensitiveString) -> Result<HeaderMap, Box<TransportError>>;
    fn reasoning_config(
        &self,
        model: &ModelSpec,
        effort: Option<ReasoningEffort>,
    ) -> CatalystResult<ReasoningConfig>;
    fn supports_user_images(&self, model: &ModelSpec) -> bool;
    fn validate_named_tool_choice(&self, thinking_enabled: bool) -> CatalystResult<()>;
    fn envelope_policy(&self) -> ReasoningEnvelopePolicy;
    fn sanitize_transport_error(&self, error: TransportError) -> TransportError;
    fn copy_diagnostic_headers(&self, source: &HeaderMap, target: &mut HeaderMap);
}

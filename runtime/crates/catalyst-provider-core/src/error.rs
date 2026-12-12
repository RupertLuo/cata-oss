use std::fmt;

pub const MODEL_NOT_REGISTERED: &str = "CATALYST_MODEL_NOT_REGISTERED";
pub const MODEL_UNAVAILABLE: &str = "CATALYST_MODEL_UNAVAILABLE";
pub const CREDENTIAL_MISSING: &str = "CATALYST_CREDENTIAL_MISSING";
pub const CREDENTIAL_REJECTED: &str = "CATALYST_CREDENTIAL_REJECTED";
pub const CREDENTIAL_STORE_UNAVAILABLE: &str = "CATALYST_CREDENTIAL_STORE_UNAVAILABLE";
pub const CREDENTIAL_VALIDATION_FAILED: &str = "CATALYST_CREDENTIAL_VALIDATION_FAILED";
pub const PROVIDER_UNAVAILABLE: &str = "CATALYST_PROVIDER_UNAVAILABLE";
pub const ADAPTER_NOT_AVAILABLE: &str = "CATALYST_ADAPTER_NOT_AVAILABLE";
pub const ADAPTER_REQUEST_INVALID: &str = "CATALYST_ADAPTER_REQUEST_INVALID";
pub const ADAPTER_CONTENT_UNSUPPORTED: &str = "CATALYST_ADAPTER_CONTENT_UNSUPPORTED";
pub const ADAPTER_PROTOCOL_INVALID: &str = "CATALYST_ADAPTER_PROTOCOL_INVALID";
pub const ADAPTER_STREAM_INCOMPLETE: &str = "CATALYST_ADAPTER_STREAM_INCOMPLETE";
pub const ADAPTER_TOOL_INVALID: &str = "CATALYST_ADAPTER_TOOL_INVALID";
pub const DIRECT_RESPONSES_NOT_AVAILABLE: &str = "CATALYST_DIRECT_RESPONSES_NOT_AVAILABLE";
pub const DIRECT_RESPONSES_REQUEST_UNSUPPORTED: &str =
    "CATALYST_DIRECT_RESPONSES_REQUEST_UNSUPPORTED";
pub const DIRECT_RESPONSES_PROTOCOL_INVALID: &str = "CATALYST_DIRECT_RESPONSES_PROTOCOL_INVALID";
pub const DIRECT_RESPONSES_STREAM_INCOMPLETE: &str = "CATALYST_DIRECT_RESPONSES_STREAM_INCOMPLETE";
pub const REGISTRY_INVALID: &str = "CATALYST_REGISTRY_INVALID";
pub const AUTH_REQUIRED: &str = "AUTH_REQUIRED";
pub const AUTH_SERVER_UNAVAILABLE: &str = "AUTH_SERVER_UNAVAILABLE";
pub const AUTHORIZATION_DENIED: &str = "CATALYST_AUTHORIZATION_DENIED";
pub const SKILL_RUNTIME_UNAVAILABLE: &str = "CATALYST_SKILL_RUNTIME_UNAVAILABLE";
pub const PRIVATE_SKILL_AUTHORIZATION_UNAVAILABLE: &str = "PRIVATE_SKILL_AUTHORIZATION_UNAVAILABLE";
pub const BROWSER_TOOL_UNAVAILABLE: &str = "CATALYST_BROWSER_TOOL_UNAVAILABLE";
pub const IMAGE_GENERATION_UNAVAILABLE: &str = "CATALYST_IMAGE_GENERATION_UNAVAILABLE";

pub type CatalystResult<T> = Result<T, CatalystError>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CatalystError {
    code: &'static str,
    message: String,
    action: Option<String>,
}

impl CatalystError {
    pub fn new(code: &'static str, message: impl Into<String>, action: Option<String>) -> Self {
        Self {
            code,
            message: message.into(),
            action,
        }
    }

    pub fn code(&self) -> &'static str {
        self.code
    }

    pub fn message(&self) -> &str {
        &self.message
    }

    pub fn action(&self) -> Option<&str> {
        self.action.as_deref()
    }
}

impl fmt::Display for CatalystError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)?;
        if let Some(action) = &self.action {
            write!(formatter, " {action}")?;
        }
        Ok(())
    }
}

impl std::error::Error for CatalystError {}

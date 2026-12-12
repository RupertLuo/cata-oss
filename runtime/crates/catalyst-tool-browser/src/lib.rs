mod browser_host_gateway;
pub mod extension;
pub mod schema;
pub mod tool;

use secrecy::SecretString;
use url::Url;

const BROWSER_TOOL_URL_ENV: &str = "CATALYST_BROWSER_TOOL_URL";
const BROWSER_TOOL_TOKEN_ENV: &str = "CATALYST_BROWSER_TOOL_TOKEN";

#[derive(Clone)]
pub struct BrowserToolConfig {
    pub endpoint: Url,
    pub token: SecretString,
}

impl std::fmt::Debug for BrowserToolConfig {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("BrowserToolConfig")
            .field("endpoint", &self.endpoint)
            .field("token", &"[REDACTED]")
            .finish()
    }
}

impl BrowserToolConfig {
    pub fn from_env() -> Result<Option<Self>, BrowserToolError> {
        let endpoint = std::env::var(BROWSER_TOOL_URL_ENV).ok();
        let token = std::env::var(BROWSER_TOOL_TOKEN_ENV).ok();
        match (endpoint, token) {
            (None, None) => Ok(None),
            (Some(endpoint), Some(token)) => Self::from_values(&endpoint, &token).map(Some),
            _ => Err(BrowserToolError::Configuration(
                "Electron browser tool URL and token must be configured together.",
            )),
        }
    }

    pub fn from_values(endpoint: &str, token: &str) -> Result<Self, BrowserToolError> {
        let endpoint = Url::parse(endpoint).map_err(|_| {
            BrowserToolError::Configuration("Electron browser tool URL is invalid.")
        })?;
        let host_is_loopback = matches!(
            endpoint.host_str(),
            Some("127.0.0.1") | Some("::1") | Some("[::1]")
        );
        if endpoint.scheme() != "http"
            || !host_is_loopback
            || endpoint.port().is_none()
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
            || !matches!(endpoint.path(), "" | "/")
        {
            return Err(BrowserToolError::Configuration(
                "Electron browser tool URL must be a loopback HTTP origin.",
            ));
        }
        if token.trim().is_empty() {
            return Err(BrowserToolError::Configuration(
                "Electron browser tool token is empty.",
            ));
        }
        Ok(Self {
            endpoint,
            token: SecretString::from(token.to_owned()),
        })
    }
}

#[derive(Clone, Debug, thiserror::Error)]
pub enum BrowserToolError {
    #[error("{0}")]
    Configuration(&'static str),
    #[error("Invalid catalyst_browser.run arguments.")]
    InvalidRequest,
    #[error("Electron browser backend is unavailable.")]
    Unavailable,
    /// The host may already have executed the command; no valid result was received.
    #[error(
        "Browser command result is unknown because a valid response was not received. The command may already have executed. Verify the browser state before deciding whether to retry; do not blindly repeat an action with side effects."
    )]
    InvalidResponse,
}

#[cfg(test)]
mod tests {
    use super::BrowserToolConfig;

    #[test]
    fn accepts_literal_loopback_origins() {
        assert!(BrowserToolConfig::from_values("http://127.0.0.1:32100", "token").is_ok());
        assert!(BrowserToolConfig::from_values("http://[::1]:32100", "token").is_ok());
    }

    #[test]
    fn rejects_non_loopback_or_ambiguous_origins() {
        for endpoint in [
            "https://127.0.0.1:32100",
            "http://localhost:32100",
            "http://example.com:32100",
            "http://127.0.0.1:32100/path",
            "http://user@127.0.0.1:32100",
        ] {
            assert!(
                BrowserToolConfig::from_values(endpoint, "token").is_err(),
                "{endpoint}"
            );
        }
    }
}

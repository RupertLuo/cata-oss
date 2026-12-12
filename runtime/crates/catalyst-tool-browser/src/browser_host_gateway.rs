use std::time::Duration;

use secrecy::ExposeSecret;
use serde_json::Value;

use crate::BrowserToolConfig;
use crate::BrowserToolError;

const RESPONSE_LIMIT_BYTES: usize = 4 * 1024 * 1024;

/// Authenticated transport to the Electron browser host. Thread scoping and
/// native tool output belong to the caller.
#[derive(Clone, Debug)]
pub(crate) struct BrowserHostGateway {
    config: BrowserToolConfig,
    client: reqwest::Client,
}

impl BrowserHostGateway {
    pub(crate) fn new(config: BrowserToolConfig) -> Result<Self, BrowserToolError> {
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(3))
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|_| BrowserToolError::Unavailable)?;
        Ok(Self { config, client })
    }

    pub(crate) async fn execute(&self, command: Value) -> Result<Value, BrowserToolError> {
        let endpoint = self
            .config
            .endpoint
            .join("/v1/browser/commands")
            .map_err(|_| BrowserToolError::Unavailable)?;
        let response = self
            .client
            .post(endpoint)
            .bearer_auth(self.config.token.expose_secret())
            .json(&command)
            .send()
            .await
            .map_err(|error| {
                // Only a connection failure establishes that the command was not sent.
                // Losing the response after dispatch cannot establish execution failure.
                if error.is_connect() {
                    BrowserToolError::Unavailable
                } else {
                    BrowserToolError::InvalidResponse
                }
            })?;
        let status = response.status();
        let bytes = response
            .bytes()
            .await
            .map_err(|_| BrowserToolError::InvalidResponse)?;
        if bytes.len() > RESPONSE_LIMIT_BYTES {
            return Err(BrowserToolError::InvalidResponse);
        }
        let mut value: Value =
            serde_json::from_slice(&bytes).map_err(|_| BrowserToolError::InvalidResponse)?;
        let object = value
            .as_object_mut()
            .ok_or(BrowserToolError::InvalidResponse)?;
        if status.is_success() {
            // HTTP delivery alone does not establish the outcome of a browser action.
            if object.get("ok").and_then(Value::as_bool).is_none() {
                return Err(BrowserToolError::InvalidResponse);
            }
        } else {
            object.insert("ok".to_string(), Value::Bool(false));
            object.entry("error".to_string()).or_insert_with(|| {
                Value::String(format!(
                    "Electron browser command failed with HTTP {status}."
                ))
            });
        }
        Ok(value)
    }
}

#[cfg(test)]
#[path = "browser_host_gateway_tests.rs"]
mod tests;

use catalyst_protocol::AccountStatusResponse;
use catalyst_protocol::DesktopArchitecture;
use catalyst_protocol::DesktopHandshakeRequest;
use catalyst_protocol::DesktopHandshakeResponse;
use catalyst_protocol::DesktopPlatform;
use catalyst_protocol::ProtocolIdentity;
use serde_json::json;
use std::time::Duration;
use thiserror::Error;

use crate::ClientError;
use crate::RpcClient;

const INITIALIZE_REQUEST_TIMEOUT: Duration = Duration::from_secs(90);

pub struct SessionConfig {
    desktop_version: String,
    platform: DesktopPlatform,
    arch: DesktopArchitecture,
    capabilities: Vec<String>,
    identity: ProtocolIdentity,
}

impl SessionConfig {
    pub fn new(
        desktop_version: impl Into<String>,
        platform: DesktopPlatform,
        arch: DesktopArchitecture,
        capabilities: Vec<String>,
    ) -> Self {
        Self {
            desktop_version: desktop_version.into(),
            platform,
            arch,
            capabilities,
            identity: ProtocolIdentity::pinned(),
        }
    }
}

#[derive(Clone)]
pub struct CodexRuntimeSession {
    pub(crate) client: RpcClient,
    capabilities: Vec<String>,
}

impl std::fmt::Debug for CodexRuntimeSession {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("CodexRuntimeSession")
            .finish_non_exhaustive()
    }
}

impl CodexRuntimeSession {
    pub async fn initialize(
        client: RpcClient,
        config: SessionConfig,
    ) -> Result<Self, SessionError> {
        client
            .request_with_timeout(
                "initialize",
                json!({
                    "clientInfo": {
                        "name": "catalyst_workbench",
                        "title": "Catalyst Workbench",
                        "version": config.desktop_version,
                    },
                    "capabilities": { "experimentalApi": true }
                }),
                INITIALIZE_REQUEST_TIMEOUT,
            )
            .await?;
        client.notify("initialized", json!({})).await?;

        let request = DesktopHandshakeRequest {
            desktop_version: config.desktop_version,
            protocol_version: config.identity.private_protocol_version,
            platform: config.platform,
            arch: config.arch,
            capabilities: config.capabilities,
            schema_digest: config.identity.schema_digest.to_string(),
        };
        let value = client
            .request(
                "catalyst/desktop/handshake",
                serde_json::to_value(request).map_err(|_| SessionError::InvalidResponse)?,
            )
            .await?;
        let response: DesktopHandshakeResponse =
            serde_json::from_value(value).map_err(|_| SessionError::InvalidResponse)?;
        validate_handshake(config.identity, &response)?;

        Ok(Self {
            client,
            capabilities: response.capabilities,
        })
    }

    pub fn supports_capability(&self, capability: &str) -> bool {
        self.capabilities.iter().any(|value| value == capability)
    }

    pub async fn account_status(&self) -> Result<AccountStatusResponse, SessionError> {
        let value = self
            .client
            .request("catalyst/account/status", json!({}))
            .await?;
        serde_json::from_value(value).map_err(|_| SessionError::InvalidResponse)
    }
}

fn validate_handshake(
    identity: ProtocolIdentity,
    response: &DesktopHandshakeResponse,
) -> Result<(), SessionError> {
    if response.app_server_version != identity.catalyst_package_version {
        return Err(SessionError::Incompatible("appServerVersion"));
    }
    if response.codex_revision != identity.codex_revision {
        return Err(SessionError::Incompatible("codexRevision"));
    }
    if response.minimum_protocol_version > identity.private_protocol_version
        || response.maximum_protocol_version < identity.private_protocol_version
    {
        return Err(SessionError::Incompatible("protocolVersion"));
    }
    if response.schema_digest != identity.schema_digest {
        return Err(SessionError::Incompatible("schemaDigest"));
    }
    Ok(())
}

#[derive(Clone, Debug, Eq, Error, PartialEq)]
pub enum SessionError {
    #[error("Agent Runtime transport failed")]
    Transport(#[from] ClientError),
    #[error("Agent Runtime response did not match the expected shape")]
    InvalidResponse,
    #[error("Plugin is not available from an installable source")]
    PluginNotFound,
    #[error("Plugin has more than one installable source")]
    PluginSourceAmbiguous,
    #[error("Agent Runtime is incompatible: {0}")]
    Incompatible(&'static str),
}

#[cfg(test)]
mod tests {
    use super::INITIALIZE_REQUEST_TIMEOUT;
    use std::time::Duration;

    #[test]
    fn initialization_allows_slow_authenticated_runtime_startup() {
        assert_eq!(INITIALIZE_REQUEST_TIMEOUT, Duration::from_secs(90));
        assert!(INITIALIZE_REQUEST_TIMEOUT > crate::connection::REQUEST_TIMEOUT);
    }
}

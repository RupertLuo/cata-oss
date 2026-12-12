use std::path::Path;

use catalyst_protocol::{
    WindowsSandboxReadiness, WindowsSandboxReadinessResponse,
    WindowsSandboxSetupCompletedNotification, WindowsSandboxSetupMode,
    WindowsSandboxSetupStartParams, WindowsSandboxSetupStartResponse,
};
use serde_json::Value;

use crate::{CodexRuntimeSession, ServerNotification, SessionError};

impl CodexRuntimeSession {
    pub async fn windows_sandbox_readiness(&self) -> Result<WindowsSandboxReadiness, SessionError> {
        let value = self
            .client
            .request("windowsSandbox/readiness", Value::Null)
            .await?;
        let response: WindowsSandboxReadinessResponse =
            serde_json::from_value(value).map_err(|_| SessionError::InvalidResponse)?;
        Ok(response.status)
    }

    pub async fn windows_sandbox_setup_start(
        &self,
        mode: WindowsSandboxSetupMode,
        cwd: Option<&Path>,
    ) -> Result<(), SessionError> {
        let params = WindowsSandboxSetupStartParams {
            mode,
            cwd: cwd.map(|path| path.to_string_lossy().into_owned()),
        };
        let value = self
            .client
            .request(
                "windowsSandbox/setupStart",
                serde_json::to_value(params).map_err(|_| SessionError::InvalidResponse)?,
            )
            .await?;
        let response: WindowsSandboxSetupStartResponse =
            serde_json::from_value(value).map_err(|_| SessionError::InvalidResponse)?;
        if !response.started {
            return Err(SessionError::InvalidResponse);
        }
        Ok(())
    }
}

pub fn decode_windows_sandbox_setup_completed(
    notification: &ServerNotification,
) -> Result<Option<WindowsSandboxSetupCompletedNotification>, SessionError> {
    if notification.method != "windowsSandbox/setupCompleted" {
        return Ok(None);
    }
    serde_json::from_value(notification.params.clone())
        .map(Some)
        .map_err(|_| SessionError::InvalidResponse)
}

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use thiserror::Error;

const ALLOWED_FACTS: &[&str] = &["exitCode", "pid", "reason", "signal", "win32Code"];

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum ComponentId {
    #[serde(rename = "installation")]
    Installation,
    #[serde(rename = "launcher")]
    Launcher,
    #[serde(rename = "electron-shell")]
    ElectronShell,
    #[serde(rename = "renderer")]
    Renderer,
    #[serde(rename = "local-backend", alias = "core", alias = "local-core")]
    LocalBackend,
    #[serde(rename = "agent-runtime", alias = "app-server")]
    AgentRuntime,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum HealthStatus {
    Healthy,
    Degraded,
    Failed,
    Blocked,
    Disabled,
    Unknown,
    Error,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FailureSeverity {
    Info,
    Recoverable,
    Blocking,
    Fatal,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FailureEvent {
    pub schema_version: u16,
    pub incident_id: String,
    pub startup_session_id: Option<String>,
    pub code: String,
    pub component: ComponentId,
    pub phase: String,
    pub severity: FailureSeverity,
    pub status: HealthStatus,
    pub occurred_at: String,
    pub facts: BTreeMap<String, String>,
}

impl FailureEvent {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        incident_id: &str,
        code: &str,
        component: ComponentId,
        phase: &str,
        severity: FailureSeverity,
        status: HealthStatus,
        occurred_at: &str,
    ) -> Self {
        Self {
            schema_version: 1,
            incident_id: incident_id.into(),
            startup_session_id: None,
            code: code.into(),
            component,
            phase: phase.into(),
            severity,
            status,
            occurred_at: occurred_at.into(),
            facts: BTreeMap::new(),
        }
    }

    pub fn validate(&self) -> Result<(), ContractError> {
        if self.schema_version != 1 {
            return Err(ContractError::Invalid("schemaVersion"));
        }
        bounded("incidentId", &self.incident_id, 1, 64)?;
        if let Some(startup_session_id) = &self.startup_session_id {
            bounded("startupSessionId", startup_session_id, 16, 64)?;
        }
        bounded("code", &self.code, 1, 80)?;
        bounded("phase", &self.phase, 1, 80)?;
        bounded("occurredAt", &self.occurred_at, 20, 40)?;
        validate_facts(&self.facts, 16)
    }
}

pub(crate) fn validate_facts(
    facts: &BTreeMap<String, String>,
    maximum: usize,
) -> Result<(), ContractError> {
    if facts.len() > maximum {
        return Err(ContractError::Invalid("facts"));
    }
    for (key, value) in facts {
        if !ALLOWED_FACTS.contains(&key.as_str()) {
            return Err(ContractError::Invalid("facts"));
        }
        bounded("factValue", value, 1, 256)?;
    }
    Ok(())
}

pub(crate) fn bounded(
    name: &'static str,
    value: &str,
    minimum: usize,
    maximum: usize,
) -> Result<(), ContractError> {
    if value.len() < minimum || value.len() > maximum || value.chars().any(char::is_control) {
        return Err(ContractError::Invalid(name));
    }
    Ok(())
}

#[derive(Debug, Error, Eq, PartialEq)]
pub enum ContractError {
    #[error("invalid {0}")]
    Invalid(&'static str),
}

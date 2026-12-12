use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::{ComponentId, ContractError, bounded, validate_facts};

pub const MAX_STAGE_ACK_BYTES: usize = 512;

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StartupStage {
    LauncherStarted,
    SignatureFastCheckComplete,
    ElectronSpawnRequested,
    ElectronProcessStarted,
    ElectronReady,
    VendorCheckComplete,
    // These Rust names use the architecture vocabulary. The serialized spellings are retained
    // until the launcher/diagnostic schema can be versioned independently.
    #[serde(rename = "coreSpawnRequested")]
    LocalBackendSpawnRequested,
    #[serde(rename = "coreProcessStarted")]
    LocalBackendProcessStarted,
    #[serde(rename = "coreTransportReady")]
    LocalBackendTransportReady,
    RendererLoadStarted,
    RendererReady,
    StartupCompleted,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct StartupStageEvent {
    pub schema_version: u16,
    pub startup_session_id: String,
    pub process_instance_id: String,
    pub sequence: u64,
    pub monotonic_ms: u64,
    pub stage: StartupStage,
    pub component: ComponentId,
    pub facts: BTreeMap<String, String>,
}

impl StartupStageEvent {
    pub fn validate(&self) -> Result<(), ContractError> {
        if self.schema_version != 1 || self.sequence == 0 {
            return Err(ContractError::Invalid("startupEvent"));
        }
        bounded("startupSessionId", &self.startup_session_id, 16, 64)?;
        bounded("processInstanceId", &self.process_instance_id, 1, 64)?;
        validate_facts(&self.facts, 8)
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct StageWireFrame {
    pub credential: String,
    pub event: StartupStageEvent,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StartupAckStatus {
    Accepted,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct StartupStageAck {
    pub schema_version: u16,
    pub startup_session_id: String,
    pub process_instance_id: String,
    pub sequence: u64,
    pub stage: StartupStage,
    pub status: StartupAckStatus,
}

impl StartupStageAck {
    pub fn accepted(event: &StartupStageEvent) -> Result<Self, ContractError> {
        event.validate()?;
        let ack = Self {
            schema_version: 1,
            startup_session_id: event.startup_session_id.clone(),
            process_instance_id: event.process_instance_id.clone(),
            sequence: event.sequence,
            stage: event.stage,
            status: StartupAckStatus::Accepted,
        };
        ack.validate()?;
        Ok(ack)
    }

    pub fn validate(&self) -> Result<(), ContractError> {
        if self.schema_version != 1
            || self.sequence == 0
            || self.stage != StartupStage::StartupCompleted
        {
            return Err(ContractError::Invalid("startupAck"));
        }
        bounded("startupSessionId", &self.startup_session_id, 16, 64)?;
        bounded("processInstanceId", &self.process_instance_id, 1, 64)
    }
}

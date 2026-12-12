use std::collections::HashMap;

use catalyst_doctor_engine::{ContractError, StageWireFrame, StartupStageEvent};
use subtle::ConstantTimeEq;
use thiserror::Error;

const MAX_FRAME_BYTES: usize = 8_192;

/// Validates transient startup progress received from the child process. Durable
/// evidence belongs to Electron's data-root-scoped observability store.
pub struct StageChannelServer {
    validator: StageFrameValidator,
    sequences: HashMap<String, u64>,
}

impl StageChannelServer {
    pub fn create(credential: &str, startup_session_id: &str) -> Result<Self, StageFrameError> {
        Ok(Self {
            validator: StageFrameValidator::new(credential, startup_session_id)?,
            sequences: HashMap::new(),
        })
    }

    pub fn accept_frame(&mut self, frame: &[u8]) -> Result<StartupStageEvent, StageFrameError> {
        let event = self.validator.validate_json(frame)?;
        let previous = self
            .sequences
            .get(&event.process_instance_id)
            .copied()
            .unwrap_or(0);
        if event.sequence <= previous {
            return Err(StageFrameError::InvalidSequence);
        }
        self.sequences
            .insert(event.process_instance_id.clone(), event.sequence);
        Ok(event)
    }
}

pub struct StageFrameValidator {
    credential: [u8; 32],
    startup_session_id: String,
}

impl StageFrameValidator {
    pub fn new(credential: &str, startup_session_id: &str) -> Result<Self, StageFrameError> {
        if credential.len() != 32
            || !credential
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            return Err(StageFrameError::InvalidConfiguration);
        }
        let mut expected = [0_u8; 32];
        expected.copy_from_slice(credential.as_bytes());
        if startup_session_id.len() < 16 || startup_session_id.len() > 64 {
            return Err(StageFrameError::InvalidConfiguration);
        }
        Ok(Self {
            credential: expected,
            startup_session_id: startup_session_id.into(),
        })
    }

    pub fn validate_json(&self, frame: &[u8]) -> Result<StartupStageEvent, StageFrameError> {
        if frame.len() > MAX_FRAME_BYTES {
            return Err(StageFrameError::FrameTooLarge);
        }
        let wire: StageWireFrame =
            serde_json::from_slice(frame).map_err(|_| StageFrameError::InvalidFrame)?;
        if wire.credential.len() != self.credential.len()
            || self
                .credential
                .ct_eq(wire.credential.as_bytes())
                .unwrap_u8()
                != 1
        {
            return Err(StageFrameError::AuthenticationFailed);
        }
        if wire.event.startup_session_id != self.startup_session_id {
            return Err(StageFrameError::SessionMismatch);
        }
        wire.event.validate()?;
        Ok(wire.event)
    }
}

#[derive(Debug, Error)]
pub enum StageFrameError {
    #[error("stage channel configuration is invalid")]
    InvalidConfiguration,
    #[error("stage frame is too large")]
    FrameTooLarge,
    #[error("stage frame is invalid")]
    InvalidFrame,
    #[error("stage frame authentication failed")]
    AuthenticationFailed,
    #[error("stage frame session does not match")]
    SessionMismatch,
    #[error("stage frame sequence did not advance")]
    InvalidSequence,
    #[error("stage event contract is invalid")]
    Contract(#[from] ContractError),
}

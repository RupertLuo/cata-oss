#![forbid(unsafe_code)]

mod account_authority;
mod account_owner_registry;
mod account_session_lifecycle;
mod api_resource_mapper;
mod backend_lifecycle;
mod command_adapter;
mod conversation_workspace;
mod event_bridge;
mod interactions;
mod legacy_account_evidence;
mod local_profile;
pub mod meeting;
mod meeting_transcription;
mod model_usage;
mod ppt_pro;
mod product_conversation;
mod projection_cache;
mod release_selection;
mod runtime_adapter;
mod serve;
mod settings_store;
mod smoke;
mod startup_progress;
pub mod telemetry;
pub mod telemetry_config;
mod telemetry_store;
pub use telemetry::*;
pub use telemetry_config::*;
pub use telemetry_store::*;
mod todo_service;
mod usage_outbox;
mod usage_uploader;
#[cfg(any(target_os = "windows", test))]
mod windows_sandbox;
mod workspace_files;

use std::path::PathBuf;

use catalyst_codex_runtime_client::{
    ClientError, CodexRuntimeCommand, CodexRuntimeProcess, CodexRuntimeSession,
};
use catalyst_codex_runtime_client::{SessionConfig, SessionError};
use catalyst_protocol::{AccountAccessState, AccountStatusResponse, ProtocolIdentity};
use catalyst_protocol::{DesktopArchitecture, DesktopPlatform};
use serde::Serialize;
use thiserror::Error;

pub use account_authority::*;
pub use account_owner_registry::*;
pub use api_resource_mapper::*;
pub use backend_lifecycle::*;
pub use command_adapter::*;
pub use conversation_workspace::*;
pub use event_bridge::*;
pub use interactions::*;
pub use legacy_account_evidence::*;
pub use local_profile::*;
pub use meeting::*;
pub use meeting_transcription::*;
pub use model_usage::*;
pub use ppt_pro::*;
pub use release_selection::*;
pub use runtime_adapter::*;
pub use serve::*;
pub use settings_store::*;
pub use smoke::*;
pub use todo_service::*;
pub use usage_outbox::*;
pub use usage_uploader::*;
pub use workspace_files::*;

#[derive(Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    status: &'static str,
    protocol_version: u32,
    account: DoctorAccount,
}

#[derive(Debug, Eq, PartialEq, Serialize)]
struct DoctorAccount {
    authenticated: bool,
    access: Option<&'static str>,
}

impl DoctorReport {
    pub fn ready(account: AccountStatusResponse) -> Self {
        let access = match account.access {
            Some(AccountAccessState::Active) => Some("active"),
            Some(AccountAccessState::InviteRequired) => Some("inviteRequired"),
            None => None,
        };
        Self {
            status: "ready",
            protocol_version: ProtocolIdentity::pinned().private_protocol_version,
            account: DoctorAccount {
                authenticated: account.authenticated,
                access,
            },
        }
    }

    pub fn protocol_version(&self) -> u32 {
        self.protocol_version
    }
}

pub async fn run_doctor(executable: PathBuf) -> Result<DoctorReport, DoctorError> {
    let command = CodexRuntimeCommand::new(executable).map_err(map_client_error)?;
    run_doctor_command(command).await
}

pub async fn run_doctor_command(command: CodexRuntimeCommand) -> Result<DoctorReport, DoctorError> {
    let process = CodexRuntimeProcess::spawn(command).map_err(map_client_error)?;
    let (client, _events, guard) = process.connect().map_err(map_client_error)?;
    let result = async {
        let session = CodexRuntimeSession::initialize(
            client,
            SessionConfig::new(
                env!("CARGO_PKG_VERSION"),
                current_platform(),
                current_architecture(),
                vec!["nativeCodexThreads".to_string()],
            ),
        )
        .await
        .map_err(map_session_error)?;
        let account = session.account_status().await.map_err(map_session_error)?;
        Ok(DoctorReport::ready(account))
    }
    .await;
    let shutdown = guard.shutdown().await.map_err(map_client_error);
    match result {
        Ok(report) => {
            shutdown?;
            Ok(report)
        }
        Err(error) => {
            let _ = shutdown;
            Err(error)
        }
    }
}

fn current_platform() -> DesktopPlatform {
    #[cfg(target_os = "windows")]
    return DesktopPlatform::Windows;
    #[cfg(target_os = "macos")]
    return DesktopPlatform::Macos;
    #[cfg(target_os = "linux")]
    return DesktopPlatform::Linux;
}

fn current_architecture() -> DesktopArchitecture {
    #[cfg(target_arch = "x86_64")]
    return DesktopArchitecture::X64;
    #[cfg(target_arch = "aarch64")]
    return DesktopArchitecture::Arm64;
}

fn map_client_error(error: ClientError) -> DoctorError {
    match error {
        ClientError::InvalidExecutable | ClientError::InvalidPrivateSkillsRelease => {
            DoctorError::InvalidConfiguration
        }
        ClientError::Spawn | ClientError::Closed => DoctorError::RuntimeUnavailable,
        _ => DoctorError::Transport,
    }
}

fn map_session_error(error: SessionError) -> DoctorError {
    match error {
        SessionError::Incompatible(_) => DoctorError::Incompatible,
        SessionError::Transport(error) => map_client_error(error),
        SessionError::InvalidResponse
        | SessionError::PluginNotFound
        | SessionError::PluginSourceAmbiguous => DoctorError::Transport,
    }
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum DoctorError {
    #[error("invalid Agent Runtime configuration")]
    InvalidConfiguration,
    #[error("Agent Runtime runtime is incompatible")]
    Incompatible,
    #[error("Agent Runtime runtime is unavailable")]
    RuntimeUnavailable,
    #[error("Agent Runtime protocol failed")]
    Transport,
}

impl DoctorError {
    pub fn exit_code(self) -> i32 {
        match self {
            Self::InvalidConfiguration => 2,
            Self::Incompatible => 3,
            Self::RuntimeUnavailable => 4,
            Self::Transport => 5,
        }
    }
}

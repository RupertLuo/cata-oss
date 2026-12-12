use std::path::{Path, PathBuf};
use std::sync::Arc;

use catalyst_local_api::{ApiState, MeetingApi};
use thiserror::Error;
use tokio::sync::Mutex;

use crate::{ConversationWorkspaceStore, LocalBackendCommandPort};

mod command_gate;
mod command_policy;
mod conversation;
mod deletion;
mod generation;
mod job_execution;
mod jobs;
mod live_continuation;
mod live_publication;
mod live_recovery;
mod output;
mod port;
mod projection;
mod prompts;
mod startup_recovery;
mod transcript;
mod transcript_generation;
mod transcription_owner;
mod workflow;

pub use command_gate::*;
pub use command_policy::*;
pub use conversation::*;
pub use jobs::*;
pub use output::*;
pub use port::LocalBackendMeetingPort;
pub use transcript::*;
pub use transcription_owner::*;

pub fn meeting_root_from_selected_channel(selected_channel_dir: &Path) -> PathBuf {
    selected_channel_dir.with_file_name("meetings")
}

pub struct MeetingRuntime {
    port: Arc<LocalBackendMeetingPort>,
    jobs: MeetingJobSupervisor,
    startup_recovery: Option<startup_recovery::StartupRecovery>,
}

impl MeetingRuntime {
    pub fn initialize(
        root: impl AsRef<Path>,
        command_port: Arc<LocalBackendCommandPort>,
        workspace_store: ConversationWorkspaceStore,
        transcription: Option<Arc<MeetingTranscriptionCoordinator>>,
        telemetry: Option<Arc<dyn crate::TelemetryPort>>,
        api_state: ApiState,
    ) -> Result<Self, MeetingRuntimeError> {
        let service = Arc::new(Mutex::new(catalyst_meeting::MeetingService::open(root)?));
        let conversation = Arc::new(LocalBackendMeetingConversationPort::new(command_port));
        let jobs = MeetingJobSupervisor::new_with_coordinator(
            service.clone(),
            workspace_store,
            conversation,
            transcription.clone(),
            Some(api_state),
        );
        let mut meeting_port =
            LocalBackendMeetingPort::from_parts(service, transcription, Some(jobs.clone()));
        if let Some(telemetry) = telemetry {
            meeting_port = meeting_port.with_telemetry(telemetry);
        }
        let port = Arc::new(meeting_port);
        Ok(Self {
            port,
            jobs,
            startup_recovery: None,
        })
    }

    pub fn api(&self) -> MeetingApi {
        let port = match &self.startup_recovery {
            Some(recovery) => recovery.gate(self.port.clone()),
            None => self.port.clone() as Arc<dyn catalyst_local_api::MeetingPort>,
        };
        MeetingApi::new(Some(port))
    }

    /// Start once before publishing the API. Recovery never delays the Local Backend handshake.
    pub fn start_recovery(&mut self) {
        if self.startup_recovery.is_some() {
            return;
        }
        let runtime = Self {
            port: self.port.clone(),
            jobs: self.jobs.clone(),
            startup_recovery: None,
        };
        self.startup_recovery = Some(startup_recovery::StartupRecovery::start(async move {
            let _ = runtime.recover().await;
        }));
    }

    pub fn job_supervisor(&self) -> MeetingJobSupervisor {
        self.jobs.clone()
    }

    /// Recovers durable meeting state on startup.
    ///
    /// Every phase is isolated: an unavailable phase is reported and skipped so it can neither
    /// block Local Backend startup nor stop the remaining phases from recovering. Meeting data
    /// that cannot be recovered stays on disk and is retried on the next start.
    pub async fn recover(&self) -> Result<(), MeetingRuntimeError> {
        if let Err(error) = self.port.recover_publications().await {
            report_isolated_recovery("publications", &error);
        }
        if let Err(error) = self.port.recover_live_objects().await {
            report_isolated_recovery("liveObjects", &error);
        }
        if let Err(error) = self.jobs.recover().await {
            report_isolated_recovery("jobs", &error);
        }
        if let Err(error) = self.port.recover_sources().await {
            report_isolated_recovery("sources", &error);
        }
        if let Err(error) = self.jobs.recover_deletions().await {
            report_isolated_recovery("deletions", &error);
        }
        Ok(())
    }

    pub async fn shutdown(mut self) {
        if let Some(recovery) = self.startup_recovery.take() {
            recovery.shutdown().await;
        }
        self.jobs.shutdown().await;
        self.port.shutdown().await;
    }
}

/// Records a meeting recovery phase that stayed unrecovered without failing startup.
fn report_isolated_recovery(phase: &str, error: &dyn std::fmt::Debug) {
    tracing::warn!(
        code = "meeting_recovery_phase_isolated",
        phase,
        internal_error = ?error,
        "meeting recovery isolated an unavailable phase and left its data for the next start",
    );
}

#[derive(Debug, Error)]
pub enum MeetingRuntimeError {
    #[error("meeting domain failed")]
    Domain(#[from] catalyst_meeting::MeetingError),
    #[error("meeting transcription failed")]
    Transcription,
    #[error("meeting finalization timed out")]
    FinalizationTimeout,
    #[error("meeting job failed")]
    Job(#[from] MeetingJobError),
}

#[derive(Debug, Error)]
pub enum MeetingJobError {
    #[error("meeting domain failed")]
    Domain(#[from] catalyst_meeting::MeetingError),
    #[error("meeting conversation failed")]
    Conversation(#[from] MeetingConversationError),
    #[error("meeting workspace failed")]
    Workspace(#[from] crate::ConversationWorkspaceError),
    #[error("meeting sources are not confirmed")]
    SourcesUnconfirmed,
    #[error("meeting transcription is unavailable")]
    TranscriptionUnavailable,
    #[error("meeting transcription failed")]
    Transcription,
    #[error("meeting stop has not been confirmed")]
    StopUnconfirmed,
    #[error("meeting abandon has not been confirmed")]
    AbandonUnconfirmed,
    #[error("meeting filesystem failed")]
    Filesystem(#[from] std::io::Error),
}

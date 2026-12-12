use std::path::PathBuf;

use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MeetingTranscriptionSource {
    AudioUpload,
    OfflineLive,
    OnlineLive,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MeetingTranscriptionState {
    #[default]
    Idle,
    Starting,
    Recording,
    Paused,
    Stopping,
    Transcribing,
    Completed,
    Failed,
    Aborted,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct MeetingTranscriptionStartRequest {
    pub source: MeetingTranscriptionSource,
    #[serde(default)]
    pub input_path: Option<PathBuf>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct MeetingTranscriptionContinueRequest {
    pub session_id: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingTranscriptionInspectionResource {
    pub session_id: String,
    pub source: MeetingTranscriptionSource,
    pub state: String,
    pub captured_samples: u64,
    pub microphone_samples: Option<u64>,
    pub system_samples: Option<u64>,
    pub recoverable: bool,
    pub error_code: Option<String>,
    pub failure: Option<crate::FailureSnapshotResource>,
}

impl MeetingTranscriptionStartRequest {
    pub fn is_valid(&self) -> bool {
        match self.source {
            MeetingTranscriptionSource::AudioUpload => self
                .input_path
                .as_ref()
                .is_some_and(|path| path.is_absolute()),
            MeetingTranscriptionSource::OfflineLive | MeetingTranscriptionSource::OnlineLive => {
                self.input_path.is_none()
            }
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingTranscriptSegmentResource {
    pub start_ms: u64,
    pub end_ms: Option<u64>,
    pub speaker: Option<String>,
    pub text: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MeetingTranscriptionStage {
    Validating,
    Decoding,
    Segmenting,
    Transcribing,
    Diarizing,
    Merging,
    Writing,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingTranscriptionProgressResource {
    pub stage: MeetingTranscriptionStage,
    pub processed_ms: u64,
    pub total_ms: Option<u64>,
    pub completed_segments: u64,
    pub total_segments: Option<u64>,
    pub estimated_remaining_ms: Option<u64>,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingTranscriptionResource {
    pub session_id: Option<String>,
    pub source: Option<MeetingTranscriptionSource>,
    pub state: MeetingTranscriptionState,
    pub elapsed_ms: u64,
    pub input_name: Option<String>,
    pub progress: Option<MeetingTranscriptionProgressResource>,
    pub segments: Vec<MeetingTranscriptSegmentResource>,
    pub transcript_path: Option<PathBuf>,
    pub recording_paths: Vec<PathBuf>,
    pub recording_available: bool,
    pub error_code: Option<String>,
    pub failure: Option<crate::FailureSnapshotResource>,
}

impl MeetingTranscriptionResource {
    pub fn idle() -> Self {
        Self::default()
    }

    pub fn starting(session_id: impl Into<String>, source: MeetingTranscriptionSource) -> Self {
        Self {
            session_id: Some(session_id.into()),
            source: Some(source),
            state: MeetingTranscriptionState::Starting,
            ..Self::default()
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MeetingTranscriptionPortErrorKind {
    Active,
    InvalidRequest,
    Unavailable,
    Failed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct MeetingTranscriptionPortError {
    kind: MeetingTranscriptionPortErrorKind,
}

impl MeetingTranscriptionPortError {
    pub const fn active() -> Self {
        Self {
            kind: MeetingTranscriptionPortErrorKind::Active,
        }
    }

    pub const fn invalid_request() -> Self {
        Self {
            kind: MeetingTranscriptionPortErrorKind::InvalidRequest,
        }
    }

    pub const fn unavailable() -> Self {
        Self {
            kind: MeetingTranscriptionPortErrorKind::Unavailable,
        }
    }

    pub const fn failed() -> Self {
        Self {
            kind: MeetingTranscriptionPortErrorKind::Failed,
        }
    }

    pub const fn status(self) -> u16 {
        match self.kind {
            MeetingTranscriptionPortErrorKind::Active => 409,
            MeetingTranscriptionPortErrorKind::InvalidRequest => 422,
            MeetingTranscriptionPortErrorKind::Unavailable => 503,
            MeetingTranscriptionPortErrorKind::Failed => 500,
        }
    }

    pub const fn code(self) -> &'static str {
        match self.kind {
            MeetingTranscriptionPortErrorKind::Active => "meeting_transcription_active",
            MeetingTranscriptionPortErrorKind::InvalidRequest => {
                "meeting_transcription_request_invalid"
            }
            MeetingTranscriptionPortErrorKind::Unavailable => "meeting_transcription_unavailable",
            MeetingTranscriptionPortErrorKind::Failed => "meeting_transcription_failed",
        }
    }

    pub const fn message(self) -> &'static str {
        match self.kind {
            MeetingTranscriptionPortErrorKind::Active => {
                "A meeting transcription is already active."
            }
            MeetingTranscriptionPortErrorKind::InvalidRequest => {
                "The meeting transcription request is invalid."
            }
            MeetingTranscriptionPortErrorKind::Unavailable => {
                "Meeting transcription is unavailable."
            }
            MeetingTranscriptionPortErrorKind::Failed => "Meeting transcription failed.",
        }
    }

    pub const fn action(self) -> &'static str {
        match self.kind {
            MeetingTranscriptionPortErrorKind::Active => {
                "Stop the active meeting before starting another one."
            }
            MeetingTranscriptionPortErrorKind::InvalidRequest => {
                "Choose a supported meeting source and retry."
            }
            MeetingTranscriptionPortErrorKind::Unavailable => {
                "Configure the development FunASR binary and restart Workbench."
            }
            MeetingTranscriptionPortErrorKind::Failed => {
                "Review the meeting transcription status and retry the safe operation."
            }
        }
    }
}

pub type MeetingTranscriptionPortFuture<'a, T> =
    BoxFuture<'a, Result<T, MeetingTranscriptionPortError>>;

pub trait MeetingTranscriptionPort: Send + Sync {
    fn status(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource>;
    fn start(
        &self,
        request: MeetingTranscriptionStartRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource>;
    fn stop(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource>;
    fn seal_live(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Err(MeetingTranscriptionPortError::invalid_request()) })
    }
    fn inspect_live(
        &self,
        _session_id: &str,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionInspectionResource> {
        Box::pin(async { Err(MeetingTranscriptionPortError::invalid_request()) })
    }
    fn continue_live(
        &self,
        _request: MeetingTranscriptionContinueRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Err(MeetingTranscriptionPortError::invalid_request()) })
    }
    fn interrupt_live(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Err(MeetingTranscriptionPortError::invalid_request()) })
    }
    fn finalize_live(
        &self,
        _request: MeetingTranscriptionContinueRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Err(MeetingTranscriptionPortError::invalid_request()) })
    }
    fn cleanup_live(&self, session_id: &str) -> MeetingTranscriptionPortFuture<'_, ()>;
    fn pause(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Err(MeetingTranscriptionPortError::invalid_request()) })
    }
    fn resume(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Err(MeetingTranscriptionPortError::invalid_request()) })
    }
    fn abort(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Err(MeetingTranscriptionPortError::invalid_request()) })
    }
}

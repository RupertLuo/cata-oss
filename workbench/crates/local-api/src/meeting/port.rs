use futures_util::future::BoxFuture;

use super::{
    MeetingCommand, MeetingDetailResource, MeetingImportRequest, MeetingListQuery,
    MeetingListResource, MeetingLiveTranscriptPageResource, MeetingLiveTranscriptQuery,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct MeetingPortError {
    pub status: u16,
    pub code: &'static str,
    pub message: &'static str,
    pub action: Option<&'static str>,
}

impl MeetingPortError {
    pub const fn not_found() -> Self {
        Self {
            status: 404,
            code: "meeting_not_found",
            message: "The meeting was not found.",
            action: Some("Refresh the meeting list and retry."),
        }
    }

    pub const fn conflict() -> Self {
        Self {
            status: 409,
            code: "meeting_conflict",
            message: "The meeting changed or already has active work.",
            action: Some("Refresh the meeting before retrying."),
        }
    }

    pub const fn stop_unconfirmed() -> Self {
        Self {
            status: 409,
            code: "meeting_stop_unconfirmed",
            message: "Meeting stop has not been confirmed yet.",
            action: Some(
                "Wait for the meeting status to update, then retry if it is still running.",
            ),
        }
    }

    pub const fn abandon_unconfirmed() -> Self {
        Self {
            status: 409,
            code: "meeting_abandon_unconfirmed",
            message: "Meeting abandon has not been confirmed yet.",
            action: Some(
                "Wait for the meeting status to update, then retry if it is still active.",
            ),
        }
    }

    pub const fn invalid_request() -> Self {
        Self {
            status: 422,
            code: "meeting_request_invalid",
            message: "The meeting request is invalid.",
            action: Some("Review the meeting inputs and retry."),
        }
    }

    pub const fn unavailable() -> Self {
        Self {
            status: 503,
            code: "meeting_unavailable",
            message: "Meeting is unavailable.",
            action: Some("Restart Catalyst and retry."),
        }
    }

    pub const fn failed() -> Self {
        Self {
            status: 500,
            code: "meeting_failed",
            message: "The meeting operation failed.",
            action: Some("Refresh the meeting and retry the safe operation."),
        }
    }

    pub const fn screen_recording_permission_required() -> Self {
        Self {
            status: 403,
            code: "meeting_screen_recording_permission_required",
            message: "Screen Recording permission is required to capture system audio for online meetings.",
            action: Some("Allow Screen & System Audio Recording in macOS System Settings and restart Cata, or switch to offline meeting mode."),
        }
    }

    pub const fn funasr_start_failed() -> Self {
        Self {
            status: 500,
            code: "meeting_funasr_start_failed",
            message: "The meeting transcription process could not start.",
            action: Some("Check the transcription runtime and audio permissions, then retry."),
        }
    }

    pub const fn funasr_start_timeout() -> Self {
        Self {
            status: 504,
            code: "meeting_funasr_start_timeout",
            message: "The meeting transcription process timed out while starting.",
            action: Some("Retry after the local speech model finishes loading."),
        }
    }
}

pub type MeetingPortFuture<T> = BoxFuture<'static, Result<T, MeetingPortError>>;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MeetingAccountScope {
    service_instance_id: String,
    account_id: String,
    account_epoch: u64,
}

impl MeetingAccountScope {
    pub fn new(
        service_instance_id: impl Into<String>,
        account_id: impl Into<String>,
        account_epoch: u64,
    ) -> Option<Self> {
        let service_instance_id = service_instance_id.into();
        let account_id = account_id.into();
        (!service_instance_id.is_empty()
            && service_instance_id.len() <= 1_024
            && !service_instance_id.contains('\0')
            && !account_id.is_empty()
            && account_id.len() <= 512
            && !account_id.contains('\0'))
        .then_some(Self {
            service_instance_id,
            account_id,
            account_epoch,
        })
    }

    pub fn service_instance_id(&self) -> &str {
        &self.service_instance_id
    }

    pub fn account_id(&self) -> &str {
        &self.account_id
    }

    pub fn account_epoch(&self) -> u64 {
        self.account_epoch
    }
}

pub trait MeetingPort: Send + Sync {
    fn list(
        &self,
        account_id: String,
        query: MeetingListQuery,
    ) -> MeetingPortFuture<MeetingListResource>;

    fn detail(
        &self,
        account_id: String,
        meeting_id: String,
    ) -> MeetingPortFuture<MeetingDetailResource>;

    fn live_transcript(
        &self,
        _scope: MeetingAccountScope,
        _meeting_id: String,
        _query: MeetingLiveTranscriptQuery,
    ) -> MeetingPortFuture<MeetingLiveTranscriptPageResource> {
        Box::pin(async { Err(MeetingPortError::unavailable()) })
    }

    fn import(
        &self,
        account_id: String,
        request: MeetingImportRequest,
    ) -> MeetingPortFuture<MeetingDetailResource>;

    fn command(
        &self,
        account_id: String,
        command: MeetingCommand,
    ) -> MeetingPortFuture<MeetingDetailResource>;
}

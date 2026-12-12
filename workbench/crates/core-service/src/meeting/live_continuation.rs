use std::time::Duration;

use catalyst_local_api::{MeetingTranscriptionResource, MeetingTranscriptionState};
use catalyst_meeting::MeetingId;

use super::{MeetingTranscriptionCoordinator, TranscriptionOwner};

const FINALIZATION_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const FINALIZATION_POLL: Duration = Duration::from_millis(100);
use super::port::{LiveFinalizeFailure, LocalBackendMeetingPort};

pub(super) async fn continue_interrupted(
    port: &LocalBackendMeetingPort,
    owner: TranscriptionOwner,
) -> Result<MeetingTranscriptionResource, super::MeetingTranscriptionOwnerError> {
    let transcription = port
        .inner
        .transcription
        .as_ref()
        .ok_or(super::MeetingTranscriptionOwnerError::Transcription)?;
    transcription.continue_recovered_live(owner).await
}

pub(super) async fn finalize_interrupted(
    port: &LocalBackendMeetingPort,
    owner: TranscriptionOwner,
) -> Result<MeetingTranscriptionResource, super::MeetingTranscriptionOwnerError> {
    let transcription = port
        .inner
        .transcription
        .as_ref()
        .ok_or(super::MeetingTranscriptionOwnerError::Transcription)?;
    transcription.finalize_recovered_live(owner).await
}

pub(super) async fn completed_live_resource(
    port: &LocalBackendMeetingPort,
    meeting_id: &MeetingId,
    session_id: &str,
) -> Result<MeetingTranscriptionResource, LiveFinalizeFailure> {
    let transcription = port
        .inner
        .transcription
        .as_ref()
        .ok_or(LiveFinalizeFailure::RecordingUnavailable)?;
    let owner = TranscriptionOwner::Live {
        meeting_id: meeting_id.clone(),
        session_id: session_id.to_owned(),
    };
    if transcription.status_owned(&owner).await.is_err() {
        let _ = transcription.restore_live(owner.clone()).await;
    }
    if let Ok(current) = transcription.status_owned(&owner).await
        && current.state == MeetingTranscriptionState::Completed
    {
        return Ok(current);
    }
    let completed = match transcription.finalize_recovered_live(owner.clone()).await {
        Ok(completed) => completed,
        Err(_) => {
            return Err(finalization_failure(
                port,
                meeting_id,
                session_id,
                LiveFinalizeFailure::RecordingUnavailable,
            )
            .await);
        }
    };
    if completed.state != MeetingTranscriptionState::Completed
        || completed.session_id.as_deref() != Some(session_id)
    {
        return Err(LiveFinalizeFailure::RecordingUnavailable);
    }
    Ok(completed)
}

pub(super) async fn finalization_failure(
    port: &LocalBackendMeetingPort,
    meeting_id: &MeetingId,
    session_id: &str,
    fallback: LiveFinalizeFailure,
) -> LiveFinalizeFailure {
    let Some(transcription) = &port.inner.transcription else {
        return fallback;
    };
    let owner = TranscriptionOwner::Live {
        meeting_id: meeting_id.clone(),
        session_id: session_id.to_owned(),
    };
    match transcription.status_owned(&owner).await {
        Ok(resource) if resource.session_id.as_deref() == Some(session_id) => resource
            .error_code
            .filter(|code| !code.trim().is_empty())
            .map(|code| LiveFinalizeFailure::Transcription {
                occurred_at_ms: resource
                    .failure
                    .as_ref()
                    .filter(|failure| failure.code == code)
                    .map(|failure| failure.occurred_at_ms),
                code,
            })
            .unwrap_or(fallback),
        _ => fallback,
    }
}

pub(super) async fn await_live_recording(
    transcription: &MeetingTranscriptionCoordinator,
    owner: &TranscriptionOwner,
    initial: MeetingTranscriptionResource,
) -> Result<MeetingTranscriptionResource, LiveFinalizeFailure> {
    if initial.state == MeetingTranscriptionState::Completed {
        return Ok(initial);
    }
    tokio::time::timeout(FINALIZATION_TIMEOUT, async {
        loop {
            let resource = transcription
                .status_owned(owner)
                .await
                .map_err(|_| LiveFinalizeFailure::RecordingUnavailable)?;
            match resource.state {
                MeetingTranscriptionState::Completed => {
                    return Ok(resource);
                }
                MeetingTranscriptionState::Failed
                | MeetingTranscriptionState::Aborted
                | MeetingTranscriptionState::Idle => {
                    let failure = resource
                        .error_code
                        .filter(|code| !code.trim().is_empty())
                        .map(|code| LiveFinalizeFailure::Transcription {
                            occurred_at_ms: resource
                                .failure
                                .as_ref()
                                .filter(|failure| failure.code == code)
                                .map(|failure| failure.occurred_at_ms),
                            code,
                        })
                        .unwrap_or(LiveFinalizeFailure::RecordingUnavailable);
                    return match transcription.finalize_recovered_live(owner.clone()).await {
                        Ok(completed)
                            if completed.state == MeetingTranscriptionState::Completed
                                && completed.session_id == resource.session_id =>
                        {
                            Ok(completed)
                        }
                        _ => Err(failure),
                    };
                }
                _ => tokio::time::sleep(FINALIZATION_POLL).await,
            }
        }
    })
    .await
    .map_err(|_| LiveFinalizeFailure::SealTimeout)?
}

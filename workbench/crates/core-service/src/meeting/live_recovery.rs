use catalyst_local_api::{
    MeetingTranscriptionPort, MeetingTranscriptionResource, MeetingTranscriptionSource,
    MeetingTranscriptionState,
};
use catalyst_meeting::{
    DraftTranscriptState, LiveSessionRecord, LiveState, MeetingKind, MeetingRecord,
};

use super::MeetingRuntimeError;
use super::TranscriptionOwner;
use super::port::{LiveFinalizeFailure, LocalBackendMeetingPort, now_ms};

pub(super) async fn recover(port: &LocalBackendMeetingPort) -> Result<(), MeetingRuntimeError> {
    let completed_cleanup = if port.inner.transcription.is_some() {
        port.inner.service.lock().await.completed_live_meetings()?
    } else {
        Vec::new()
    };
    let meetings = port.inner.service.lock().await.live_meetings()?;
    let low = match &port.inner.transcription {
        Some(transcription) => transcription
            .status()
            .await
            .unwrap_or_else(|_| MeetingTranscriptionResource::idle()),
        None => MeetingTranscriptionResource::idle(),
    };
    for (meeting, live) in meetings {
        let meeting_id = meeting.meeting_id.clone();
        let account_id = meeting.account_id.clone();
        if let Err(error) = recover_meeting(port, &low, meeting, live).await {
            tracing::warn!(
                account_id,
                meeting_id = meeting_id.as_str(),
                internal_error = ?error,
                "meeting live recovery isolated an invalid meeting",
            );
        }
    }
    if let Some(transcription) = &port.inner.transcription {
        for (meeting, session) in completed_cleanup {
            if session.draft_transcript_state != DraftTranscriptState::Completed {
                continue;
            }
            let verified = {
                let service = port.inner.service.lock().await;
                super::live_publication::verify_formal_live_recording_layout(
                    &service,
                    &meeting.account_id,
                    &meeting.meeting_id,
                    &session.session_id,
                )
                .is_ok()
            };
            if verified {
                let _ = transcription
                    .cleanup_live_session(TranscriptionOwner::Live {
                        meeting_id: session.meeting_id,
                        session_id: session.session_id,
                    })
                    .await;
            }
        }
    }
    Ok(())
}

async fn recover_meeting(
    port: &LocalBackendMeetingPort,
    low: &MeetingTranscriptionResource,
    meeting: MeetingRecord,
    live: LiveSessionRecord,
) -> Result<(), MeetingRuntimeError> {
    let same_session = low.session_id.as_deref() == Some(live.session_id.as_str());
    let owner = TranscriptionOwner::Live {
        meeting_id: meeting.meeting_id.clone(),
        session_id: live.session_id.clone(),
    };
    if same_session
        && !matches!(
            low.state,
            MeetingTranscriptionState::Idle
                | MeetingTranscriptionState::Failed
                | MeetingTranscriptionState::Aborted
        )
        && let Some(transcription) = &port.inner.transcription
        && transcription.owner().await.is_none()
    {
        transcription
            .restore_live(owner)
            .await
            .map_err(|_| MeetingRuntimeError::Transcription)?;
    }
    let has_recordings = has_verified_formal_recordings(
        port,
        &meeting.account_id,
        &meeting.meeting_id,
        &live.session_id,
    )
    .await?;
    if live.state == LiveState::Finalizing && has_recordings {
        if live.draft_transcript_state != DraftTranscriptState::Completed {
            match super::live_continuation::completed_live_resource(
                port,
                &meeting.meeting_id,
                &live.session_id,
            )
            .await
            {
                Ok(completed) => {
                    super::live_publication::persist_live_transcript(
                        port,
                        &meeting.account_id,
                        &meeting.meeting_id,
                        &completed,
                    )
                    .await;
                }
                Err(_) => {
                    super::live_publication::mark_live_transcript_failed(
                        port,
                        &meeting.account_id,
                        &meeting.meeting_id,
                    )
                    .await;
                }
            }
        }
        if let Err(failure) = super::live_publication::complete_landed_live(
            port,
            &meeting.account_id,
            &meeting.meeting_id,
            &live.session_id,
        )
        .await
        {
            port.mark_live_finalization_failure(&meeting.account_id, &meeting.meeting_id, failure)
                .await;
        }
        return Ok(());
    }
    if live.state == LiveState::Finalizing {
        match super::live_continuation::completed_live_resource(
            port,
            &meeting.meeting_id,
            &live.session_id,
        )
        .await
        {
            Ok(completed) => {
                if let Err(failure) = port
                    .land_live_recordings(&meeting.account_id, &meeting.meeting_id, &completed)
                    .await
                {
                    port.mark_live_finalization_failure(
                        &meeting.account_id,
                        &meeting.meeting_id,
                        failure,
                    )
                    .await;
                }
            }
            Err(failure) => {
                port.mark_live_finalization_failure(
                    &meeting.account_id,
                    &meeting.meeting_id,
                    failure,
                )
                .await;
            }
        }
        return Ok(());
    }
    match low.state {
        MeetingTranscriptionState::Completed if same_session => {
            port.inner.service.lock().await.begin_live_finalization(
                &meeting.account_id,
                &meeting.meeting_id,
                now_ms(),
            )?;
            if let Err(failure) = port
                .land_live_recordings(&meeting.account_id, &meeting.meeting_id, low)
                .await
            {
                port.mark_live_finalization_failure(
                    &meeting.account_id,
                    &meeting.meeting_id,
                    failure,
                )
                .await;
            }
        }
        MeetingTranscriptionState::Starting
        | MeetingTranscriptionState::Recording
        | MeetingTranscriptionState::Paused
        | MeetingTranscriptionState::Stopping
        | MeetingTranscriptionState::Transcribing
            if same_session =>
        {
            let state = map_live_state(low.state).ok_or(MeetingRuntimeError::Transcription)?;
            port.inner.service.lock().await.update_live_state(
                &meeting.account_id,
                &meeting.meeting_id,
                state,
                None,
                now_ms(),
            )?;
        }
        _ => {
            if live.state == LiveState::Interrupted
                && live.interruption_reason.as_deref() == Some("live_recording_unavailable")
            {
                return Ok(());
            }
            let inspection = match &port.inner.transcription {
                Some(transcription) => transcription.inspect_live(&live.session_id).await.ok(),
                None => None,
            };
            let recoverable = inspection.as_ref().is_some_and(|inspection| {
                inspection.recoverable
                    && inspection.session_id == live.session_id
                    && matches!(
                        (live.mode, inspection.source),
                        (
                            MeetingKind::OfflineLive,
                            MeetingTranscriptionSource::OfflineLive
                        ) | (
                            MeetingKind::OnlineLive,
                            MeetingTranscriptionSource::OnlineLive
                        )
                    )
            });
            if recoverable {
                let mut service = port.inner.service.lock().await;
                if live.state == LiveState::Interrupted {
                    let _ = service.update_live_state(
                        &meeting.account_id,
                        &meeting.meeting_id,
                        LiveState::Interrupted,
                        Some("live_recording_interrupted"),
                        now_ms(),
                    );
                } else {
                    let _ = service.interrupt_live_capture(
                        &meeting.account_id,
                        &meeting.meeting_id,
                        "live_recording_interrupted",
                        now_ms(),
                    );
                }
            } else if inspection.as_ref().is_some_and(|inspection| {
                live.state == LiveState::Starting
                    && inspection.session_id == live.session_id
                    && inspection.captured_samples == 0
            }) {
                let _ = port
                    .inner
                    .service
                    .lock()
                    .await
                    .rollback_empty_live_start(&meeting.account_id, &meeting.meeting_id);
            } else {
                let failure = inspection
                    .and_then(|inspection| {
                        let snapshot = inspection.failure;
                        let code = snapshot
                            .as_ref()
                            .map(|failure| failure.code.clone())
                            .or(inspection.error_code)
                            .filter(|code| !code.trim().is_empty())?;
                        let occurred_at_ms = snapshot
                            .filter(|failure| failure.code == code)
                            .map(|failure| failure.occurred_at_ms);
                        Some(LiveFinalizeFailure::Transcription {
                            code,
                            occurred_at_ms,
                        })
                    })
                    .unwrap_or(LiveFinalizeFailure::RecordingUnavailable);
                port.mark_live_failure(&meeting.account_id, &meeting.meeting_id, failure)
                    .await;
            }
        }
    }
    Ok(())
}

async fn has_verified_formal_recordings(
    port: &LocalBackendMeetingPort,
    account_id: &str,
    meeting_id: &catalyst_meeting::MeetingId,
    session_id: &str,
) -> Result<bool, MeetingRuntimeError> {
    let service = port.inner.service.lock().await;
    Ok(
        super::live_publication::verify_formal_live_recording_layout(
            &service, account_id, meeting_id, session_id,
        )
        .is_ok(),
    )
}

pub(super) async fn shutdown(port: &LocalBackendMeetingPort) {
    let meetings = match port.inner.service.lock().await.live_meetings() {
        Ok(meetings) => meetings,
        Err(_) => return,
    };
    for (meeting, live) in meetings {
        if live.state == LiveState::Finalizing {
            continue;
        }
        let matching_active = match &port.inner.transcription {
            Some(transcription) => {
                let owner = TranscriptionOwner::Live {
                    meeting_id: meeting.meeting_id.clone(),
                    session_id: live.session_id.clone(),
                };
                let status = transcription
                    .status_owned(&owner)
                    .await
                    .unwrap_or_else(|_| MeetingTranscriptionResource::idle());
                status.session_id.as_deref() == Some(live.session_id.as_str())
                    && matches!(
                        status.state,
                        MeetingTranscriptionState::Starting
                            | MeetingTranscriptionState::Recording
                            | MeetingTranscriptionState::Paused
                    )
            }
            None => false,
        };
        if matching_active && let Some(transcription) = &port.inner.transcription {
            let _ = transcription
                .interrupt_live_owned(&TranscriptionOwner::Live {
                    meeting_id: meeting.meeting_id.clone(),
                    session_id: live.session_id.clone(),
                })
                .await;
        }
        let _ = port.inner.service.lock().await.interrupt_live_capture(
            &meeting.account_id,
            &meeting.meeting_id,
            "app_exit",
            now_ms(),
        );
    }
}

fn map_live_state(state: MeetingTranscriptionState) -> Option<LiveState> {
    match state {
        MeetingTranscriptionState::Starting => Some(LiveState::Starting),
        MeetingTranscriptionState::Recording => Some(LiveState::Recording),
        MeetingTranscriptionState::Paused => Some(LiveState::Paused),
        MeetingTranscriptionState::Stopping | MeetingTranscriptionState::Transcribing => {
            Some(LiveState::Finalizing)
        }
        MeetingTranscriptionState::Completed => Some(LiveState::Completed),
        MeetingTranscriptionState::Failed | MeetingTranscriptionState::Aborted => {
            Some(LiveState::Interrupted)
        }
        MeetingTranscriptionState::Idle => None,
    }
}

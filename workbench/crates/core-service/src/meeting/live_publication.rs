use crate::telemetry::ProductTelemetryEvent;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use catalyst_local_api::{
    MeetingTranscriptionResource, MeetingTranscriptionSource, MeetingTranscriptionState,
};
use catalyst_meeting::{
    DraftTranscriptState, LiveSourceProvenance, LiveTranscriptSegment, MeetingId, MeetingKind,
    MeetingService, SegmentId, SourceMediaType, SourceRole,
};

use super::TranscriptionOwner;
use super::port::{LiveFinalizeFailure, LiveLanding, LocalBackendMeetingPort, now_ms};
use super::projection::map_detail;

const TRANSCRIPT_COMMIT_BATCH_SIZE: usize = 256;

pub(super) async fn land_live_recordings(
    port: &LocalBackendMeetingPort,
    account_id: &str,
    meeting_id: &MeetingId,
    resource: &MeetingTranscriptionResource,
) -> Result<LiveLanding, LiveFinalizeFailure> {
    if resource.state != MeetingTranscriptionState::Completed || !resource.recording_available {
        return Err(LiveFinalizeFailure::RecordingUnavailable);
    }
    let recordings = required_new_live_recording(&resource.recording_paths)?;
    for path in &recordings {
        let metadata =
            fs::symlink_metadata(path).map_err(|_| LiveFinalizeFailure::RecordingArchive)?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err(LiveFinalizeFailure::RecordingArchive);
        }
    }
    let (session_id, has_formal_materials) = {
        let service = port.inner.service.lock().await;
        let detail = service
            .detail(account_id, meeting_id)
            .map_err(|_| LiveFinalizeFailure::RecordingArchive)?;
        let live = detail
            .live_session
            .as_ref()
            .ok_or(LiveFinalizeFailure::RecordingUnavailable)?;
        if resource.session_id.as_deref() != Some(live.session_id.as_str())
            || !resource_source_matches_kind(resource.source, detail.meeting.kind)
        {
            return Err(LiveFinalizeFailure::RecordingUnavailable);
        }
        let has_formal_materials = detail
            .sources
            .iter()
            .any(|source| source.role != SourceRole::LiveDraftTranscript);
        if has_formal_materials
            && verify_formal_live_recording_layout(
                &service,
                account_id,
                meeting_id,
                &live.session_id,
            )? != FormalLiveRecordingLayout::CurrentM4a
        {
            return Err(LiveFinalizeFailure::RecordingArchive);
        }
        (live.session_id.clone(), has_formal_materials)
    };
    if !has_formal_materials {
        let segment_id =
            SegmentId::generate().map_err(|_| LiveFinalizeFailure::RecordingArchive)?;
        port.inner
            .service
            .lock()
            .await
            .attach_live_recordings(account_id, meeting_id, recordings, segment_id, now_ms())
            .map_err(|_| LiveFinalizeFailure::RecordingArchive)?;
    }
    persist_live_transcript(port, account_id, meeting_id, resource).await;
    complete_landed_live(port, account_id, meeting_id, &session_id).await
}

pub(super) async fn persist_live_transcript(
    port: &LocalBackendMeetingPort,
    account_id: &str,
    meeting_id: &MeetingId,
    resource: &MeetingTranscriptionResource,
) {
    let Some(session_id) = resource.session_id.as_deref() else {
        mark_live_transcript_failed(port, account_id, meeting_id).await;
        return;
    };
    let output = resource
        .recording_paths
        .first()
        .and_then(|recording| recording.parent());
    let segments = output.and_then(|output| {
        (output.join("session.json").is_file() && output.join("segments.jsonl").is_file()).then(
            || {
                resource
                    .source
                    .ok_or(
                        crate::meeting_transcription::MeetingTranscriptionError::InvalidTranscript,
                    )
                    .and_then(|source| {
                        crate::meeting_transcription::indexed_recovered_live_segments(
                            output, session_id, source,
                        )
                    })
            },
        )
    });
    let persist_result = match segments {
        Some(Ok(segments)) => {
            persist_indexed_segments(port, account_id, meeting_id, session_id, segments).await
        }
        _ => Err(catalyst_meeting::MeetingError::InvalidRecord),
    };
    if persist_result.is_err() {
        mark_live_transcript_failed(port, account_id, meeting_id).await;
    }
}

pub(super) async fn mark_live_transcript_failed(
    port: &LocalBackendMeetingPort,
    account_id: &str,
    meeting_id: &MeetingId,
) {
    let _ = port.inner.service.lock().await.update_live_draft_state(
        account_id,
        meeting_id,
        DraftTranscriptState::Failed,
        Some("meeting_live_draft_transcript_persist_failed"),
        now_ms(),
    );
}

async fn persist_indexed_segments(
    port: &LocalBackendMeetingPort,
    account_id: &str,
    meeting_id: &MeetingId,
    session_id: &str,
    mut segments: impl Iterator<Item = Result<LiveTranscriptSegment, catalyst_meeting::MeetingError>>,
) -> Result<(), catalyst_meeting::MeetingError> {
    if !port
        .inner
        .service
        .lock()
        .await
        .begin_live_transcript_replace(account_id, meeting_id, session_id)?
    {
        return Ok(());
    }
    loop {
        let batch = segments
            .by_ref()
            .take(TRANSCRIPT_COMMIT_BATCH_SIZE)
            .collect::<Result<Vec<_>, _>>()?;
        if batch.is_empty() {
            break;
        }
        port.inner
            .service
            .lock()
            .await
            .append_live_transcript_batch(meeting_id, session_id, batch)?;
    }
    port.inner
        .service
        .lock()
        .await
        .complete_live_transcript_replace(meeting_id, session_id, now_ms())
}

pub(super) async fn complete_landed_live(
    port: &LocalBackendMeetingPort,
    account_id: &str,
    meeting_id: &MeetingId,
    session_id: &str,
) -> Result<LiveLanding, LiveFinalizeFailure> {
    let mut service = port.inner.service.lock().await;
    verify_formal_live_recording_layout(&service, account_id, meeting_id, session_id)?;
    let detail = service
        .complete_live_recording(account_id, meeting_id, now_ms())
        .map_err(|_| LiveFinalizeFailure::RecordingArchive)?;
    let detail = map_detail(&service, detail).map_err(|_| LiveFinalizeFailure::RecordingArchive)?;
    drop(service);

    let cleanup_transcription = detail.live.as_ref().is_some_and(|live| {
        live.draft_transcript_state
            == catalyst_local_api::MeetingDraftTranscriptStateResource::Completed
    });
    if cleanup_transcription && let Some(transcription) = &port.inner.transcription {
        let _ = transcription
            .cleanup_live_session(TranscriptionOwner::Live {
                meeting_id: meeting_id.clone(),
                session_id: session_id.to_owned(),
            })
            .await;
    }
    if let Some(jobs) = &port.inner.jobs {
        jobs.publish(meeting_id);
    }
    if let Some(telemetry) = &port.inner.telemetry {
        let telemetry = Arc::clone(telemetry);
        let event = ProductTelemetryEvent::typed(
            crate::telemetry::TelemetryModule::Meeting,
            crate::telemetry::TelemetryAction::TranscriptCompleted,
            format!("meeting-transcript-completed:{}", meeting_id.as_str()),
            true,
            None,
            None,
        );
        tokio::spawn(async move {
            telemetry.record(event).await;
        });
    }
    Ok(LiveLanding { detail })
}

fn required_new_live_recording(paths: &[PathBuf]) -> Result<Vec<PathBuf>, LiveFinalizeFailure> {
    if paths.len() != 1
        || paths[0].file_name().and_then(|value| value.to_str()) != Some("recording.m4a")
    {
        return Err(LiveFinalizeFailure::RecordingUnavailable);
    }
    Ok(paths.to_vec())
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum FormalLiveRecordingLayout {
    CurrentM4a,
    LegacyWav,
}

impl FormalLiveRecordingLayout {
    fn required_names(self, kind: MeetingKind) -> &'static [&'static str] {
        match (self, kind) {
            (Self::CurrentM4a, MeetingKind::OfflineLive | MeetingKind::OnlineLive) => {
                &["recording.m4a"]
            }
            (Self::LegacyWav, MeetingKind::OfflineLive) => &["recording-microphone.wav"],
            (Self::LegacyWav, MeetingKind::OnlineLive) => {
                &["recording-microphone.wav", "recording-system.wav"]
            }
            (_, MeetingKind::Imported) => &[],
        }
    }

    fn expected_sort_order(self, kind: MeetingKind, original_name: &str) -> Option<u32> {
        match (self, kind, original_name) {
            (
                Self::CurrentM4a,
                MeetingKind::OfflineLive | MeetingKind::OnlineLive,
                "recording.m4a",
            )
            | (Self::LegacyWav, MeetingKind::OfflineLive, "recording-microphone.wav")
            | (Self::LegacyWav, MeetingKind::OnlineLive, "recording-microphone.wav") => Some(0),
            (Self::LegacyWav, MeetingKind::OnlineLive, "recording-system.wav") => Some(1),
            _ => None,
        }
    }
}

pub(super) fn classify_formal_live_recording_layout(
    kind: MeetingKind,
    names: &[&str],
) -> Option<FormalLiveRecordingLayout> {
    if matches!(kind, MeetingKind::Imported) {
        return None;
    }
    for layout in [
        FormalLiveRecordingLayout::CurrentM4a,
        FormalLiveRecordingLayout::LegacyWav,
    ] {
        let required = layout.required_names(kind);
        if names.len() == required.len()
            && required
                .iter()
                .all(|required_name| names.contains(required_name))
        {
            return Some(layout);
        }
    }
    None
}

pub(super) fn verify_formal_live_recording_layout(
    service: &MeetingService,
    account_id: &str,
    meeting_id: &MeetingId,
    session_id: &str,
) -> Result<FormalLiveRecordingLayout, LiveFinalizeFailure> {
    let detail = service
        .detail(account_id, meeting_id)
        .map_err(|_| LiveFinalizeFailure::RecordingArchive)?;
    if !detail.meeting.sources_confirmed {
        return Err(LiveFinalizeFailure::RecordingArchive);
    }
    let recordings = detail
        .sources
        .iter()
        .filter(|source| source.media_type == SourceMediaType::Audio)
        .collect::<Vec<_>>();
    if detail.sources.iter().any(|source| {
        source.role != SourceRole::LiveDraftTranscript
            && source.media_type != SourceMediaType::Audio
    }) {
        return Err(LiveFinalizeFailure::RecordingArchive);
    }
    let names = recordings
        .iter()
        .map(|source| source.original_name.as_str())
        .collect::<Vec<_>>();
    let layout = classify_formal_live_recording_layout(detail.meeting.kind, &names)
        .ok_or(LiveFinalizeFailure::RecordingArchive)?;
    let segment_id = recordings
        .first()
        .and_then(|source| source.segment_id.as_ref())
        .ok_or(LiveFinalizeFailure::RecordingArchive)?;
    if recordings.iter().any(|source| {
        source.role != SourceRole::SegmentMaterial
            || source.segment_id.as_ref() != Some(segment_id)
            || layout.expected_sort_order(detail.meeting.kind, &source.original_name)
                != Some(source.sort_order)
    }) {
        return Err(LiveFinalizeFailure::RecordingArchive);
    }
    for source in recordings {
        let provenance = service
            .verify_live_recording_source(account_id, meeting_id, &source.source_id, session_id)
            .map_err(|_| LiveFinalizeFailure::RecordingArchive)?;
        let valid = matches!(
            (layout, provenance),
            (
                FormalLiveRecordingLayout::CurrentM4a,
                LiveSourceProvenance::CurrentSession
            ) | (
                FormalLiveRecordingLayout::LegacyWav,
                LiveSourceProvenance::LegacyLiveCapture
            )
        );
        if !valid {
            return Err(LiveFinalizeFailure::RecordingArchive);
        }
    }
    Ok(layout)
}

fn resource_source_matches_kind(
    source: Option<MeetingTranscriptionSource>,
    kind: MeetingKind,
) -> bool {
    matches!(
        (source, kind),
        (
            Some(MeetingTranscriptionSource::OfflineLive),
            MeetingKind::OfflineLive
        ) | (
            Some(MeetingTranscriptionSource::OnlineLive),
            MeetingKind::OnlineLive
        )
    )
}

use std::collections::BTreeMap;
use std::path::Path;

use catalyst_local_api::{
    FailureSnapshotResource, MeetingDetailResource, MeetingDraftTranscriptStateResource,
    MeetingFileKindResource, MeetingFileResource, MeetingJobKindResource,
    MeetingJobProjectionResource, MeetingJobResource, MeetingJobStageResource,
    MeetingJobStateResource, MeetingKindResource, MeetingLifecycleResource,
    MeetingLiveStateResource, MeetingLiveStatusResource, MeetingSegmentResource,
    MeetingSourceMediaTypeResource, MeetingSourceResource, MeetingSourceRoleResource,
    MeetingSummaryResource, MinuteKindResource, MinuteVersionResource, ReasoningEffortResource,
};
use catalyst_meeting::{
    DraftTranscriptState, JobKind, JobRecord, JobStage, JobState, LiveSessionRecord, LiveState,
    MeetingDetail, MeetingError, MeetingFileId, MeetingKind, MeetingLifecycle, MeetingRecord,
    MeetingService, MinuteKind, SourceMediaType, SourceRole, is_live_finalization_failure,
};

use super::workflow::project_workflow;

pub(super) fn map_detail(
    service: &MeetingService,
    detail: MeetingDetail,
) -> Result<MeetingDetailResource, MeetingError> {
    let latest_job = service.latest_job(&detail.meeting.meeting_id)?;
    let mut workflow = project_workflow(&detail, latest_job.as_ref());
    workflow.failure = workflow.error_code.as_deref().map(|code| {
        meeting_failure(
            code,
            workflow_failure_time(&detail, latest_job.as_ref(), code),
        )
    });
    let mut segments = BTreeMap::<String, (u32, Vec<String>)>::new();
    let sources = detail
        .sources
        .iter()
        .map(|source| {
            if let Some(segment_id) = &source.segment_id {
                let entry = segments
                    .entry(segment_id.as_str().to_owned())
                    .or_insert_with(|| (source.sort_order, Vec::new()));
                entry.1.push(source.source_id.as_str().to_owned());
            }
            MeetingSourceResource {
                source_id: source.source_id.as_str().to_owned(),
                segment_id: source
                    .segment_id
                    .as_ref()
                    .map(|value| value.as_str().to_owned()),
                role: map_source_role(source.role),
                media_type: map_source_media(source.media_type),
                original_name: source.original_name.clone(),
                byte_size: source.byte_size,
                sort_order: source.sort_order,
            }
        })
        .collect::<Vec<_>>();
    let recordings = detail
        .sources
        .iter()
        .filter(|source| source.media_type == SourceMediaType::Audio)
        .map(|source| {
            let trusted = service
                .export_target(
                    &detail.meeting.account_id,
                    &detail.meeting.meeting_id,
                    MeetingFileId::Recording(source.source_id.clone()),
                )
                .ok();
            MeetingFileResource {
                file_id: source.source_id.as_str().to_owned(),
                kind: MeetingFileKindResource::Recording,
                name: source.original_name.clone(),
                mime_type: trusted
                    .as_ref()
                    .map_or_else(
                        || mime_for_name(&source.original_name),
                        |file| file.mime_type,
                    )
                    .to_owned(),
                byte_size: source.byte_size,
                created_at_ms: detail.meeting.created_at_ms,
                preview_path: None,
                export_path: trusted
                    .as_ref()
                    .map(|file| file.path.to_string_lossy().into_owned()),
            }
        })
        .collect();
    let transcript = detail.transcript.as_ref().map(|transcript| {
        let trusted = service
            .export_target(
                &detail.meeting.account_id,
                &detail.meeting.meeting_id,
                MeetingFileId::Transcript,
            )
            .ok();
        MeetingFileResource {
            file_id: "transcript".to_owned(),
            kind: MeetingFileKindResource::Transcript,
            name: "transcript.md".to_owned(),
            mime_type: "text/markdown".to_owned(),
            byte_size: transcript.markdown_byte_size,
            created_at_ms: transcript.created_at_ms,
            preview_path: trusted
                .as_ref()
                .map(|file| file.path.to_string_lossy().into_owned()),
            export_path: trusted.map(|file| file.path.to_string_lossy().into_owned()),
        }
    });
    let minute_versions = detail
        .minute_versions
        .iter()
        .map(|version| {
            let trusted = service
                .export_target(
                    &detail.meeting.account_id,
                    &detail.meeting.meeting_id,
                    MeetingFileId::Minute(version.version_id.clone()),
                )
                .ok();
            MinuteVersionResource {
                file_id: version.version_id.as_str().to_owned(),
                kind: MeetingFileKindResource::Minutes,
                name: format!("{}.docx", minute_kind_name(version.minute_kind)),
                mime_type:
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                        .to_owned(),
                byte_size: version.byte_size,
                created_at_ms: version.created_at_ms,
                preview_path: trusted
                    .as_ref()
                    .map(|file| file.path.to_string_lossy().into_owned()),
                export_path: trusted.map(|file| file.path.to_string_lossy().into_owned()),
                version_id: version.version_id.as_str().to_owned(),
                minute_kind: map_minute_kind(version.minute_kind),
                modified_at_ms: version.modified_at_ms,
                parent_version_id: version
                    .parent_version_id
                    .as_ref()
                    .map(|value| value.as_str().to_owned()),
            }
        })
        .collect();
    let active_job = detail
        .active_job
        .as_ref()
        .map(|job| map_job(service, &detail.meeting, job))
        .transpose()?;
    Ok(MeetingDetailResource {
        meeting_id: detail.meeting.meeting_id.as_str().to_owned(),
        title: detail.meeting.title.as_str().to_owned(),
        kind: map_meeting_kind(detail.meeting.kind),
        lifecycle: map_lifecycle(detail.meeting.lifecycle),
        created_at_ms: detail.meeting.created_at_ms,
        updated_at_ms: detail.meeting.updated_at_ms,
        sources_confirmed: detail.meeting.sources_confirmed,
        sources_frozen: detail.meeting.sources_frozen,
        sources,
        segments: segments
            .into_iter()
            .map(
                |(segment_id, (sort_order, source_ids))| MeetingSegmentResource {
                    segment_id,
                    sort_order,
                    source_ids,
                },
            )
            .collect(),
        transcript,
        recordings,
        minute_versions,
        active_job,
        live: detail
            .live_session
            .as_ref()
            .map(|live| MeetingLiveStatusResource {
                session_id: live.session_id.clone(),
                state: map_live_state(live.state),
                error_code: live.interruption_reason.clone(),
                failure: live.interruption_reason.as_deref().map(|code| {
                    meeting_failure(
                        code,
                        live.ended_at_ms.unwrap_or(detail.meeting.updated_at_ms),
                    )
                }),
                retryable: live.state == LiveState::Finalizing
                    && is_live_finalization_failure(live.interruption_reason.as_deref()),
                draft_transcript_state: match live.draft_transcript_state {
                    DraftTranscriptState::Pending => MeetingDraftTranscriptStateResource::Pending,
                    DraftTranscriptState::Running => MeetingDraftTranscriptStateResource::Running,
                    DraftTranscriptState::Completed => {
                        MeetingDraftTranscriptStateResource::Completed
                    }
                    DraftTranscriptState::Failed => MeetingDraftTranscriptStateResource::Failed,
                },
                draft_transcript_error: live.draft_transcript_error.clone(),
            }),
        workflow,
    })
}

pub(super) fn map_summary(
    service: &MeetingService,
    detail: &MeetingDetail,
) -> Result<MeetingSummaryResource, MeetingError> {
    let latest_job = service.latest_job(&detail.meeting.meeting_id)?;
    let mut workflow = project_workflow(detail, latest_job.as_ref());
    workflow.failure = workflow.error_code.as_deref().map(|code| {
        meeting_failure(
            code,
            workflow_failure_time(detail, latest_job.as_ref(), code),
        )
    });
    Ok(MeetingSummaryResource {
        meeting_id: detail.meeting.meeting_id.as_str().to_owned(),
        title: detail.meeting.title.as_str().to_owned(),
        kind: map_meeting_kind(detail.meeting.kind),
        lifecycle: map_lifecycle(detail.meeting.lifecycle),
        created_at_ms: detail.meeting.created_at_ms,
        updated_at_ms: detail.meeting.updated_at_ms,
        ended_at_ms: detail.meeting.ended_at_ms,
        source_count: u32::try_from(detail.sources.len())
            .map_err(|_| MeetingError::InvalidRecord)?,
        recording_count: u32::try_from(
            detail
                .sources
                .iter()
                .filter(|source| source.media_type == SourceMediaType::Audio)
                .count(),
        )
        .map_err(|_| MeetingError::InvalidRecord)?,
        active_job: detail
            .active_job
            .as_ref()
            .map(|job| MeetingJobProjectionResource {
                job_id: job.job_id.as_str().to_owned(),
                stage: map_job_stage(job.stage),
                state: map_job_state(job),
            }),
        workflow,
    })
}

fn map_job(
    service: &MeetingService,
    meeting: &MeetingRecord,
    job: &JobRecord,
) -> Result<MeetingJobResource, MeetingError> {
    let failure = job.error_code.as_deref().map(|code| {
        meeting_failure(
            code,
            job.failure
                .as_ref()
                .map_or(job.updated_at_ms, |failure| failure.occurred_at_ms),
        )
    });
    Ok(MeetingJobResource {
        job_id: job.job_id.as_str().to_owned(),
        kind: match job.kind {
            JobKind::InitialMinutes => MeetingJobKindResource::InitialMinutes,
            JobKind::AiEdit => MeetingJobKindResource::AiEdit,
        },
        stage: map_job_stage(job.stage),
        state: map_job_state(job),
        model_id: job.goal.model_id().to_owned(),
        reasoning_effort: map_reasoning_effort(job.goal.reasoning_effort())?,
        thread_id: meeting.thread_id.clone(),
        turn_ids: service
            .job_turns(&job.job_id)?
            .into_iter()
            .map(|turn| turn.turn_id)
            .collect(),
        created_at_ms: job.created_at_ms,
        updated_at_ms: job.updated_at_ms,
        error_code: job.error_code.clone(),
        failure,
    })
}

fn workflow_failure_time(
    detail: &MeetingDetail,
    latest_job: Option<&JobRecord>,
    code: &str,
) -> i64 {
    workflow_failure_time_from_sources(
        detail.meeting.updated_at_ms,
        detail.live_session.as_ref(),
        latest_job,
        code,
    )
}

fn workflow_failure_time_from_sources(
    meeting_updated_at_ms: i64,
    live_session: Option<&LiveSessionRecord>,
    latest_job: Option<&JobRecord>,
    code: &str,
) -> i64 {
    if let Some(live) = live_session.filter(|live| {
        live.state != LiveState::Completed && live.interruption_reason.as_deref() == Some(code)
    }) {
        return live.ended_at_ms.unwrap_or(meeting_updated_at_ms);
    }
    if let Some(job) = latest_job.filter(|job| job.error_code.as_deref() == Some(code)) {
        return job.failure.as_ref().map_or(job.updated_at_ms, |failure| {
            if failure.code == code {
                failure.occurred_at_ms
            } else {
                job.updated_at_ms
            }
        });
    }
    meeting_updated_at_ms
}

fn meeting_failure(code: &str, occurred_at_ms: i64) -> FailureSnapshotResource {
    let (message, action) = match code {
        "user_stopped" => (
            "Meeting generation was stopped by the user.",
            "Continue the job when you are ready.",
        ),
        "user_abandoned" => (
            "Meeting generation was abandoned.",
            "Start a new generation when the sources are ready.",
        ),
        "runtime_interrupted" | "app_exit" => (
            "Meeting generation was interrupted.",
            "Continue the existing job after Catalyst is ready.",
        ),
        "output_invalid" => (
            "Meeting generation produced an invalid output.",
            "Review the sources and retry generation.",
        ),
        "live_recording_archive_failed" => (
            "The live recording could not be archived safely.",
            "Retry saving the live meeting.",
        ),
        _ => (
            "The meeting operation failed.",
            "Review the meeting status and retry when safe.",
        ),
    };
    FailureSnapshotResource {
        code: code.to_owned(),
        message: message.to_owned(),
        action: Some(action.to_owned()),
        occurred_at_ms,
        diagnostic: None,
    }
}

pub(super) fn map_minute_kind_from_resource(kind: MinuteKindResource) -> MinuteKind {
    match kind {
        MinuteKindResource::Detailed => MinuteKind::Detailed,
        MinuteKindResource::Brief => MinuteKind::Brief,
        MinuteKindResource::Redacted => MinuteKind::Redacted,
    }
}

pub(super) fn reasoning_effort_name(effort: ReasoningEffortResource) -> &'static str {
    match effort {
        ReasoningEffortResource::Low => "low",
        ReasoningEffortResource::Medium => "medium",
        ReasoningEffortResource::High => "high",
        ReasoningEffortResource::Xhigh => "xhigh",
        ReasoningEffortResource::Max => "max",
    }
}

fn map_meeting_kind(kind: MeetingKind) -> MeetingKindResource {
    match kind {
        MeetingKind::Imported => MeetingKindResource::Imported,
        MeetingKind::OfflineLive => MeetingKindResource::OfflineLive,
        MeetingKind::OnlineLive => MeetingKindResource::OnlineLive,
    }
}

fn map_live_state(state: LiveState) -> MeetingLiveStateResource {
    match state {
        LiveState::Starting => MeetingLiveStateResource::Starting,
        LiveState::Recording => MeetingLiveStateResource::Recording,
        LiveState::Paused => MeetingLiveStateResource::Paused,
        LiveState::Finalizing => MeetingLiveStateResource::Finalizing,
        LiveState::Interrupted => MeetingLiveStateResource::Interrupted,
        LiveState::Completed => MeetingLiveStateResource::Completed,
    }
}

fn map_lifecycle(lifecycle: MeetingLifecycle) -> MeetingLifecycleResource {
    match lifecycle {
        MeetingLifecycle::Active => MeetingLifecycleResource::Active,
        MeetingLifecycle::Interrupted => MeetingLifecycleResource::Interrupted,
        MeetingLifecycle::Ended => MeetingLifecycleResource::Ended,
        MeetingLifecycle::Trashed => MeetingLifecycleResource::Trashed,
    }
}

fn map_source_role(role: SourceRole) -> MeetingSourceRoleResource {
    match role {
        SourceRole::SegmentMaterial => MeetingSourceRoleResource::SegmentMaterial,
        SourceRole::Supplement => MeetingSourceRoleResource::Supplement,
        SourceRole::LiveDraftTranscript => MeetingSourceRoleResource::LiveDraftTranscript,
    }
}

fn map_source_media(media: SourceMediaType) -> MeetingSourceMediaTypeResource {
    match media {
        SourceMediaType::Audio => MeetingSourceMediaTypeResource::Audio,
        SourceMediaType::Transcript => MeetingSourceMediaTypeResource::Transcript,
        SourceMediaType::Document => MeetingSourceMediaTypeResource::Document,
    }
}

fn map_minute_kind(kind: MinuteKind) -> MinuteKindResource {
    match kind {
        MinuteKind::Detailed => MinuteKindResource::Detailed,
        MinuteKind::Brief => MinuteKindResource::Brief,
        MinuteKind::Redacted => MinuteKindResource::Redacted,
    }
}

fn minute_kind_name(kind: MinuteKind) -> &'static str {
    match kind {
        MinuteKind::Detailed => "detailed",
        MinuteKind::Brief => "brief",
        MinuteKind::Redacted => "redacted",
    }
}

fn map_job_stage(stage: JobStage) -> MeetingJobStageResource {
    match stage {
        JobStage::HighQualityTranscript => MeetingJobStageResource::HighQualityTranscript,
        JobStage::Minutes => MeetingJobStageResource::Minutes,
    }
}

fn map_job_state(job: &JobRecord) -> MeetingJobStateResource {
    match job.state {
        JobState::Running => MeetingJobStateResource::Running,
        JobState::WaitingForUser => MeetingJobStateResource::WaitingForUser,
        JobState::Interrupted if job.error_code.as_deref() == Some("user_stopped") => {
            MeetingJobStateResource::Stopped
        }
        JobState::Interrupted => MeetingJobStateResource::Interrupted,
        JobState::Failed => MeetingJobStateResource::Failed,
        JobState::Completed => MeetingJobStateResource::Completed,
    }
}

fn map_reasoning_effort(effort: &str) -> Result<ReasoningEffortResource, MeetingError> {
    match effort {
        "low" => Ok(ReasoningEffortResource::Low),
        "medium" => Ok(ReasoningEffortResource::Medium),
        "high" => Ok(ReasoningEffortResource::High),
        "xhigh" => Ok(ReasoningEffortResource::Xhigh),
        "max" => Ok(ReasoningEffortResource::Max),
        _ => Err(MeetingError::InvalidRecord),
    }
}

fn mime_for_name(name: &str) -> &'static str {
    match Path::new(name)
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("wav") => "audio/wav",
        Some("m4a") => "audio/mp4",
        Some("mp3") => "audio/mpeg",
        Some("flac") => "audio/flac",
        Some("ogg") => "audio/ogg",
        Some("webm") => "audio/webm",
        Some("aac") => "audio/aac",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use catalyst_meeting::{
        DraftTranscriptState, JobGoal, JobId, LiveSessionRecord, MeetingId, MeetingKind,
    };

    use super::*;

    #[test]
    fn projects_only_user_stopped_interruptions_as_stopped() {
        let mut job = job();
        job.error_code = Some("user_stopped".to_owned());
        assert_eq!(map_job_state(&job), MeetingJobStateResource::Stopped);

        job.error_code = Some("runtime_interrupted".to_owned());
        assert_eq!(map_job_state(&job), MeetingJobStateResource::Interrupted);
    }

    #[test]
    fn projects_the_core_owned_live_draft_role() {
        assert_eq!(
            map_source_role(SourceRole::LiveDraftTranscript),
            MeetingSourceRoleResource::LiveDraftTranscript
        );
    }

    #[test]
    fn active_live_failure_time_wins_over_an_old_job_with_the_same_code() {
        let mut job = job();
        job.error_code = Some("app_exit".to_owned());
        job.updated_at_ms = 7;
        let live = LiveSessionRecord {
            meeting_id: job.meeting_id.clone(),
            session_id: "session-1".to_owned(),
            mode: MeetingKind::OfflineLive,
            state: LiveState::Interrupted,
            started_at_ms: 20,
            ended_at_ms: Some(42),
            interruption_reason: Some("app_exit".to_owned()),
            draft_transcript_state: DraftTranscriptState::Pending,
            draft_transcript_error: None,
        };

        assert_eq!(
            workflow_failure_time_from_sources(99, Some(&live), Some(&job), "app_exit"),
            42
        );
    }

    fn job() -> JobRecord {
        JobRecord {
            job_id: JobId::generate().unwrap(),
            meeting_id: MeetingId::generate().unwrap(),
            kind: JobKind::InitialMinutes,
            stage: JobStage::Minutes,
            state: JobState::Interrupted,
            goal: JobGoal::new(
                vec![MinuteKind::Detailed],
                "",
                "model",
                "high",
                "meeting-runs/job",
                None,
            )
            .unwrap(),
            error_code: None,
            failure: None,
            created_at_ms: 1,
            updated_at_ms: 2,
        }
    }
}

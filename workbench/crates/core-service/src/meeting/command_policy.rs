use catalyst_local_api::{
    MeetingAllowedActionResource, MeetingCommand, MeetingLifecycleAction, MeetingLiveAction,
    MeetingPortError, MeetingPrimaryStatusResource, MeetingWorkflowResource,
};
use catalyst_meeting::{
    DraftTranscriptState, JobId, JobKind, JobRecord, JobStage, JobState, LiveState, MeetingDetail,
    MeetingError, MeetingId, MeetingLifecycle, MeetingService, MinuteKind, SourceId, VersionId,
    is_live_finalization_failure,
};
use thiserror::Error;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MeetingPolicyAction {
    Rename,
    PauseLive,
    ResumeLive,
    StopLive,
    RetryLiveSave,
    ConfirmSources,
    EditSources,
    GenerateMinutes,
    StopJob,
    ContinueJob,
    ReplyJob,
    AbandonJob,
    EditMinutes,
    Trash,
    Restore,
    Delete,
}

#[derive(Clone, Debug)]
pub struct PolicyFacts {
    lifecycle: MeetingLifecycle,
    live_state: Option<LiveState>,
    live_error: Option<String>,
    legacy_draft_state: Option<DraftTranscriptState>,
    sources_confirmed: bool,
    has_minutes: bool,
    has_missing_minute_kind: bool,
    latest_job: Option<PolicyJobFacts>,
}

#[derive(Clone, Debug)]
struct PolicyJobFacts {
    kind: JobKind,
    stage: JobStage,
    state: JobState,
    error_code: Option<String>,
    has_turns: bool,
}

impl Default for PolicyFacts {
    fn default() -> Self {
        Self {
            lifecycle: MeetingLifecycle::Active,
            live_state: None,
            live_error: None,
            legacy_draft_state: None,
            sources_confirmed: false,
            has_minutes: false,
            has_missing_minute_kind: true,
            latest_job: None,
        }
    }
}

impl PolicyFacts {
    pub(super) fn from_service(
        service: &MeetingService,
        account_id: &str,
        meeting_id: &MeetingId,
    ) -> Result<Self, MeetingError> {
        let detail = service.detail(account_id, meeting_id)?;
        let latest_job = service.latest_job(meeting_id)?;
        let mut facts = Self::from_detail(&detail, latest_job.as_ref());
        if let (Some(job), Some(job_facts)) = (latest_job.as_ref(), facts.latest_job.as_mut()) {
            job_facts.has_turns = !service.job_turns(&job.job_id)?.is_empty();
        }
        Ok(facts)
    }

    pub fn from_detail(detail: &MeetingDetail, latest_job: Option<&JobRecord>) -> Self {
        Self {
            lifecycle: detail.meeting.lifecycle,
            live_state: detail.live_session.as_ref().map(|live| live.state),
            live_error: detail
                .live_session
                .as_ref()
                .and_then(|live| live.interruption_reason.clone()),
            legacy_draft_state: detail
                .live_session
                .as_ref()
                .map(|live| live.draft_transcript_state),
            sources_confirmed: detail.meeting.sources_confirmed,
            has_minutes: !detail.minute_versions.is_empty(),
            has_missing_minute_kind: [
                MinuteKind::Detailed,
                MinuteKind::Brief,
                MinuteKind::Redacted,
            ]
            .iter()
            .any(|kind| {
                !detail
                    .minute_versions
                    .iter()
                    .any(|version| version.minute_kind == *kind)
            }),
            latest_job: latest_job.map(PolicyJobFacts::from),
        }
    }

    pub fn lifecycle(mut self, lifecycle: MeetingLifecycle) -> Self {
        self.lifecycle = lifecycle;
        self
    }

    pub fn live(mut self, state: LiveState) -> Self {
        self.live_state = Some(state);
        self
    }

    pub fn live_error(mut self, error_code: impl Into<String>) -> Self {
        self.live_error = Some(error_code.into());
        self
    }

    pub fn legacy_draft(mut self, state: DraftTranscriptState) -> Self {
        self.legacy_draft_state = Some(state);
        self
    }

    pub fn sources_confirmed(mut self, confirmed: bool) -> Self {
        self.sources_confirmed = confirmed;
        self
    }

    pub fn minutes(mut self, has_minutes: bool, has_missing_kind: bool) -> Self {
        self.has_minutes = has_minutes;
        self.has_missing_minute_kind = has_missing_kind;
        self
    }

    pub fn job(mut self, state: JobState, stage: JobStage) -> Self {
        self.latest_job = Some(PolicyJobFacts {
            kind: JobKind::InitialMinutes,
            stage,
            state,
            error_code: None,
            has_turns: false,
        });
        self
    }

    pub fn job_kind(mut self, kind: JobKind) -> Self {
        if let Some(job) = &mut self.latest_job {
            job.kind = kind;
        }
        self
    }

    pub fn job_error(mut self, error_code: impl Into<String>) -> Self {
        if let Some(job) = &mut self.latest_job {
            job.error_code = Some(error_code.into());
        }
        self
    }

    pub fn job_has_turns(mut self, has_turns: bool) -> Self {
        if let Some(job) = &mut self.latest_job {
            job.has_turns = has_turns;
        }
        self
    }
}

impl From<&JobRecord> for PolicyJobFacts {
    fn from(job: &JobRecord) -> Self {
        Self {
            kind: job.kind,
            stage: job.stage,
            state: job.state,
            error_code: job.error_code.clone(),
            has_turns: false,
        }
    }
}

pub struct MeetingCommandPolicy {
    pub workflow: MeetingWorkflowResource,
}

impl MeetingCommandPolicy {
    pub fn allows(&self, action: MeetingPolicyAction) -> bool {
        self.workflow
            .allowed_actions
            .contains(&action.allowed_action())
    }

    pub fn require(&self, action: MeetingPolicyAction) -> Result<(), MeetingPolicyError> {
        self.allows(action)
            .then_some(())
            .ok_or(MeetingPolicyError::NotAllowed)
    }
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum MeetingPolicyError {
    #[error("meeting action is not allowed by the current facts")]
    NotAllowed,
}

pub fn evaluate_policy(facts: &PolicyFacts) -> MeetingCommandPolicy {
    use MeetingAllowedActionResource::{
        Delete, PauseLive, Rename, Restore, ResumeLive, RetryLiveSave, StopLive, Trash,
    };
    use MeetingPrimaryStatusResource::{
        Recording, RecordingInterrupted, RecordingPaused, RecordingStarting, SaveFailed, Saving,
        Trashed,
    };

    let workflow = if facts.lifecycle == MeetingLifecycle::Trashed {
        workflow(Trashed, None, &[Restore, Delete], false)
    } else if let Some(live_state) = facts.live_state {
        match live_state {
            LiveState::Starting => workflow(RecordingStarting, None, &[Rename], true),
            LiveState::Recording => workflow(Recording, None, &[Rename, PauseLive, StopLive], true),
            LiveState::Paused => {
                workflow(RecordingPaused, None, &[Rename, ResumeLive, StopLive], true)
            }
            LiveState::Finalizing if is_live_finalization_failure(facts.live_error.as_deref()) => {
                workflow(
                    SaveFailed,
                    facts.live_error.clone(),
                    &[Rename, RetryLiveSave],
                    false,
                )
            }
            LiveState::Finalizing => workflow(Saving, facts.live_error.clone(), &[Rename], true),
            LiveState::Interrupted
                if facts.live_error.as_deref() == Some("live_recording_interrupted") =>
            {
                workflow(
                    RecordingInterrupted,
                    facts.live_error.clone(),
                    &[Rename, ResumeLive, StopLive],
                    true,
                )
            }
            LiveState::Interrupted => workflow(
                SaveFailed,
                facts.live_error.clone(),
                &[Rename, Trash],
                false,
            ),
            LiveState::Completed => project_after_live(facts),
        }
    } else {
        project_after_live(facts)
    };
    MeetingCommandPolicy { workflow }
}

pub(super) fn command_policy_target(
    command: &MeetingCommand,
) -> Result<Option<(MeetingId, Option<MeetingPolicyAction>)>, MeetingPortError> {
    let meeting_id = match command {
        MeetingCommand::LiveStart { .. } => return Ok(None),
        MeetingCommand::Rename { meeting_id, .. }
        | MeetingCommand::AddSources { meeting_id, .. }
        | MeetingCommand::RemoveSource { meeting_id, .. }
        | MeetingCommand::ConfirmSources { meeting_id, .. }
        | MeetingCommand::LiveControl { meeting_id, .. }
        | MeetingCommand::LiveRetrySave { meeting_id }
        | MeetingCommand::Lifecycle { meeting_id, .. }
        | MeetingCommand::Generate { meeting_id, .. }
        | MeetingCommand::Continue { meeting_id, .. }
        | MeetingCommand::StopJob { meeting_id, .. }
        | MeetingCommand::ReplyJob { meeting_id, .. }
        | MeetingCommand::AbandonJob { meeting_id, .. }
        | MeetingCommand::Edit { meeting_id, .. } => meeting_id,
    };
    let meeting_id =
        MeetingId::parse(meeting_id).map_err(|_| MeetingPortError::invalid_request())?;
    match command {
        MeetingCommand::RemoveSource { source_id, .. } => {
            SourceId::parse(source_id).map_err(|_| MeetingPortError::invalid_request())?;
        }
        MeetingCommand::Continue { job_id, .. }
        | MeetingCommand::StopJob { job_id, .. }
        | MeetingCommand::ReplyJob { job_id, .. }
        | MeetingCommand::AbandonJob { job_id, .. } => {
            JobId::parse(job_id).map_err(|_| MeetingPortError::invalid_request())?;
        }
        MeetingCommand::Edit { version_id, .. } => {
            VersionId::parse(version_id).map_err(|_| MeetingPortError::invalid_request())?;
        }
        _ => {}
    }
    let action = match command {
        MeetingCommand::Rename { .. } => Some(MeetingPolicyAction::Rename),
        MeetingCommand::AddSources { .. } | MeetingCommand::RemoveSource { .. } => {
            Some(MeetingPolicyAction::EditSources)
        }
        MeetingCommand::ConfirmSources { .. } => Some(MeetingPolicyAction::ConfirmSources),
        MeetingCommand::LiveStart { .. } => unreachable!(),
        MeetingCommand::LiveControl { action, .. } => Some(match action {
            MeetingLiveAction::Pause => MeetingPolicyAction::PauseLive,
            MeetingLiveAction::Resume => MeetingPolicyAction::ResumeLive,
            MeetingLiveAction::Stop => MeetingPolicyAction::StopLive,
        }),
        MeetingCommand::LiveRetrySave { .. } => Some(MeetingPolicyAction::RetryLiveSave),
        MeetingCommand::Lifecycle { action, .. } => Some(match action {
            MeetingLifecycleAction::Trash => MeetingPolicyAction::Trash,
            MeetingLifecycleAction::Restore => MeetingPolicyAction::Restore,
            MeetingLifecycleAction::Delete => MeetingPolicyAction::Delete,
        }),
        MeetingCommand::Generate { .. } => Some(MeetingPolicyAction::GenerateMinutes),
        MeetingCommand::Continue { .. } => Some(MeetingPolicyAction::ContinueJob),
        MeetingCommand::StopJob { .. } => Some(MeetingPolicyAction::StopJob),
        MeetingCommand::ReplyJob { .. } => Some(MeetingPolicyAction::ReplyJob),
        MeetingCommand::AbandonJob { .. } => Some(MeetingPolicyAction::AbandonJob),
        MeetingCommand::Edit { .. } => Some(MeetingPolicyAction::EditMinutes),
    };
    Ok(Some((meeting_id, action)))
}

fn project_after_live(facts: &PolicyFacts) -> MeetingWorkflowResource {
    use MeetingAllowedActionResource::{
        AbandonJob, ConfirmSources, ContinueJob, EditMinutes, EditSources, GenerateMinutes, Rename,
        ReplyJob, StopJob, Trash,
    };
    use MeetingPrimaryStatusResource::{
        Generated, GeneratingMinutes, GeneratingTranscript, GenerationFailed, GenerationStopped,
        NeedsSourceConfirmation, NeedsUser, ReadyToGenerate,
    };

    if let Some(job) = &facts.latest_job
        && !matches!(
            (job.state, job.error_code.as_deref()),
            (JobState::Completed, _) | (JobState::Failed, Some("user_abandoned"))
        )
    {
        return match job.state {
            JobState::Running if job.stage == JobStage::HighQualityTranscript => {
                workflow(GeneratingTranscript, None, &[Rename, StopJob], false)
            }
            JobState::Running => workflow(GeneratingMinutes, None, &[Rename, StopJob], false),
            JobState::WaitingForUser => workflow(
                NeedsUser,
                job.error_code.clone(),
                &[Rename, AbandonJob],
                false,
            ),
            JobState::Interrupted => {
                let actions = if job.has_turns {
                    vec![Rename, ContinueJob, ReplyJob, AbandonJob]
                } else {
                    vec![Rename, ContinueJob, AbandonJob]
                };
                workflow(
                    GenerationStopped,
                    (job.error_code.as_deref() != Some("user_stopped"))
                        .then(|| job.error_code.clone())
                        .flatten(),
                    &actions,
                    false,
                )
            }
            JobState::Failed if job.kind == JobKind::AiEdit => workflow(
                GenerationFailed,
                job.error_code.clone(),
                &[Rename, EditMinutes, Trash],
                false,
            ),
            JobState::Failed => workflow(
                GenerationFailed,
                job.error_code.clone(),
                &[Rename, GenerateMinutes, Trash],
                false,
            ),
            JobState::Completed => unreachable!("completed jobs fall through to published facts"),
        };
    }

    if !facts.sources_confirmed {
        return workflow(
            NeedsSourceConfirmation,
            None,
            &[Rename, ConfirmSources, EditSources, Trash],
            false,
        );
    }
    if !facts.has_minutes {
        return workflow(
            ReadyToGenerate,
            None,
            &[Rename, EditSources, GenerateMinutes, Trash],
            false,
        );
    }
    let actions = if facts.has_missing_minute_kind {
        vec![Rename, GenerateMinutes, EditMinutes, Trash]
    } else {
        vec![Rename, EditMinutes, Trash]
    };
    workflow(Generated, None, &actions, false)
}

fn workflow(
    primary: MeetingPrimaryStatusResource,
    error_code: Option<String>,
    actions: &[MeetingAllowedActionResource],
    blocks_new_live: bool,
) -> MeetingWorkflowResource {
    MeetingWorkflowResource {
        primary,
        error_code,
        failure: None,
        allowed_actions: actions.to_vec(),
        blocks_new_live,
    }
}

impl MeetingPolicyAction {
    fn allowed_action(self) -> MeetingAllowedActionResource {
        match self {
            Self::Rename => MeetingAllowedActionResource::Rename,
            Self::PauseLive => MeetingAllowedActionResource::PauseLive,
            Self::ResumeLive => MeetingAllowedActionResource::ResumeLive,
            Self::StopLive => MeetingAllowedActionResource::StopLive,
            Self::RetryLiveSave => MeetingAllowedActionResource::RetryLiveSave,
            Self::ConfirmSources => MeetingAllowedActionResource::ConfirmSources,
            Self::EditSources => MeetingAllowedActionResource::EditSources,
            Self::GenerateMinutes => MeetingAllowedActionResource::GenerateMinutes,
            Self::StopJob => MeetingAllowedActionResource::StopJob,
            Self::ContinueJob => MeetingAllowedActionResource::ContinueJob,
            Self::ReplyJob => MeetingAllowedActionResource::ReplyJob,
            Self::AbandonJob => MeetingAllowedActionResource::AbandonJob,
            Self::EditMinutes => MeetingAllowedActionResource::EditMinutes,
            Self::Trash => MeetingAllowedActionResource::Trash,
            Self::Restore => MeetingAllowedActionResource::Restore,
            Self::Delete => MeetingAllowedActionResource::Delete,
        }
    }
}

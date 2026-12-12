use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use catalyst_local_api::ApiState;
use catalyst_local_api::MeetingTranscriptionPort;
use catalyst_meeting::{
    JobGoal, JobId, JobKind, JobRecord, JobStage, JobState, MeetingError, MeetingId,
    MeetingService, MinuteKind,
};
use tokio::sync::{Mutex, watch};
use tokio::time::Instant;

use super::conversation::{
    MeetingConversationError, MeetingConversationPort, MeetingConversationStart,
    MeetingTurnObservation, MeetingTurnState,
};
use super::generation::GenerationError;
use super::job_execution::{
    JobExecutionControl, JobTerminationIntent, JobTerminationRequest, wait_for_settlement,
};
use super::{MeetingJobError, MeetingTranscriptionCoordinator};
use crate::ConversationWorkspaceStore;

const THREAD_SOURCE: &str = "catalyst:meeting:workspace";
const STOP_CONFIRMATION_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StartInitialMeetingJob {
    pub meeting_id: MeetingId,
    pub outputs: Vec<MinuteKind>,
    pub prompt: String,
    pub model_id: String,
    pub reasoning_effort: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StartAiEditMeetingJob {
    pub meeting_id: MeetingId,
    pub source_version_id: catalyst_meeting::VersionId,
    pub prompt: String,
    pub model_id: String,
    pub reasoning_effort: String,
}

#[derive(Clone)]
pub struct MeetingJobSupervisor {
    pub(super) inner: Arc<MeetingJobSupervisorInner>,
}

pub(super) struct MeetingJobSupervisorInner {
    pub(super) service: Arc<Mutex<MeetingService>>,
    pub(super) workspace_store: ConversationWorkspaceStore,
    pub(super) conversation: Arc<dyn MeetingConversationPort>,
    pub(super) transcription: Option<Arc<MeetingTranscriptionCoordinator>>,
    pub(super) api_state: Option<ApiState>,
    executions: Mutex<HashMap<JobId, Arc<JobExecutionControl>>>,
    tasks: Mutex<MeetingJobTaskRegistry>,
    stop_confirmation_timeout: Duration,
}

#[derive(Default)]
struct MeetingJobTaskRegistry {
    admission_closed: bool,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl MeetingJobSupervisor {
    pub async fn active_job_count(&self) -> Result<usize, MeetingJobError> {
        Ok(self.inner.service.lock().await.active_jobs()?.len())
    }

    pub fn new(
        service: Arc<Mutex<MeetingService>>,
        workspace_store: ConversationWorkspaceStore,
        conversation: Arc<dyn MeetingConversationPort>,
        api_state: Option<ApiState>,
    ) -> Self {
        Self::new_with_transcription(service, workspace_store, conversation, None, api_state)
    }

    pub fn new_with_transcription(
        service: Arc<Mutex<MeetingService>>,
        workspace_store: ConversationWorkspaceStore,
        conversation: Arc<dyn MeetingConversationPort>,
        transcription: Option<Arc<dyn MeetingTranscriptionPort>>,
        api_state: Option<ApiState>,
    ) -> Self {
        let transcription =
            transcription.map(|port| Arc::new(MeetingTranscriptionCoordinator::new(port)));
        Self::new_with_coordinator(
            service,
            workspace_store,
            conversation,
            transcription,
            api_state,
        )
    }

    pub fn new_with_coordinator(
        service: Arc<Mutex<MeetingService>>,
        workspace_store: ConversationWorkspaceStore,
        conversation: Arc<dyn MeetingConversationPort>,
        transcription: Option<Arc<MeetingTranscriptionCoordinator>>,
        api_state: Option<ApiState>,
    ) -> Self {
        Self::new_with_options(
            service,
            workspace_store,
            conversation,
            transcription,
            api_state,
            STOP_CONFIRMATION_TIMEOUT,
        )
    }

    #[doc(hidden)]
    pub fn new_with_stop_confirmation_timeout(
        service: Arc<Mutex<MeetingService>>,
        workspace_store: ConversationWorkspaceStore,
        conversation: Arc<dyn MeetingConversationPort>,
        api_state: Option<ApiState>,
        stop_confirmation_timeout: Duration,
    ) -> Self {
        Self::new_with_options(
            service,
            workspace_store,
            conversation,
            None,
            api_state,
            stop_confirmation_timeout,
        )
    }

    fn new_with_options(
        service: Arc<Mutex<MeetingService>>,
        workspace_store: ConversationWorkspaceStore,
        conversation: Arc<dyn MeetingConversationPort>,
        transcription: Option<Arc<MeetingTranscriptionCoordinator>>,
        api_state: Option<ApiState>,
        stop_confirmation_timeout: Duration,
    ) -> Self {
        Self {
            inner: Arc::new(MeetingJobSupervisorInner {
                service,
                workspace_store,
                conversation,
                transcription,
                api_state,
                executions: Mutex::new(HashMap::new()),
                tasks: Mutex::new(MeetingJobTaskRegistry::default()),
                stop_confirmation_timeout,
            }),
        }
    }

    pub async fn start_initial(
        &self,
        account_id: &str,
        request: StartInitialMeetingJob,
    ) -> Result<JobRecord, MeetingJobError> {
        if !self.job_admission_open().await {
            return Err(MeetingError::InvalidTransition.into());
        }
        let job_id = JobId::generate().map_err(MeetingError::from)?;
        let goal = JobGoal::new(
            request.outputs,
            request.prompt,
            request.model_id,
            request.reasoning_effort,
            format!("meeting-runs/{}", job_id.as_str()),
            None,
        )
        .map_err(MeetingError::from)?;
        let job = {
            let mut service = self.inner.service.lock().await;
            let detail = service.detail(account_id, &request.meeting_id)?;
            if !detail.meeting.sources_confirmed {
                return Err(MeetingJobError::SourcesUnconfirmed);
            }
            let has_versions = !detail.minute_versions.is_empty();
            if has_versions
                && (detail.transcript.is_none()
                    || goal.outputs().iter().any(|kind| {
                        detail
                            .minute_versions
                            .iter()
                            .any(|version| version.minute_kind == *kind)
                    }))
            {
                return Err(MeetingError::CandidateMismatch.into());
            }
            let stage = if detail.transcript.is_some() {
                JobStage::Minutes
            } else {
                JobStage::HighQualityTranscript
            };
            service.begin_job_with_id(
                job_id,
                &request.meeting_id,
                JobKind::InitialMinutes,
                stage,
                goal,
                now_ms(),
            )?
        };
        self.execution_control(&job.job_id).await;
        let supervisor = self.clone();
        let account_id = account_id.to_owned();
        let background_job = job.clone();
        let spawned = self
            .spawn_job_task(async move {
                supervisor.execute_initial(account_id, background_job).await;
            })
            .await;
        if !spawned {
            return self.interrupt_after_admission_closed(&job).await;
        }
        Ok(job)
    }

    pub async fn continue_job(
        &self,
        account_id: &str,
        meeting_id: &MeetingId,
        job_id: &JobId,
    ) -> Result<JobRecord, MeetingJobError> {
        self.resume_job(
            account_id,
            meeting_id,
            job_id,
            "",
            ResumeReason::Interrupted,
        )
        .await
    }

    pub async fn reply_job(
        &self,
        account_id: &str,
        meeting_id: &MeetingId,
        job_id: &JobId,
        response: String,
    ) -> Result<JobRecord, MeetingJobError> {
        self.resume_job(
            account_id,
            meeting_id,
            job_id,
            &response,
            ResumeReason::UserContent,
        )
        .await
    }

    async fn resume_job(
        &self,
        account_id: &str,
        meeting_id: &MeetingId,
        job_id: &JobId,
        user_content: &str,
        reason: ResumeReason,
    ) -> Result<JobRecord, MeetingJobError> {
        if !self.job_admission_open().await {
            return Err(MeetingError::InvalidTransition.into());
        }
        let (thread_id, previous_turn) = {
            let service = self.inner.service.lock().await;
            let detail = service.detail(account_id, meeting_id)?;
            let active = detail.active_job.ok_or(MeetingError::NotFound)?;
            let turns = service.job_turns(job_id)?;
            validate_resume(&active, job_id, !turns.is_empty(), reason)?;
            (detail.meeting.thread_id, turns.last().cloned())
        };
        if let Some(previous_turn) = previous_turn {
            let thread_id = thread_id.ok_or(MeetingError::InvalidRecord)?;
            if !matches!(
                self.inner
                    .conversation
                    .inspect_turn(thread_id, previous_turn.turn_id)
                    .await?,
                MeetingTurnState::Completed
                    | MeetingTurnState::Interrupted
                    | MeetingTurnState::Failed
            ) {
                return Err(MeetingError::InvalidTransition.into());
            }
        }
        let job = {
            let mut service = self.inner.service.lock().await;
            let detail = service.detail(account_id, meeting_id)?;
            let active = detail.active_job.ok_or(MeetingError::NotFound)?;
            let has_turns = !service.job_turns(job_id)?.is_empty();
            validate_resume(&active, job_id, has_turns, reason)?;
            match (reason, active.state) {
                (ResumeReason::Interrupted | ResumeReason::UserContent, JobState::Interrupted) => {
                    service.continue_job(job_id, now_ms())?
                }
                _ => return Err(MeetingError::InvalidTransition.into()),
            }
        };
        self.execution_control(&job.job_id).await;
        let supervisor = self.clone();
        let account_id = account_id.to_owned();
        let background_job = job.clone();
        let user_content = user_content.to_owned();
        let spawned = self
            .spawn_job_task(async move {
                supervisor
                    .execute_continue(account_id, background_job, user_content)
                    .await;
            })
            .await;
        if !spawned {
            return self.interrupt_after_admission_closed(&job).await;
        }
        Ok(job)
    }

    pub async fn stop_job(
        &self,
        account_id: &str,
        meeting_id: &MeetingId,
        job_id: &JobId,
    ) -> Result<JobRecord, MeetingJobError> {
        let (job, thread_id) = {
            let service = self.inner.service.lock().await;
            let detail = service.detail(account_id, meeting_id)?;
            let job = service.job(job_id)?;
            if job.meeting_id != *meeting_id {
                return Err(MeetingError::NotFound.into());
            }
            (job, detail.meeting.thread_id)
        };
        if matches!(
            job.state,
            JobState::Completed | JobState::Interrupted | JobState::Failed
        ) {
            return Ok(job);
        }
        if job.state != JobState::Running {
            return Err(MeetingError::InvalidTransition.into());
        }
        let control = self.execution_control(job_id).await;
        let settled = control.subscribe_settlement();
        let request = control
            .request_termination(JobTerminationIntent::Stop)
            .await;
        let deadline = Instant::now() + self.inner.stop_confirmation_timeout;

        if request != JobTerminationRequest::CompletionWon {
            if let (Some(thread_id), Some(turn_id)) = (thread_id, control.current_turn()) {
                let interrupt = self.inner.conversation.interrupt_turn(thread_id, turn_id);
                let _ = tokio::time::timeout_at(deadline, interrupt).await;
            }
            if let Some(transcription) = &self.inner.transcription {
                transcription
                    .abort_job_if_owned(meeting_id, job_id)
                    .await
                    .map_err(|_| MeetingJobError::Transcription)?;
            }
        }

        wait_for_settlement(settled, deadline)
            .await
            .ok_or(MeetingJobError::StopUnconfirmed)
    }

    pub async fn abandon_job(
        &self,
        account_id: &str,
        meeting_id: &MeetingId,
        job_id: &JobId,
    ) -> Result<JobRecord, MeetingJobError> {
        let (job, thread_id) = {
            let service = self.inner.service.lock().await;
            let detail = service.detail(account_id, meeting_id)?;
            let job = service.job(job_id)?;
            if job.meeting_id != *meeting_id {
                return Err(MeetingError::NotFound.into());
            }
            (job, detail.meeting.thread_id)
        };
        if job.state == JobState::Interrupted {
            let abandoned = self
                .inner
                .service
                .lock()
                .await
                .abandon_job(job_id, now_ms())?;
            self.cleanup_job_workspace(account_id, &abandoned).await?;
            self.publish(meeting_id);
            return Ok(abandoned);
        }
        if !matches!(job.state, JobState::Running | JobState::WaitingForUser) {
            return Err(MeetingError::InvalidTransition.into());
        }
        let control = self.execution_control(job_id).await;
        let settled = control.subscribe_settlement();
        let request = control
            .request_termination(JobTerminationIntent::Abandon)
            .await;
        let deadline = Instant::now() + self.inner.stop_confirmation_timeout;

        if request != JobTerminationRequest::CompletionWon {
            if let (Some(thread_id), Some(turn_id)) = (thread_id, control.current_turn()) {
                let interrupt = self.inner.conversation.interrupt_turn(thread_id, turn_id);
                let _ = tokio::time::timeout_at(deadline, interrupt).await;
            }
            if let Some(transcription) = &self.inner.transcription {
                transcription
                    .abort_job_if_owned(meeting_id, job_id)
                    .await
                    .map_err(|_| MeetingJobError::Transcription)?;
            }
        }

        wait_for_settlement(settled, deadline)
            .await
            .ok_or(MeetingJobError::AbandonUnconfirmed)
    }

    pub async fn start_ai_edit(
        &self,
        account_id: &str,
        request: StartAiEditMeetingJob,
    ) -> Result<JobRecord, MeetingJobError> {
        if !self.job_admission_open().await {
            return Err(MeetingError::InvalidTransition.into());
        }
        let job_id = JobId::generate().map_err(MeetingError::from)?;
        let (minute_kind, goal) = {
            let service = self.inner.service.lock().await;
            let detail = service.detail(account_id, &request.meeting_id)?;
            let version = detail
                .minute_versions
                .iter()
                .find(|version| version.version_id == request.source_version_id)
                .ok_or(MeetingError::NotFound)?;
            let goal = JobGoal::new(
                vec![version.minute_kind],
                request.prompt,
                request.model_id,
                request.reasoning_effort,
                format!("meeting-runs/{}", job_id.as_str()),
                Some(request.source_version_id.clone()),
            )
            .map_err(MeetingError::from)?;
            (version.minute_kind, goal)
        };
        let job = self.inner.service.lock().await.begin_job_with_id(
            job_id,
            &request.meeting_id,
            JobKind::AiEdit,
            JobStage::Minutes,
            goal,
            now_ms(),
        )?;
        self.execution_control(&job.job_id).await;
        let supervisor = self.clone();
        let account_id = account_id.to_owned();
        let background_job = job.clone();
        let spawned = self
            .spawn_job_task(async move {
                supervisor
                    .execute_ai_edit(account_id, background_job, minute_kind)
                    .await;
            })
            .await;
        if !spawned {
            return self.interrupt_after_admission_closed(&job).await;
        }
        Ok(job)
    }

    pub async fn recover(&self) -> Result<(), MeetingJobError> {
        if !self.job_admission_open().await {
            return Ok(());
        }
        let jobs = self.inner.service.lock().await.active_jobs()?;
        for job in jobs {
            let meeting_id = job.meeting_id.clone();
            let job_id = job.job_id.clone();
            if let Err(error) = self.recover_active_job(job).await {
                tracing::warn!(
                    meeting_id = meeting_id.as_str(),
                    job_id = job_id.as_str(),
                    internal_error = ?error,
                    "meeting active job recovery isolated an invalid job",
                );
            }
        }
        let cleanup_jobs = self.inner.service.lock().await.cleanup_jobs()?;
        for job in cleanup_jobs {
            let account_id = match self.inner.service.lock().await.meeting_for_job(&job.job_id) {
                Ok(meeting) => meeting.account_id,
                Err(error) => {
                    tracing::warn!(
                        job_id = job.job_id.as_str(),
                        internal_error = ?error,
                        "meeting cleanup job has no readable meeting",
                    );
                    continue;
                }
            };
            if let Err(error) = self.cleanup_job_workspace(&account_id, &job).await {
                tracing::warn!(
                    meeting_id = job.meeting_id.as_str(),
                    job_id = job.job_id.as_str(),
                    internal_error = ?error,
                    "meeting cleanup job workspace removal failed",
                );
            }
        }
        Ok(())
    }

    async fn recover_active_job(&self, job: JobRecord) -> Result<(), MeetingJobError> {
        if job.state == JobState::Interrupted {
            return Ok(());
        }
        self.execution_control(&job.job_id).await;
        let (meeting, turn) = {
            let service = self.inner.service.lock().await;
            let meeting = service.meeting_for_job(&job.job_id)?;
            let turn = service.job_turns(&job.job_id)?.last().cloned();
            (meeting, turn)
        };
        match (meeting.thread_id, turn) {
            (Some(thread_id), Some(turn)) => {
                self.set_controlled_turn(&job.job_id, Some(turn.turn_id.clone()))
                    .await;
                if self
                    .execution_control(&job.job_id)
                    .await
                    .termination()
                    .await
                    .is_some()
                {
                    let _ = self
                        .inner
                        .conversation
                        .interrupt_turn(thread_id.clone(), turn.turn_id.clone())
                        .await;
                }
                if !self
                    .observe(
                        job.job_id.clone(),
                        job.meeting_id.clone(),
                        thread_id,
                        turn.turn_id,
                    )
                    .await
                {
                    self.interrupt_after_admission_closed(&job).await?;
                }
            }
            _ => {
                self.inner.service.lock().await.interrupt_job(
                    &job.job_id,
                    "meeting_job_context_missing",
                    now_ms(),
                )?;
                self.publish(&job.meeting_id);
                self.settle_job_execution(&job.job_id).await;
            }
        }
        Ok(())
    }

    pub(super) async fn finish_recovered_publication_if_complete(
        &self,
        account_id: &str,
        job: &JobRecord,
    ) -> bool {
        match self.try_finish_recovered_publication(account_id, job).await {
            Ok(complete) => complete,
            Err(error) => {
                self.fail_started_job(&job.job_id, error).await;
                self.publish(&job.meeting_id);
                true
            }
        }
    }

    async fn try_finish_recovered_publication(
        &self,
        account_id: &str,
        job: &JobRecord,
    ) -> Result<bool, GenerationError> {
        let complete = {
            let service = self.inner.service.lock().await;
            let detail = service.detail(account_id, &job.meeting_id)?;
            job.goal.outputs().iter().all(|kind| {
                detail
                    .minute_versions
                    .iter()
                    .any(|version| version.job_id == job.job_id && version.minute_kind == *kind)
            })
        };
        if !complete {
            return Ok(false);
        }
        self.inner.service.lock().await.finish_job(
            &job.job_id,
            JobState::Completed,
            None,
            now_ms(),
        )?;
        let completed = self.inner.service.lock().await.job(&job.job_id)?;
        self.cleanup_job_workspace(account_id, &completed)
            .await
            .map_err(|_| GenerationError::Filesystem)?;
        self.publish(&job.meeting_id);
        Ok(true)
    }

    pub async fn shutdown(&self) {
        let tasks = {
            let mut registry = self.inner.tasks.lock().await;
            registry.admission_closed = true;
            std::mem::take(&mut registry.tasks)
        };
        for task in &tasks {
            task.abort();
        }
        for task in tasks {
            let _ = task.await;
        }
        let jobs = match self.inner.service.lock().await.active_jobs() {
            Ok(jobs) => jobs,
            Err(_) => return,
        };
        for job in jobs {
            if matches!(job.state, JobState::Running | JobState::WaitingForUser)
                && self
                    .inner
                    .service
                    .lock()
                    .await
                    .interrupt_job(&job.job_id, "app_shutdown", now_ms())
                    .is_ok()
            {
                self.publish(&job.meeting_id);
            }
        }
        let execution_ids = self
            .inner
            .executions
            .lock()
            .await
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        for job_id in execution_ids {
            let terminal = self
                .inner
                .service
                .lock()
                .await
                .job(&job_id)
                .is_ok_and(|job| {
                    matches!(
                        job.state,
                        JobState::Completed | JobState::Interrupted | JobState::Failed
                    )
                });
            if terminal {
                self.settle_job_execution(&job_id).await;
            }
        }
    }

    async fn job_admission_open(&self) -> bool {
        !self.inner.tasks.lock().await.admission_closed
    }

    async fn spawn_job_task<F>(&self, operation: F) -> bool
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let mut registry = self.inner.tasks.lock().await;
        registry.tasks.retain(|task| !task.is_finished());
        if registry.admission_closed {
            return false;
        }
        registry.tasks.push(tokio::spawn(operation));
        true
    }

    async fn interrupt_after_admission_closed(
        &self,
        job: &JobRecord,
    ) -> Result<JobRecord, MeetingJobError> {
        let interrupted =
            self.inner
                .service
                .lock()
                .await
                .interrupt_job(&job.job_id, "app_shutdown", now_ms())?;
        self.publish(&job.meeting_id);
        self.settle_job_execution(&job.job_id).await;
        Ok(interrupted)
    }

    pub(super) async fn ensure_thread(
        &self,
        account_id: &str,
        meeting_id: &MeetingId,
        goal: &JobGoal,
    ) -> Result<(String, PathBuf), MeetingJobError> {
        let existing = {
            let service = self.inner.service.lock().await;
            let detail = service.detail(account_id, meeting_id)?;
            match (
                detail.meeting.thread_id.clone(),
                detail.meeting.workspace_path.clone(),
            ) {
                (Some(thread_id), Some(workspace)) => Some((thread_id, workspace)),
                (None, None) => None,
                _ => return Err(MeetingError::InvalidRecord.into()),
            }
        };
        if let Some(existing) = existing {
            return Ok(existing);
        }
        let prepared = self.inner.workspace_store.prepare()?;
        let cwd = prepared.cwd().to_path_buf();
        let thread_id = self
            .inner
            .conversation
            .start_thread(MeetingConversationStart {
                model_id: goal.model_id().to_owned(),
                reasoning_effort: goal.reasoning_effort().to_owned(),
                cwd: cwd.clone(),
                thread_source: THREAD_SOURCE.to_owned(),
                activate: false,
            })
            .await?;
        let bind = self.inner.service.lock().await.bind_thread(
            account_id,
            meeting_id,
            &thread_id,
            cwd.to_str()
                .ok_or(MeetingConversationError::InvalidWorkspace)?,
            now_ms(),
        );
        if let Err(error) = bind {
            let _ = self
                .inner
                .conversation
                .delete_thread(thread_id.clone())
                .await;
            return Err(error.into());
        }
        prepared.commit();
        Ok((thread_id, cwd))
    }

    async fn observe(
        &self,
        job_id: JobId,
        meeting_id: MeetingId,
        thread_id: String,
        turn_id: String,
    ) -> bool {
        let supervisor = self.clone();
        self.spawn_job_task(async move {
            loop {
                let Some(observation) = supervisor
                    .wait_for_turn_observation(&job_id, &thread_id, &turn_id)
                    .await
                else {
                    supervisor.settle_job_execution(&job_id).await;
                    return;
                };
                match observation {
                    MeetingTurnObservation::Completed => {
                        let recovered = {
                            let service = supervisor.inner.service.lock().await;
                            service.job(&job_id).and_then(|job| {
                                service
                                    .meeting_for_job(&job_id)
                                    .map(|meeting| (job, meeting.account_id))
                            })
                        };
                        if let Ok((job, account_id)) = recovered {
                            supervisor
                                .execute_recovered_completed(account_id, job)
                                .await;
                        } else {
                            supervisor.settle_job_execution(&job_id).await;
                        }
                        return;
                    }
                    MeetingTurnObservation::Interrupted => {
                        supervisor.set_controlled_turn(&job_id, None).await;
                        let recovered = {
                            let service = supervisor.inner.service.lock().await;
                            service.job(&job_id).and_then(|job| {
                                service
                                    .meeting_for_job(&job_id)
                                    .map(|meeting| (job, meeting.account_id))
                            })
                        };
                        let settled = match recovered {
                            Ok((job, account_id)) => supervisor
                                .finish_requested_termination(&account_id, &job)
                                .await
                                .unwrap_or(false),
                            Err(_) => false,
                        };
                        if !settled
                            && supervisor
                                .inner
                                .service
                                .lock()
                                .await
                                .interrupt_job(&job_id, "runtime_interrupted", now_ms())
                                .is_ok()
                        {
                            supervisor.publish(&meeting_id);
                        }
                        supervisor.settle_job_execution(&job_id).await;
                        return;
                    }
                    MeetingTurnObservation::Failed => {
                        supervisor.set_controlled_turn(&job_id, None).await;
                        if supervisor
                            .inner
                            .service
                            .lock()
                            .await
                            .finish_job(&job_id, JobState::Failed, Some("turn_failed"), now_ms())
                            .is_ok()
                        {
                            supervisor.publish(&meeting_id);
                        }
                        supervisor.settle_job_execution(&job_id).await;
                        return;
                    }
                    MeetingTurnObservation::WaitingForUser => {}
                }
                let transitioned = {
                    let mut service = supervisor.inner.service.lock().await;
                    match service.job(&job_id).map(|job| job.state) {
                        Ok(JobState::Running) => service.wait_for_user(&job_id, now_ms()).is_ok(),
                        Ok(JobState::WaitingForUser) => false,
                        _ => return,
                    }
                };
                if transitioned {
                    supervisor.publish(&meeting_id);
                }
                if supervisor
                    .inner
                    .conversation
                    .wait_for_interaction_resolution(thread_id.clone(), turn_id.clone())
                    .await
                    .is_err()
                {
                    return;
                }
                if supervisor
                    .inner
                    .service
                    .lock()
                    .await
                    .resume_waiting_job(&job_id, now_ms())
                    .is_err()
                {
                    return;
                }
                supervisor.publish(&meeting_id);
            }
        })
        .await
    }

    pub(super) async fn wait_for_turn_observation(
        &self,
        job_id: &JobId,
        thread_id: &str,
        turn_id: &str,
    ) -> Option<MeetingTurnObservation> {
        loop {
            match self
                .inner
                .conversation
                .observe_turn(thread_id.to_owned(), turn_id.to_owned())
                .await
            {
                Ok(observation) => return Some(observation),
                Err(_) => {
                    let active = self
                        .inner
                        .service
                        .lock()
                        .await
                        .job(job_id)
                        .is_ok_and(|job| {
                            matches!(job.state, JobState::Running | JobState::WaitingForUser)
                        });
                    if !active {
                        return None;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
            }
        }
    }

    pub(super) async fn fail_started_job(&self, job_id: &JobId, error: GenerationError) {
        let context = {
            let service = self.inner.service.lock().await;
            service.job(job_id).ok().map(|job| {
                let turn_id = service
                    .job_turns(job_id)
                    .ok()
                    .and_then(|turns| turns.last().map(|turn| turn.turn_id.clone()));
                let account_id = service
                    .meeting_for_job(job_id)
                    .ok()
                    .map(|meeting| meeting.account_id);
                (job, turn_id, account_id)
            })
        };
        if let Some((job, turn_id, _)) = &context {
            tracing::warn!(
                meeting_id = job.meeting_id.as_str(),
                job_id = job.job_id.as_str(),
                stage = ?job.stage,
                turn_id = turn_id.as_deref().unwrap_or(""),
                internal_error = ?error,
                external_error_code = error.code(),
                "meeting job failed",
            );
        }
        let finished = self.inner.service.lock().await.finish_job(
            job_id,
            JobState::Failed,
            Some(error.code()),
            now_ms(),
        );
        if finished.is_ok()
            && let Some((job, _, Some(account_id))) = context
            && let Err(cleanup_error) = self.cleanup_job_workspace(&account_id, &job).await
        {
            tracing::warn!(
                meeting_id = job.meeting_id.as_str(),
                job_id = job.job_id.as_str(),
                internal_error = ?cleanup_error,
                "meeting failed job workspace cleanup failed",
            );
        }
    }

    pub(super) async fn cleanup_job_workspace(
        &self,
        account_id: &str,
        job: &JobRecord,
    ) -> Result<(), MeetingJobError> {
        let workspace = {
            let service = self.inner.service.lock().await;
            service
                .detail(account_id, &job.meeting_id)?
                .meeting
                .workspace_path
                .ok_or(MeetingError::InvalidRecord)?
        };
        let store_root = std::fs::canonicalize(self.inner.workspace_store.root())?;
        let workspace_root = std::fs::canonicalize(workspace)?;
        if workspace_root == store_root || !workspace_root.starts_with(&store_root) {
            return Err(MeetingError::InvalidRecord.into());
        }
        let job_root = workspace_root.join(job.goal.workspace_relative_path());
        if !job_root.exists() {
            return Ok(());
        }
        let metadata = std::fs::symlink_metadata(&job_root)?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(MeetingError::InvalidRecord.into());
        }
        let job_root = std::fs::canonicalize(job_root)?;
        if job_root == workspace_root || !job_root.starts_with(&workspace_root) {
            return Err(MeetingError::InvalidRecord.into());
        }
        std::fs::remove_dir_all(job_root)?;
        Ok(())
    }

    pub(super) fn publish(&self, meeting_id: &MeetingId) {
        if let Some(api_state) = &self.inner.api_state {
            api_state.publish_event(
                "meeting.updated",
                serde_json::json!({"meetingId": meeting_id.as_str()}),
            );
        }
    }

    pub(super) async fn execution_control(&self, job_id: &JobId) -> Arc<JobExecutionControl> {
        let mut executions = self.inner.executions.lock().await;
        executions
            .entry(job_id.clone())
            .or_insert_with(JobExecutionControl::new)
            .clone()
    }

    pub(super) async fn set_controlled_turn(&self, job_id: &JobId, turn_id: Option<String>) {
        self.execution_control(job_id)
            .await
            .set_current_turn(turn_id);
    }

    pub(super) async fn subscribe_job_termination(
        &self,
        job_id: &JobId,
    ) -> watch::Receiver<Option<JobTerminationIntent>> {
        self.execution_control(job_id).await.subscribe_termination()
    }

    pub(super) async fn finish_requested_termination(
        &self,
        account_id: &str,
        job: &JobRecord,
    ) -> Result<bool, GenerationError> {
        let Some(intent) = self
            .execution_control(&job.job_id)
            .await
            .termination()
            .await
        else {
            return Ok(false);
        };
        let terminal = match intent {
            JobTerminationIntent::Stop => self
                .inner
                .service
                .lock()
                .await
                .stop_job(&job.job_id, now_ms())?,
            JobTerminationIntent::Abandon => self
                .inner
                .service
                .lock()
                .await
                .abandon_job(&job.job_id, now_ms())?,
        };
        if intent == JobTerminationIntent::Abandon
            && let Err(error) = self.cleanup_job_workspace(account_id, &terminal).await
        {
            tracing::warn!(
                meeting_id = job.meeting_id.as_str(),
                job_id = job.job_id.as_str(),
                internal_error = ?error,
                "meeting abandoned job workspace cleanup failed",
            );
        }
        self.publish(&job.meeting_id);
        Ok(true)
    }

    pub(super) async fn settle_job_execution(&self, job_id: &JobId) {
        let control = self.inner.executions.lock().await.get(job_id).cloned();
        let Some(control) = control else {
            return;
        };
        let Ok(job) = self.inner.service.lock().await.job(job_id) else {
            return;
        };
        control.settle(job);
        let mut executions = self.inner.executions.lock().await;
        if executions
            .get(job_id)
            .is_some_and(|current| Arc::ptr_eq(current, &control))
        {
            executions.remove(job_id);
        }
    }
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum ResumeReason {
    Interrupted,
    UserContent,
}

fn validate_resume(
    active: &JobRecord,
    job_id: &JobId,
    has_turns: bool,
    reason: ResumeReason,
) -> Result<(), MeetingError> {
    if active.job_id != *job_id {
        return Err(MeetingError::NotFound);
    }
    if reason == ResumeReason::UserContent && active.state == JobState::Interrupted && !has_turns {
        return Err(MeetingError::InvalidTransition);
    }
    match (reason, active.state) {
        (ResumeReason::Interrupted | ResumeReason::UserContent, JobState::Interrupted) => Ok(()),
        _ => Err(MeetingError::InvalidTransition),
    }
}

pub(super) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| {
            i64::try_from(duration.as_millis()).unwrap_or(i64::MAX)
        })
}

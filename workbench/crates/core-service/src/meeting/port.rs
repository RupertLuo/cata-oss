use std::future::Future;
use std::panic::AssertUnwindSafe;
use std::path::Path;
use std::sync::Arc;

use catalyst_local_api::{
    MeetingAccountScope, MeetingCommand, MeetingDetailResource, MeetingImportRequest,
    MeetingKindResource, MeetingLifecycleAction, MeetingListQuery, MeetingListResource,
    MeetingLiveAction, MeetingLiveStartRequest, MeetingLiveTranscriptPageResource,
    MeetingLiveTranscriptQuery, MeetingLiveTranscriptSegmentResource, MeetingPort,
    MeetingPortError, MeetingPortFuture, MeetingSourceMediaTypeResource, MeetingSourceRoleResource,
    MeetingSourcesRequest, MeetingTranscriptionPort, MeetingTranscriptionResource,
    MeetingTranscriptionSource, MeetingTranscriptionStartRequest, MeetingTranscriptionState,
};
use catalyst_meeting::{
    ImportSource, LiveSessionRecord, LiveState, MeetingError, MeetingId, MeetingKind,
    MeetingService, MeetingTitle, SegmentId, SourceAssignment, SourceId, SourceMediaType,
    SourceRole,
};
use chrono::Local;
use futures_util::FutureExt;
use tokio::sync::{Mutex, oneshot};
use tokio::task::JoinHandle;

use super::projection::{
    map_detail, map_minute_kind_from_resource, map_summary, reasoning_effort_name,
};
use crate::telemetry::{ProductTelemetryEvent, TelemetryPort};

use super::{
    MeetingCommandGate, MeetingCommandGuard, MeetingJobError, MeetingJobSupervisor,
    MeetingRuntimeError, MeetingTranscriptionCoordinator, StartAiEditMeetingJob,
    StartInitialMeetingJob, TranscriptionOwner,
};

#[derive(Clone, Debug)]
pub(super) enum LiveFinalizeFailure {
    SealTimeout,
    RecordingUnavailable,
    RecordingArchive,
    Transcription {
        code: String,
        occurred_at_ms: Option<i64>,
    },
}

pub(super) struct LiveLanding {
    pub(super) detail: MeetingDetailResource,
}

impl LiveFinalizeFailure {
    fn code(&self) -> &str {
        match self {
            Self::SealTimeout => "live_seal_timeout",
            Self::RecordingUnavailable => "live_recording_unavailable",
            Self::RecordingArchive => "live_recording_archive_failed",
            Self::Transcription { code, .. } => code,
        }
    }

    fn occurred_at_ms(&self) -> Option<i64> {
        match self {
            Self::Transcription { occurred_at_ms, .. } => *occurred_at_ms,
            _ => None,
        }
    }
}

#[derive(Clone)]
pub struct LocalBackendMeetingPort {
    pub(super) inner: Arc<LocalBackendMeetingPortInner>,
}

pub(super) struct LocalBackendMeetingPortInner {
    pub(super) service: Arc<Mutex<MeetingService>>,
    pub(super) transcription: Option<Arc<MeetingTranscriptionCoordinator>>,
    pub(super) jobs: Option<MeetingJobSupervisor>,
    command_gate: MeetingCommandGate,
    live_service_tasks: Mutex<LiveServiceTaskRegistry>,
    pub(super) telemetry: Option<Arc<dyn TelemetryPort>>,
}

#[derive(Default)]
struct LiveServiceTaskRegistry {
    closed: bool,
    tasks: Vec<JoinHandle<()>>,
}

impl LocalBackendMeetingPort {
    pub fn open(
        root: impl AsRef<Path>,
        transcription: Arc<dyn MeetingTranscriptionPort>,
    ) -> Result<Self, MeetingRuntimeError> {
        Self::open_optional(root, Some(transcription))
    }

    pub fn open_optional(
        root: impl AsRef<Path>,
        transcription: Option<Arc<dyn MeetingTranscriptionPort>>,
    ) -> Result<Self, MeetingRuntimeError> {
        let service = Arc::new(Mutex::new(MeetingService::open(root)?));
        let transcription =
            transcription.map(|port| Arc::new(MeetingTranscriptionCoordinator::new(port)));
        Ok(Self::from_parts(service, transcription, None))
    }

    pub(super) fn from_parts(
        service: Arc<Mutex<MeetingService>>,
        transcription: Option<Arc<MeetingTranscriptionCoordinator>>,
        jobs: Option<MeetingJobSupervisor>,
    ) -> Self {
        Self {
            inner: Arc::new(LocalBackendMeetingPortInner {
                service,
                transcription,
                jobs,
                command_gate: MeetingCommandGate::default(),
                live_service_tasks: Mutex::new(LiveServiceTaskRegistry::default()),
                telemetry: None,
            }),
        }
    }

    pub fn with_telemetry(mut self, telemetry: Arc<dyn TelemetryPort>) -> Self {
        Arc::get_mut(&mut self.inner)
            .expect("meeting port must be uniquely configured")
            .telemetry = Some(telemetry);
        self
    }

    pub async fn recover(&self) -> Result<(), MeetingRuntimeError> {
        self.recover_publications().await?;
        self.recover_live_objects().await?;
        self.recover_sources().await
    }

    pub(super) async fn recover_publications(&self) -> Result<(), MeetingRuntimeError> {
        let issues = self.inner.service.lock().await.recover_publications()?;
        for (meeting_id, error) in issues {
            tracing::warn!(
                meeting_id = meeting_id.as_str(),
                internal_error = ?error,
                "meeting publication recovery isolated an invalid meeting",
            );
        }
        Ok(())
    }

    pub(super) async fn recover_live_objects(&self) -> Result<(), MeetingRuntimeError> {
        super::live_recovery::recover(self).await
    }

    pub(super) async fn recover_sources(&self) -> Result<(), MeetingRuntimeError> {
        self.inner.service.lock().await.recover_source_files()?;
        Ok(())
    }

    pub async fn shutdown(&self) {
        self.drain_live_service_tasks().await;
        super::live_recovery::shutdown(self).await;
    }

    async fn spawn_live_service_task<F>(
        &self,
        operation: F,
    ) -> oneshot::Receiver<Result<MeetingDetailResource, MeetingPortError>>
    where
        F: Future<Output = Result<MeetingDetailResource, MeetingPortError>> + Send + 'static,
    {
        let (sender, receiver) = oneshot::channel();
        let mut registry = self.inner.live_service_tasks.lock().await;
        registry.tasks.retain(|task| !task.is_finished());
        if registry.closed {
            let _ = sender.send(Err(MeetingPortError::unavailable()));
            return receiver;
        }
        let task = tokio::spawn(async move {
            let _ = sender.send(operation.await);
        });
        registry.tasks.push(task);
        receiver
    }

    async fn spawn_detached_live_service_task<F>(
        &self,
        operation: F,
    ) -> Result<(), MeetingPortError>
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let mut registry = self.inner.live_service_tasks.lock().await;
        registry.tasks.retain(|task| !task.is_finished());
        if registry.closed {
            return Err(MeetingPortError::unavailable());
        }
        registry.tasks.push(tokio::spawn(operation));
        Ok(())
    }

    async fn drain_live_service_tasks(&self) {
        let tasks = {
            let mut registry = self.inner.live_service_tasks.lock().await;
            registry.closed = true;
            std::mem::take(&mut registry.tasks)
        };
        for task in tasks {
            let _ = task.await;
        }
    }

    async fn start_live(
        &self,
        account_id: String,
        request: MeetingLiveStartRequest,
    ) -> Result<MeetingDetailResource, MeetingPortError> {
        let kind = match request.kind {
            MeetingKindResource::OfflineLive => MeetingKind::OfflineLive,
            MeetingKindResource::OnlineLive => MeetingKind::OnlineLive,
            MeetingKindResource::Imported => return Err(MeetingPortError::invalid_request()),
        };
        let source = match kind {
            MeetingKind::OfflineLive => MeetingTranscriptionSource::OfflineLive,
            MeetingKind::OnlineLive => MeetingTranscriptionSource::OnlineLive,
            MeetingKind::Imported => return Err(MeetingPortError::invalid_request()),
        };
        let now = Local::now();
        let timestamp = now.timestamp_millis();
        let title = MeetingTitle::new(live_title(&now, request.title.as_deref()))
            .map_err(|_| MeetingPortError::invalid_request())?;
        let created = {
            let mut service = self.inner.service.lock().await;
            service
                .create_live(&account_id, title, kind, timestamp)
                .map_err(map_domain_error)?
        };
        let meeting_id = created.meeting.meeting_id.clone();
        let Some(transcription) = &self.inner.transcription else {
            self.rollback_start(&account_id, &meeting_id, timestamp)
                .await;
            return Err(MeetingPortError::unavailable());
        };
        let started = transcription
            .start_live(
                meeting_id.clone(),
                MeetingTranscriptionStartRequest {
                    source,
                    input_path: None,
                },
            )
            .await;
        let started = match started {
            Ok(resource) => resource,
            Err(error) => {
                if matches!(
                    error,
                    super::MeetingTranscriptionOwnerError::Busy
                        | super::MeetingTranscriptionOwnerError::NotOwner
                ) {
                    self.rollback_start(&account_id, &meeting_id, timestamp)
                        .await;
                    return Err(super::map_transcription_owner_error(error));
                }
                let status = transcription
                    .status()
                    .await
                    .unwrap_or_else(|_| MeetingTranscriptionResource::idle());
                if status.session_id.is_none()
                    || matches!(
                        status.state,
                        MeetingTranscriptionState::Idle
                            | MeetingTranscriptionState::Failed
                            | MeetingTranscriptionState::Aborted
                    )
                {
                    self.rollback_start(&account_id, &meeting_id, timestamp)
                        .await;
                } else if let Some(session_id) = status.session_id.clone() {
                    let _ = self
                        .record_started_session(
                            &account_id,
                            &meeting_id,
                            kind,
                            session_id,
                            map_live_state(status.state).unwrap_or(LiveState::Interrupted),
                            timestamp,
                        )
                        .await;
                }
                if let Some(error_code) = status.error_code.as_deref() {
                    match error_code {
                        "meeting_screen_recording_permission_required" => {
                            return Err(MeetingPortError::screen_recording_permission_required());
                        }
                        "meeting_funasr_start_timeout" => {
                            return Err(MeetingPortError::funasr_start_timeout());
                        }
                        "meeting_funasr_start_failed" => {
                            return Err(MeetingPortError::funasr_start_failed());
                        }
                        _ => {}
                    }
                }
                return Err(super::map_transcription_owner_error(error));
            }
        };
        let session_id = started
            .session_id
            .clone()
            .ok_or_else(MeetingPortError::failed)?;
        let detail = self
            .record_started_session(
                &account_id,
                &meeting_id,
                kind,
                session_id,
                map_live_state(started.state).unwrap_or(LiveState::Starting),
                timestamp,
            )
            .await?;
        if let Some(telemetry) = &self.inner.telemetry {
            let telemetry = Arc::clone(telemetry);
            let event = ProductTelemetryEvent::typed(
                crate::telemetry::TelemetryModule::Meeting,
                crate::telemetry::TelemetryAction::RecordStarted,
                format!("meeting-record-started:{}", meeting_id.as_str()),
                true,
                None,
                None,
            );
            tokio::spawn(async move {
                telemetry.record(event).await;
            });
        }
        Ok(detail)
    }

    async fn rollback_start(&self, account_id: &str, meeting_id: &MeetingId, now_ms: i64) {
        let _ = self
            .inner
            .service
            .lock()
            .await
            .rollback_live_start(account_id, meeting_id, now_ms);
    }

    async fn record_started_session(
        &self,
        account_id: &str,
        meeting_id: &MeetingId,
        kind: MeetingKind,
        session_id: String,
        state: LiveState,
        started_at_ms: i64,
    ) -> Result<MeetingDetailResource, MeetingPortError> {
        let mut service = self.inner.service.lock().await;
        let detail = service
            .record_live_session(
                account_id,
                LiveSessionRecord {
                    meeting_id: meeting_id.clone(),
                    session_id,
                    mode: kind,
                    state,
                    started_at_ms,
                    ended_at_ms: None,
                    interruption_reason: None,
                    draft_transcript_state: catalyst_meeting::DraftTranscriptState::Pending,
                    draft_transcript_error: None,
                },
            )
            .map_err(map_domain_error)?;
        map_detail(&service, detail).map_err(map_domain_error)
    }

    async fn live_control(
        &self,
        account_id: String,
        meeting_id: MeetingId,
        action: MeetingLiveAction,
        mut command_guard: Option<MeetingCommandGuard>,
    ) -> Result<MeetingDetailResource, MeetingPortError> {
        let live = {
            let service = self.inner.service.lock().await;
            let detail = service
                .detail(&account_id, &meeting_id)
                .map_err(map_domain_error)?;
            detail
                .live_session
                .ok_or_else(MeetingPortError::invalid_request)?
        };
        let transcription = self
            .inner
            .transcription
            .as_ref()
            .ok_or_else(MeetingPortError::unavailable)?;
        let owner = TranscriptionOwner::Live {
            meeting_id: meeting_id.clone(),
            session_id: live.session_id.clone(),
        };
        if action == MeetingLiveAction::Resume && live.state == LiveState::Interrupted {
            let continuing_port = self.clone();
            let failure_port = self.clone();
            let failure_account_id = account_id.clone();
            let failure_meeting_id = meeting_id.clone();
            let session_id = live.session_id.clone();
            // Keep both the meeting command lease and the recovered capture transition alive if
            // the API caller disconnects while FunASR is starting the continued process.
            let continuation = self
                .spawn_live_service_task(async move {
                    let _command_guard = command_guard;
                    match AssertUnwindSafe(continuing_port.continue_interrupted_live_control(
                        account_id.clone(),
                        meeting_id.clone(),
                        session_id,
                        owner,
                    ))
                    .catch_unwind()
                    .await
                    {
                        Ok(result) => result,
                        Err(_) => {
                            continuing_port
                                .mark_live_failure(
                                    &account_id,
                                    &meeting_id,
                                    LiveFinalizeFailure::RecordingUnavailable,
                                )
                                .await;
                            Err(MeetingPortError::failed())
                        }
                    }
                })
                .await;
            return match continuation.await {
                Ok(result) => result,
                Err(_) => {
                    failure_port
                        .mark_live_failure(
                            &failure_account_id,
                            &failure_meeting_id,
                            LiveFinalizeFailure::RecordingUnavailable,
                        )
                        .await;
                    Err(MeetingPortError::failed())
                }
            };
        }
        if action == MeetingLiveAction::Stop {
            let interrupted = if live.state == LiveState::Interrupted {
                true
            } else {
                let low_level = transcription
                    .status_owned(&owner)
                    .await
                    .map_err(super::map_transcription_owner_error)?;
                matches!(
                    low_level.state,
                    MeetingTranscriptionState::Failed | MeetingTranscriptionState::Aborted
                )
            };
            let finalizing_detail = {
                let mut service = self.inner.service.lock().await;
                let detail = service
                    .begin_live_finalization(&account_id, &meeting_id, now_ms())
                    .map_err(map_domain_error)?;
                map_detail(&service, detail).map_err(map_domain_error)?
            };
            drop(command_guard.take());
            if let Some(telemetry) = &self.inner.telemetry {
                let telemetry = Arc::clone(telemetry);
                let event = ProductTelemetryEvent::typed(
                    crate::telemetry::TelemetryModule::Meeting,
                    crate::telemetry::TelemetryAction::RecordStopped,
                    format!("meeting-record-stopped:{}", meeting_id.as_str()),
                    true,
                    None,
                    None,
                );
                tokio::spawn(async move {
                    telemetry.record(event).await;
                });
            }

            let finalizing_port = self.clone();
            let publication_port = self.clone();
            let task_account_id = account_id.clone();
            let task_meeting_id = meeting_id.clone();
            let session_id = live.session_id.clone();
            // The service owns finalization and formal publication. Cancelling the API request
            // only leaves this task running; the recording still lands and releases ownership.
            if let Err(error) = self
                .spawn_detached_live_service_task(async move {
                    if AssertUnwindSafe(finalizing_port.finish_live_control(
                        task_account_id.clone(),
                        task_meeting_id.clone(),
                        session_id,
                        owner,
                        interrupted,
                    ))
                    .catch_unwind()
                    .await
                    .is_err()
                    {
                        finalizing_port
                            .mark_live_finalization_failure(
                                &task_account_id,
                                &task_meeting_id,
                                LiveFinalizeFailure::RecordingUnavailable,
                            )
                            .await;
                    }

                    if let Some(jobs) = &publication_port.inner.jobs {
                        jobs.publish(&task_meeting_id);
                    }
                })
                .await
            {
                self.mark_live_finalization_failure(
                    &account_id,
                    &meeting_id,
                    LiveFinalizeFailure::RecordingUnavailable,
                )
                .await;
                return Err(error);
            }
            return Ok(finalizing_detail);
        }
        let resource_result = match action {
            MeetingLiveAction::Pause => transcription.pause_live(&owner).await,
            MeetingLiveAction::Resume => transcription.resume_live(&owner).await,
            MeetingLiveAction::Stop => unreachable!("stop is service-owned above"),
        };
        let resource = match resource_result {
            Ok(resource) => resource,
            Err(error) => return Err(super::map_transcription_owner_error(error)),
        };
        if resource.session_id.as_deref() != Some(live.session_id.as_str()) {
            return Err(MeetingPortError::conflict());
        }
        match action {
            MeetingLiveAction::Pause | MeetingLiveAction::Resume => {
                let state = map_live_state(resource.state).ok_or_else(MeetingPortError::failed)?;
                let mut service = self.inner.service.lock().await;
                let detail = if live.state == LiveState::Interrupted
                    && action == MeetingLiveAction::Resume
                    && state == LiveState::Recording
                {
                    service.resume_live_capture(&account_id, &meeting_id, now_ms())
                } else {
                    service.update_live_state(&account_id, &meeting_id, state, None, now_ms())
                }
                .map_err(map_domain_error)?;
                map_detail(&service, detail).map_err(map_domain_error)
            }
            MeetingLiveAction::Stop => unreachable!("stop is service-owned above"),
        }
    }

    async fn continue_interrupted_live_control(
        &self,
        account_id: String,
        meeting_id: MeetingId,
        session_id: String,
        owner: TranscriptionOwner,
    ) -> Result<MeetingDetailResource, MeetingPortError> {
        let resource = super::live_continuation::continue_interrupted(self, owner)
            .await
            .map_err(super::map_transcription_owner_error)?;
        if resource.session_id.as_deref() != Some(session_id.as_str()) {
            return Err(MeetingPortError::conflict());
        }
        let state = map_live_state(resource.state).ok_or_else(MeetingPortError::failed)?;
        if state != LiveState::Recording {
            return Err(MeetingPortError::conflict());
        }
        let mut service = self.inner.service.lock().await;
        let detail = service
            .resume_live_capture(&account_id, &meeting_id, now_ms())
            .map_err(map_domain_error)?;
        map_detail(&service, detail).map_err(map_domain_error)
    }

    async fn finish_live_control(
        &self,
        account_id: String,
        meeting_id: MeetingId,
        session_id: String,
        owner: TranscriptionOwner,
        interrupted: bool,
    ) -> Result<MeetingDetailResource, MeetingPortError> {
        let transcription = self
            .inner
            .transcription
            .as_ref()
            .ok_or_else(MeetingPortError::unavailable)?;
        let resource_result = if interrupted {
            super::live_continuation::finalize_interrupted(self, owner.clone()).await
        } else {
            match transcription.seal_live(&owner).await {
                Ok(resource) => Ok(resource),
                Err(seal_error) => {
                    let failed_during_seal =
                        transcription
                            .status_owned(&owner)
                            .await
                            .is_ok_and(|resource| {
                                matches!(
                                    resource.state,
                                    MeetingTranscriptionState::Failed
                                        | MeetingTranscriptionState::Aborted
                                )
                            });
                    if failed_during_seal {
                        super::live_continuation::finalize_interrupted(self, owner.clone()).await
                    } else {
                        Err(seal_error)
                    }
                }
            }
        };
        let resource = match resource_result {
            Ok(resource) => resource,
            Err(error) => {
                let failure = super::live_continuation::finalization_failure(
                    self,
                    &meeting_id,
                    &session_id,
                    LiveFinalizeFailure::RecordingUnavailable,
                )
                .await;
                self.mark_live_finalization_failure(&account_id, &meeting_id, failure)
                    .await;
                return Err(super::map_transcription_owner_error(error));
            }
        };
        if resource.session_id.as_deref() != Some(session_id.as_str()) {
            self.mark_live_finalization_failure(
                &account_id,
                &meeting_id,
                LiveFinalizeFailure::RecordingUnavailable,
            )
            .await;
            return Err(MeetingPortError::conflict());
        }
        let completed = match super::live_continuation::await_live_recording(
            transcription.as_ref(),
            &owner,
            resource,
        )
        .await
        {
            Ok(completed) => completed,
            Err(failure) => {
                self.mark_live_finalization_failure(&account_id, &meeting_id, failure)
                    .await;
                return Err(MeetingPortError::failed());
            }
        };
        match self
            .land_live_recordings(&account_id, &meeting_id, &completed)
            .await
        {
            Ok(landing) => Ok(landing.detail),
            Err(failure) => {
                self.mark_live_finalization_failure(&account_id, &meeting_id, failure)
                    .await;
                Err(MeetingPortError::failed())
            }
        }
    }

    async fn retry_live_save(
        &self,
        account_id: String,
        meeting_id: MeetingId,
        command_guard: Option<MeetingCommandGuard>,
    ) -> Result<MeetingDetailResource, MeetingPortError> {
        let retrying_port = self.clone();
        let failure_port = self.clone();
        let failure_account_id = account_id.clone();
        let failure_meeting_id = meeting_id.clone();
        let retry = self
            .spawn_live_service_task(async move {
                match AssertUnwindSafe(retrying_port.retry_live_save_control(
                    account_id.clone(),
                    meeting_id.clone(),
                    command_guard,
                ))
                .catch_unwind()
                .await
                {
                    Ok(result) => result,
                    Err(_) => {
                        retrying_port
                            .mark_live_finalization_failure(
                                &account_id,
                                &meeting_id,
                                LiveFinalizeFailure::RecordingUnavailable,
                            )
                            .await;
                        Err(MeetingPortError::failed())
                    }
                }
            })
            .await;
        match retry.await {
            Ok(result) => result,
            Err(_) => {
                failure_port
                    .mark_live_finalization_failure(
                        &failure_account_id,
                        &failure_meeting_id,
                        LiveFinalizeFailure::RecordingUnavailable,
                    )
                    .await;
                Err(MeetingPortError::failed())
            }
        }
    }

    async fn retry_live_save_control(
        &self,
        account_id: String,
        meeting_id: MeetingId,
        command_guard: Option<MeetingCommandGuard>,
    ) -> Result<MeetingDetailResource, MeetingPortError> {
        let expected_session = {
            let mut service = self.inner.service.lock().await;
            let detail = service
                .retry_live_save(&account_id, &meeting_id, now_ms())
                .map_err(map_domain_error)?;
            detail
                .live_session
                .ok_or_else(MeetingPortError::conflict)?
                .session_id
        };
        drop(command_guard);
        let completed = match super::live_continuation::completed_live_resource(
            self,
            &meeting_id,
            &expected_session,
        )
        .await
        {
            Ok(completed) => completed,
            Err(failure) => {
                self.mark_live_finalization_failure(&account_id, &meeting_id, failure)
                    .await;
                return Err(MeetingPortError::conflict());
            }
        };
        match self
            .land_live_recordings(&account_id, &meeting_id, &completed)
            .await
        {
            Ok(landing) => Ok(landing.detail),
            Err(failure) => {
                self.mark_live_finalization_failure(&account_id, &meeting_id, failure)
                    .await;
                Err(MeetingPortError::failed())
            }
        }
    }

    pub(super) async fn land_live_recordings(
        &self,
        account_id: &str,
        meeting_id: &MeetingId,
        resource: &MeetingTranscriptionResource,
    ) -> Result<LiveLanding, LiveFinalizeFailure> {
        super::live_publication::land_live_recordings(self, account_id, meeting_id, resource).await
    }

    pub(super) async fn mark_live_failure(
        &self,
        account_id: &str,
        meeting_id: &MeetingId,
        failure: LiveFinalizeFailure,
    ) {
        let occurred_at_ms = failure.occurred_at_ms().unwrap_or_else(now_ms);
        let _ = self.inner.service.lock().await.update_live_state(
            account_id,
            meeting_id,
            LiveState::Interrupted,
            Some(failure.code()),
            occurred_at_ms,
        );
    }

    pub(super) async fn mark_live_finalization_failure(
        &self,
        account_id: &str,
        meeting_id: &MeetingId,
        failure: LiveFinalizeFailure,
    ) {
        let occurred_at_ms = failure.occurred_at_ms().unwrap_or_else(now_ms);
        let session_id = self
            .inner
            .service
            .lock()
            .await
            .update_live_state(
                account_id,
                meeting_id,
                LiveState::Finalizing,
                Some(failure.code()),
                occurred_at_ms,
            )
            .ok()
            .and_then(|detail| detail.live_session.map(|live| live.session_id));
        let (Some(transcription), Some(session_id)) = (&self.inner.transcription, session_id)
        else {
            return;
        };
        let owner = TranscriptionOwner::Live {
            meeting_id: meeting_id.clone(),
            session_id,
        };
        match transcription.status_owned(&owner).await {
            Ok(resource)
                if matches!(
                    resource.state,
                    MeetingTranscriptionState::Starting
                        | MeetingTranscriptionState::Recording
                        | MeetingTranscriptionState::Paused
                ) =>
            {
                let _ = transcription.interrupt_live_owned(&owner).await;
            }
            Ok(resource) if resource.state == MeetingTranscriptionState::Transcribing => {
                let _ = transcription.abort(&owner).await;
            }
            _ => {}
        }
        if transcription
            .status_owned(&owner)
            .await
            .is_ok_and(|resource| {
                matches!(
                    resource.state,
                    MeetingTranscriptionState::Idle
                        | MeetingTranscriptionState::Completed
                        | MeetingTranscriptionState::Failed
                        | MeetingTranscriptionState::Aborted
                )
            })
        {
            let _ = transcription.release(&owner).await;
        }
    }

    async fn command_inner(
        &self,
        account_id: String,
        command: MeetingCommand,
    ) -> Result<MeetingDetailResource, MeetingPortError> {
        let command_context = super::command_policy::command_policy_target(&command)?;
        let mut command_guard = match &command_context {
            Some((meeting_id, _)) => Some(self.inner.command_gate.enter(meeting_id).await),
            None => None,
        };
        if let Some((meeting_id, Some(action))) = &command_context {
            let service = self.inner.service.lock().await;
            let facts = super::PolicyFacts::from_service(&service, &account_id, meeting_id)
                .map_err(map_domain_error)?;
            super::evaluate_policy(&facts)
                .require(*action)
                .map_err(|_| MeetingPortError::conflict())?;
        }
        match command {
            MeetingCommand::Rename {
                meeting_id,
                request,
            } => {
                let meeting_id = parse_id::<MeetingId>(&meeting_id)?;
                let title = MeetingTitle::new(request.title)
                    .map_err(|error| map_domain_error(error.into()))?;
                let mut service = self.inner.service.lock().await;
                let detail = service
                    .rename(&account_id, &meeting_id, title, now_ms())
                    .map_err(map_domain_error)?;
                map_detail(&service, detail).map_err(map_domain_error)
            }
            MeetingCommand::AddSources {
                meeting_id,
                request,
            } => {
                let meeting_id = parse_id::<MeetingId>(&meeting_id)?;
                let sources = request
                    .sources
                    .into_iter()
                    .map(|source| ImportSource {
                        path: source.path.into(),
                        original_name: source.original_name,
                    })
                    .collect();
                let mut service = self.inner.service.lock().await;
                let detail = service
                    .add_sources(&account_id, &meeting_id, sources, now_ms())
                    .map_err(map_domain_error)?;
                map_detail(&service, detail).map_err(map_domain_error)
            }
            MeetingCommand::RemoveSource {
                meeting_id,
                source_id,
            } => {
                let meeting_id = parse_id::<MeetingId>(&meeting_id)?;
                let source_id = parse_id::<SourceId>(&source_id)?;
                let mut service = self.inner.service.lock().await;
                let detail = service
                    .remove_source(&account_id, &meeting_id, &source_id, now_ms())
                    .map_err(map_domain_error)?;
                map_detail(&service, detail).map_err(map_domain_error)
            }
            MeetingCommand::ConfirmSources {
                meeting_id,
                request,
            } => {
                let meeting_id = parse_id::<MeetingId>(&meeting_id)?;
                let assignments = source_assignments(request)?;
                let mut service = self.inner.service.lock().await;
                let detail = service
                    .confirm_sources(&account_id, &meeting_id, assignments, now_ms())
                    .map_err(map_domain_error)?;
                map_detail(&service, detail).map_err(map_domain_error)
            }
            MeetingCommand::LiveStart { request } => self.start_live(account_id, request).await,
            MeetingCommand::LiveControl { meeting_id, action } => {
                self.live_control(
                    account_id,
                    parse_id::<MeetingId>(&meeting_id)?,
                    action,
                    command_guard.take(),
                )
                .await
            }
            MeetingCommand::LiveRetrySave { meeting_id } => {
                self.retry_live_save(
                    account_id,
                    parse_id::<MeetingId>(&meeting_id)?,
                    command_guard.take(),
                )
                .await
            }
            MeetingCommand::Lifecycle { meeting_id, action } => {
                let meeting_id = parse_id::<MeetingId>(&meeting_id)?;
                if action == MeetingLifecycleAction::Delete {
                    let resource = {
                        let service = self.inner.service.lock().await;
                        let detail = service
                            .detail(&account_id, &meeting_id)
                            .map_err(map_domain_error)?;
                        map_detail(&service, detail).map_err(map_domain_error)?
                    };
                    self.inner
                        .jobs
                        .as_ref()
                        .ok_or_else(MeetingPortError::unavailable)?
                        .permanently_delete(&account_id, &meeting_id)
                        .await
                        .map_err(map_job_error)?;
                    return Ok(resource);
                }
                let mut service = self.inner.service.lock().await;
                let detail = match action {
                    MeetingLifecycleAction::Trash => {
                        service.trash(&account_id, &meeting_id, now_ms())
                    }
                    MeetingLifecycleAction::Restore => {
                        service.restore(&account_id, &meeting_id, now_ms())
                    }
                    MeetingLifecycleAction::Delete => unreachable!(),
                }
                .map_err(map_domain_error)?;
                map_detail(&service, detail).map_err(map_domain_error)
            }
            MeetingCommand::Generate {
                meeting_id,
                request,
            } => {
                let meeting_id = parse_id::<MeetingId>(&meeting_id)?;
                let jobs = self
                    .inner
                    .jobs
                    .as_ref()
                    .ok_or_else(MeetingPortError::unavailable)?;
                jobs.start_initial(
                    &account_id,
                    StartInitialMeetingJob {
                        meeting_id: meeting_id.clone(),
                        outputs: request
                            .outputs
                            .into_iter()
                            .map(map_minute_kind_from_resource)
                            .collect(),
                        prompt: request.prompt,
                        model_id: request.model_id,
                        reasoning_effort: reasoning_effort_name(request.reasoning_effort)
                            .to_owned(),
                    },
                )
                .await
                .map_err(map_job_error)?;
                let service = self.inner.service.lock().await;
                let detail = service
                    .detail(&account_id, &meeting_id)
                    .map_err(map_domain_error)?;
                map_detail(&service, detail).map_err(map_domain_error)
            }
            MeetingCommand::Continue { meeting_id, job_id } => {
                let meeting_id = parse_id::<MeetingId>(&meeting_id)?;
                let job_id = parse_id::<catalyst_meeting::JobId>(&job_id)?;
                let jobs = self
                    .inner
                    .jobs
                    .as_ref()
                    .ok_or_else(MeetingPortError::unavailable)?;
                jobs.continue_job(&account_id, &meeting_id, &job_id)
                    .await
                    .map_err(map_job_error)?;
                let service = self.inner.service.lock().await;
                let detail = service
                    .detail(&account_id, &meeting_id)
                    .map_err(map_domain_error)?;
                map_detail(&service, detail).map_err(map_domain_error)
            }
            MeetingCommand::StopJob { meeting_id, job_id } => {
                let meeting_id = parse_id::<MeetingId>(&meeting_id)?;
                let job_id = parse_id::<catalyst_meeting::JobId>(&job_id)?;
                self.inner
                    .jobs
                    .as_ref()
                    .ok_or_else(MeetingPortError::unavailable)?
                    .stop_job(&account_id, &meeting_id, &job_id)
                    .await
                    .map_err(map_job_error)?;
                self.detail_resource(&account_id, &meeting_id).await
            }
            MeetingCommand::ReplyJob {
                meeting_id,
                job_id,
                request,
            } => {
                let meeting_id = parse_id::<MeetingId>(&meeting_id)?;
                let job_id = parse_id::<catalyst_meeting::JobId>(&job_id)?;
                self.inner
                    .jobs
                    .as_ref()
                    .ok_or_else(MeetingPortError::unavailable)?
                    .reply_job(&account_id, &meeting_id, &job_id, request.response)
                    .await
                    .map_err(map_job_error)?;
                self.detail_resource(&account_id, &meeting_id).await
            }
            MeetingCommand::AbandonJob { meeting_id, job_id } => {
                let meeting_id = parse_id::<MeetingId>(&meeting_id)?;
                let job_id = parse_id::<catalyst_meeting::JobId>(&job_id)?;
                self.inner
                    .jobs
                    .as_ref()
                    .ok_or_else(MeetingPortError::unavailable)?
                    .abandon_job(&account_id, &meeting_id, &job_id)
                    .await
                    .map_err(map_job_error)?;
                self.detail_resource(&account_id, &meeting_id).await
            }
            MeetingCommand::Edit {
                meeting_id,
                version_id,
                request,
            } => {
                let meeting_id = parse_id::<MeetingId>(&meeting_id)?;
                let jobs = self
                    .inner
                    .jobs
                    .as_ref()
                    .ok_or_else(MeetingPortError::unavailable)?;
                jobs.start_ai_edit(
                    &account_id,
                    StartAiEditMeetingJob {
                        meeting_id: meeting_id.clone(),
                        source_version_id: parse_id(&version_id)?,
                        prompt: request.prompt,
                        model_id: request.model_id,
                        reasoning_effort: reasoning_effort_name(request.reasoning_effort)
                            .to_owned(),
                    },
                )
                .await
                .map_err(map_job_error)?;
                let service = self.inner.service.lock().await;
                let detail = service
                    .detail(&account_id, &meeting_id)
                    .map_err(map_domain_error)?;
                map_detail(&service, detail).map_err(map_domain_error)
            }
        }
    }

    async fn detail_resource(
        &self,
        account_id: &str,
        meeting_id: &MeetingId,
    ) -> Result<MeetingDetailResource, MeetingPortError> {
        let service = self.inner.service.lock().await;
        let detail = service
            .detail(account_id, meeting_id)
            .map_err(map_domain_error)?;
        map_detail(&service, detail).map_err(map_domain_error)
    }
}

impl MeetingPort for LocalBackendMeetingPort {
    fn list(
        &self,
        account_id: String,
        query: MeetingListQuery,
    ) -> MeetingPortFuture<MeetingListResource> {
        let port = self.clone();
        Box::pin(async move {
            let service = port.inner.service.lock().await;
            let meetings = service
                .list_meetings(&account_id, query.trash, &query.query)
                .map_err(map_domain_error)?;
            let mut data = Vec::with_capacity(meetings.len());
            for meeting in meetings {
                let detail = service
                    .detail(&account_id, &meeting.meeting_id)
                    .map_err(map_domain_error)?;
                data.push(map_summary(&service, &detail).map_err(map_domain_error)?);
            }
            Ok(MeetingListResource { data })
        })
    }

    fn detail(
        &self,
        account_id: String,
        meeting_id: String,
    ) -> MeetingPortFuture<MeetingDetailResource> {
        let port = self.clone();
        Box::pin(async move {
            let meeting_id = parse_id::<MeetingId>(&meeting_id)?;
            port.detail_resource(&account_id, &meeting_id).await
        })
    }

    fn live_transcript(
        &self,
        scope: MeetingAccountScope,
        meeting_id: String,
        query: MeetingLiveTranscriptQuery,
    ) -> MeetingPortFuture<MeetingLiveTranscriptPageResource> {
        let port = self.clone();
        Box::pin(async move {
            let meeting_id = parse_id::<MeetingId>(&meeting_id)?;
            let service = port.inner.service.lock().await;
            let page = service
                .live_transcript_page(
                    scope.service_instance_id(),
                    scope.account_id(),
                    scope.account_epoch(),
                    &meeting_id,
                    query.cursor.as_deref(),
                    query
                        .limit
                        .unwrap_or(catalyst_meeting::DEFAULT_LIVE_TRANSCRIPT_PAGE_SIZE),
                )
                .map_err(map_domain_error)?;
            Ok(MeetingLiveTranscriptPageResource {
                session_id: page.session_id,
                state: match page.state {
                    catalyst_meeting::DraftTranscriptState::Pending => {
                        catalyst_local_api::MeetingDraftTranscriptStateResource::Pending
                    }
                    catalyst_meeting::DraftTranscriptState::Running => {
                        catalyst_local_api::MeetingDraftTranscriptStateResource::Running
                    }
                    catalyst_meeting::DraftTranscriptState::Completed => {
                        catalyst_local_api::MeetingDraftTranscriptStateResource::Completed
                    }
                    catalyst_meeting::DraftTranscriptState::Failed => {
                        catalyst_local_api::MeetingDraftTranscriptStateResource::Failed
                    }
                },
                data: page
                    .data
                    .into_iter()
                    .map(|segment| MeetingLiveTranscriptSegmentResource {
                        sequence: segment.sequence,
                        start_ms: segment.start_ms,
                        end_ms: segment.end_ms,
                        speaker: segment.speaker,
                        text: segment.text,
                    })
                    .collect(),
                next_cursor: page.next_cursor,
            })
        })
    }

    fn import(
        &self,
        account_id: String,
        request: MeetingImportRequest,
    ) -> MeetingPortFuture<MeetingDetailResource> {
        let port = self.clone();
        Box::pin(async move {
            let now = Local::now();
            let title = MeetingTitle::new(import_title(&now, request.title.as_deref()))
                .map_err(|_| MeetingPortError::invalid_request())?;
            let sources = request
                .sources
                .into_iter()
                .map(|source| ImportSource {
                    path: source.path.into(),
                    original_name: source.original_name,
                })
                .collect();
            let mut service = port.inner.service.lock().await;
            let detail = service
                .import_sources(&account_id, title, sources, now.timestamp_millis())
                .map_err(map_domain_error)?;
            map_detail(&service, detail).map_err(map_domain_error)
        })
    }

    fn command(
        &self,
        account_id: String,
        command: MeetingCommand,
    ) -> MeetingPortFuture<MeetingDetailResource> {
        let port = self.clone();
        Box::pin(async move { port.command_inner(account_id, command).await })
    }
}

fn source_assignments(
    request: MeetingSourcesRequest,
) -> Result<Vec<SourceAssignment>, MeetingPortError> {
    request
        .sources
        .into_iter()
        .map(|source| {
            Ok(SourceAssignment {
                source_id: parse_id(&source.source_id)?,
                segment_id: source.segment_id.as_deref().map(parse_id).transpose()?,
                role: match source.role {
                    MeetingSourceRoleResource::SegmentMaterial => SourceRole::SegmentMaterial,
                    MeetingSourceRoleResource::Supplement => SourceRole::Supplement,
                    MeetingSourceRoleResource::LiveDraftTranscript => {
                        return Err(MeetingPortError::invalid_request());
                    }
                },
                media_type: match source.media_type {
                    MeetingSourceMediaTypeResource::Audio => SourceMediaType::Audio,
                    MeetingSourceMediaTypeResource::Transcript => SourceMediaType::Transcript,
                    MeetingSourceMediaTypeResource::Document => SourceMediaType::Document,
                },
                sort_order: source.sort_order,
            })
        })
        .collect()
}

trait GeneratedId: Sized {
    fn parse_id(value: &str) -> Result<Self, catalyst_meeting::MeetingModelError>;
}

impl GeneratedId for MeetingId {
    fn parse_id(value: &str) -> Result<Self, catalyst_meeting::MeetingModelError> {
        MeetingId::parse(value)
    }
}

impl GeneratedId for catalyst_meeting::SourceId {
    fn parse_id(value: &str) -> Result<Self, catalyst_meeting::MeetingModelError> {
        catalyst_meeting::SourceId::parse(value)
    }
}

impl GeneratedId for SegmentId {
    fn parse_id(value: &str) -> Result<Self, catalyst_meeting::MeetingModelError> {
        SegmentId::parse(value)
    }
}

impl GeneratedId for catalyst_meeting::JobId {
    fn parse_id(value: &str) -> Result<Self, catalyst_meeting::MeetingModelError> {
        catalyst_meeting::JobId::parse(value)
    }
}

impl GeneratedId for catalyst_meeting::VersionId {
    fn parse_id(value: &str) -> Result<Self, catalyst_meeting::MeetingModelError> {
        catalyst_meeting::VersionId::parse(value)
    }
}

fn parse_id<T: GeneratedId>(value: &str) -> Result<T, MeetingPortError> {
    T::parse_id(value).map_err(|_| MeetingPortError::invalid_request())
}

fn timestamp_title(now: &chrono::DateTime<Local>) -> String {
    now.format("%Y%m%d-%H-%M").to_string()
}

fn import_title(now: &chrono::DateTime<Local>, title: Option<&str>) -> String {
    match title.map(str::trim).filter(|value| !value.is_empty()) {
        Some(title) => title.to_owned(),
        None => timestamp_title(now),
    }
}

fn live_title(now: &chrono::DateTime<Local>, title: Option<&str>) -> String {
    let timestamp = timestamp_title(now);
    match title.map(str::trim).filter(|value| !value.is_empty()) {
        Some(title) => format!("{timestamp}-{title}"),
        None => timestamp,
    }
}

pub(super) fn now_ms() -> i64 {
    Local::now().timestamp_millis()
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

fn map_domain_error(error: MeetingError) -> MeetingPortError {
    match error {
        MeetingError::NotFound => MeetingPortError::not_found(),
        MeetingError::ActiveJob
        | MeetingError::ActiveWork
        | MeetingError::ActiveLiveSession
        | MeetingError::ThreadAlreadyBound
        | MeetingError::JobNotContinuable
        | MeetingError::InvalidTransition => MeetingPortError::conflict(),
        MeetingError::InvalidRecord
        | MeetingError::InvalidImport(_)
        | MeetingError::DuplicateImport
        | MeetingError::TooManySources
        | MeetingError::UnsupportedMedia
        | MeetingError::UntrustedCandidate
        | MeetingError::InvalidDocx
        | MeetingError::InvalidTranscript
        | MeetingError::CandidateMismatch
        | MeetingError::Model(_) => MeetingPortError::invalid_request(),
        MeetingError::Migration(_)
        | MeetingError::SchemaTooNew(_)
        | MeetingError::Filesystem(_)
        | MeetingError::Json(_)
        | MeetingError::Sqlite(_) => MeetingPortError::failed(),
    }
}

fn map_job_error(error: MeetingJobError) -> MeetingPortError {
    match error {
        MeetingJobError::Domain(error) => map_domain_error(error),
        MeetingJobError::SourcesUnconfirmed => MeetingPortError::conflict(),
        MeetingJobError::TranscriptionUnavailable => MeetingPortError::unavailable(),
        MeetingJobError::Transcription => MeetingPortError::failed(),
        MeetingJobError::StopUnconfirmed => MeetingPortError::stop_unconfirmed(),
        MeetingJobError::AbandonUnconfirmed => MeetingPortError::abandon_unconfirmed(),
        MeetingJobError::Conversation(_)
        | MeetingJobError::Workspace(_)
        | MeetingJobError::Filesystem(_) => MeetingPortError::failed(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stop_unconfirmed_keeps_its_stable_operation_code() {
        assert_eq!(
            map_job_error(MeetingJobError::StopUnconfirmed),
            MeetingPortError::stop_unconfirmed(),
        );
    }

    #[test]
    fn abandon_unconfirmed_keeps_its_stable_operation_code() {
        assert_eq!(
            map_job_error(MeetingJobError::AbandonUnconfirmed),
            MeetingPortError::abandon_unconfirmed(),
        );
    }
}

#[cfg(test)]
mod title_tests {
    use super::{import_title, live_title, timestamp_title};
    use chrono::{Local, TimeZone};

    fn fixed_time() -> chrono::DateTime<Local> {
        Local
            .with_ymd_and_hms(2026, 8, 3, 9, 7, 0)
            .single()
            .unwrap()
    }

    #[test]
    fn imported_and_live_defaults_share_the_exact_timestamp_title() {
        let now = fixed_time();

        assert_eq!(timestamp_title(&now), "20260803-09-07");
        assert_eq!(import_title(&now, None), "20260803-09-07");
        assert_eq!(import_title(&now, Some("   ")), "20260803-09-07");
        assert_eq!(live_title(&now, None), "20260803-09-07");
    }

    #[test]
    fn custom_import_and_live_title_composition_remain_distinct() {
        let now = fixed_time();

        assert_eq!(import_title(&now, Some("  季度复盘  ")), "季度复盘");
        assert_eq!(
            live_title(&now, Some("  季度复盘  ")),
            "20260803-09-07-季度复盘"
        );
    }
}

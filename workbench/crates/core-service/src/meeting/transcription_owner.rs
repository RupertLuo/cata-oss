use std::panic::AssertUnwindSafe;
use std::path::PathBuf;
use std::sync::Arc;

use catalyst_local_api::{
    MeetingPortError, MeetingTranscriptionContinueRequest, MeetingTranscriptionInspectionResource,
    MeetingTranscriptionPort, MeetingTranscriptionPortError, MeetingTranscriptionPortFuture,
    MeetingTranscriptionResource, MeetingTranscriptionSource, MeetingTranscriptionStartRequest,
    MeetingTranscriptionState,
};
use catalyst_meeting::{JobId, MeetingId, SourceId};
use futures_util::FutureExt;
use thiserror::Error;
use tokio::sync::Mutex;

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TranscriptionOwner {
    Live {
        meeting_id: MeetingId,
        session_id: String,
    },
    Job {
        meeting_id: MeetingId,
        job_id: JobId,
        source_id: SourceId,
    },
}

impl TranscriptionOwner {
    fn matches_job(&self, meeting_id: &MeetingId, job_id: &JobId) -> bool {
        matches!(
            self,
            Self::Job {
                meeting_id: current_meeting_id,
                job_id: current_job_id,
                ..
            } if current_meeting_id == meeting_id && current_job_id == job_id
        )
    }
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum MeetingTranscriptionOwnerError {
    #[error("meeting transcription is already owned")]
    Busy,
    #[error("meeting transcription caller is not the owner")]
    NotOwner,
    #[error("meeting transcription session does not match its owner")]
    SessionMismatch,
    #[error("meeting transcription failed")]
    Transcription,
    #[error("meeting transcript is invalid")]
    InvalidTranscript,
}

#[derive(Clone)]
pub struct MeetingTranscriptionCoordinator {
    port: Arc<dyn MeetingTranscriptionPort>,
    state: Arc<Mutex<OwnerState>>,
}

#[derive(Default)]
enum OwnerState {
    #[default]
    Idle,
    Pending(TranscriptionOwner),
    Owned {
        owner: TranscriptionOwner,
        session_id: String,
    },
}

impl MeetingTranscriptionCoordinator {
    pub fn new(port: Arc<dyn MeetingTranscriptionPort>) -> Self {
        Self {
            port,
            state: Arc::new(Mutex::new(OwnerState::Idle)),
        }
    }

    pub async fn owner(&self) -> Option<TranscriptionOwner> {
        match &*self.state.lock().await {
            OwnerState::Idle => None,
            OwnerState::Pending(owner) | OwnerState::Owned { owner, .. } => Some(owner.clone()),
        }
    }

    pub async fn restore_live(
        &self,
        owner: TranscriptionOwner,
    ) -> Result<(), MeetingTranscriptionOwnerError> {
        let TranscriptionOwner::Live { session_id, .. } = &owner else {
            return Err(MeetingTranscriptionOwnerError::NotOwner);
        };
        let session_id = session_id.clone();
        let resource = self
            .port
            .status()
            .await
            .map_err(|_| MeetingTranscriptionOwnerError::Transcription)?;
        if resource.session_id.as_deref() != Some(session_id.as_str()) {
            return Err(MeetingTranscriptionOwnerError::SessionMismatch);
        }
        let mut state = self.state.lock().await;
        if !matches!(*state, OwnerState::Idle) {
            return Err(MeetingTranscriptionOwnerError::Busy);
        }
        *state = OwnerState::Owned { owner, session_id };
        Ok(())
    }

    pub async fn start_live(
        &self,
        meeting_id: MeetingId,
        request: MeetingTranscriptionStartRequest,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionOwnerError> {
        if !matches!(
            request.source,
            MeetingTranscriptionSource::OfflineLive | MeetingTranscriptionSource::OnlineLive
        ) || request.input_path.is_some()
        {
            return Err(MeetingTranscriptionOwnerError::Transcription);
        }
        let pending = TranscriptionOwner::Live {
            meeting_id,
            session_id: String::new(),
        };
        self.acquire_pending(pending.clone()).await?;
        let result = self.port.start(request).await;
        let resource = match result {
            Ok(resource) => resource,
            Err(_) => {
                self.release_pending(&pending).await;
                return Err(MeetingTranscriptionOwnerError::Transcription);
            }
        };
        let Some(session_id) = resource.session_id.clone() else {
            self.release_pending(&pending).await;
            return Err(MeetingTranscriptionOwnerError::SessionMismatch);
        };
        let owner = match &pending {
            TranscriptionOwner::Live { meeting_id, .. } => TranscriptionOwner::Live {
                meeting_id: meeting_id.clone(),
                session_id: session_id.clone(),
            },
            TranscriptionOwner::Job { .. } => unreachable!(),
        };
        let mut state = self.state.lock().await;
        if !matches!(&*state, OwnerState::Pending(current) if current == &pending) {
            return Err(MeetingTranscriptionOwnerError::NotOwner);
        }
        *state = OwnerState::Owned { owner, session_id };
        Ok(resource)
    }

    pub async fn run_audio(
        &self,
        owner: TranscriptionOwner,
        input_path: PathBuf,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionOwnerError> {
        if !matches!(owner, TranscriptionOwner::Job { .. }) {
            return Err(MeetingTranscriptionOwnerError::NotOwner);
        }
        self.acquire_pending(owner.clone()).await?;
        let started = self
            .port
            .start(MeetingTranscriptionStartRequest {
                source: MeetingTranscriptionSource::AudioUpload,
                input_path: Some(input_path),
            })
            .await;
        let mut resource = match started {
            Ok(resource) => resource,
            Err(_) => {
                self.release_pending(&owner).await;
                return Err(MeetingTranscriptionOwnerError::Transcription);
            }
        };
        let Some(session_id) = resource.session_id.clone() else {
            self.release_pending(&owner).await;
            return Err(MeetingTranscriptionOwnerError::SessionMismatch);
        };
        {
            let mut state = self.state.lock().await;
            if !matches!(&*state, OwnerState::Pending(current) if current == &owner) {
                return Err(MeetingTranscriptionOwnerError::NotOwner);
            }
            *state = OwnerState::Owned {
                owner: owner.clone(),
                session_id: session_id.clone(),
            };
        }
        loop {
            match resource.state {
                MeetingTranscriptionState::Completed => {
                    self.release(&owner).await?;
                    return Ok(resource);
                }
                MeetingTranscriptionState::Failed
                | MeetingTranscriptionState::Aborted
                | MeetingTranscriptionState::Idle => {
                    let _ = self.release(&owner).await;
                    return Err(
                        if resource.error_code.as_deref() == Some("meeting_transcript_invalid") {
                            MeetingTranscriptionOwnerError::InvalidTranscript
                        } else {
                            MeetingTranscriptionOwnerError::Transcription
                        },
                    );
                }
                _ => {}
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            resource = match self.port.status().await {
                Ok(resource) => resource,
                Err(_) => {
                    let _ = self.release(&owner).await;
                    return Err(MeetingTranscriptionOwnerError::Transcription);
                }
            };
            if resource.session_id.as_deref() != Some(session_id.as_str()) {
                let _ = self.release(&owner).await;
                return Err(MeetingTranscriptionOwnerError::SessionMismatch);
            }
        }
    }

    pub async fn abort_job_if_owned(
        &self,
        meeting_id: &MeetingId,
        job_id: &JobId,
    ) -> Result<bool, MeetingTranscriptionOwnerError> {
        let owner = match &*self.state.lock().await {
            OwnerState::Pending(owner) | OwnerState::Owned { owner, .. }
                if owner.matches_job(meeting_id, job_id) =>
            {
                Some(owner.clone())
            }
            _ => None,
        };
        let Some(owner) = owner else {
            return Ok(false);
        };
        match self.abort(&owner).await {
            Ok(_) => Ok(true),
            Err(MeetingTranscriptionOwnerError::NotOwner) => Ok(false),
            Err(error) => Err(error),
        }
    }

    pub async fn abort(
        &self,
        owner: &TranscriptionOwner,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionOwnerError> {
        let mut state = self.state.lock().await;
        let session_id = match &*state {
            OwnerState::Pending(current) if current == owner => None,
            OwnerState::Owned {
                owner: current,
                session_id,
            } if current == owner => Some(session_id.clone()),
            _ => return Err(MeetingTranscriptionOwnerError::NotOwner),
        };
        let resource = self
            .port
            .abort()
            .await
            .map_err(|_| MeetingTranscriptionOwnerError::Transcription)?;
        if session_id
            .as_deref()
            .is_some_and(|session_id| resource.session_id.as_deref() != Some(session_id))
        {
            return Err(MeetingTranscriptionOwnerError::SessionMismatch);
        }
        *state = OwnerState::Idle;
        Ok(resource)
    }

    pub async fn pause_live(
        &self,
        owner: &TranscriptionOwner,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionOwnerError> {
        let session_id = self.require_live_owner(owner).await?;
        let resource = self
            .port
            .pause()
            .await
            .map_err(|_| MeetingTranscriptionOwnerError::Transcription)?;
        verify_session(resource, &session_id)
    }

    pub async fn resume_live(
        &self,
        owner: &TranscriptionOwner,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionOwnerError> {
        let session_id = self.require_live_owner(owner).await?;
        let resource = self
            .port
            .resume()
            .await
            .map_err(|_| MeetingTranscriptionOwnerError::Transcription)?;
        verify_session(resource, &session_id)
    }

    pub async fn seal_live(
        &self,
        owner: &TranscriptionOwner,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionOwnerError> {
        let session_id = self.require_live_owner(owner).await?;
        let resource = self
            .port
            .seal_live()
            .await
            .map_err(|_| MeetingTranscriptionOwnerError::Transcription)?;
        verify_session(resource, &session_id)
    }

    pub async fn continue_live_owned(
        &self,
        owner: &TranscriptionOwner,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionOwnerError> {
        let session_id = self.require_live_owner(owner).await?;
        let resource = self
            .port
            .continue_live(MeetingTranscriptionContinueRequest {
                session_id: session_id.clone(),
            })
            .await
            .map_err(|_| MeetingTranscriptionOwnerError::Transcription)?;
        verify_session(resource, &session_id)
    }

    pub async fn finalize_live_owned(
        &self,
        owner: &TranscriptionOwner,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionOwnerError> {
        let session_id = self.require_live_owner(owner).await?;
        let resource = self
            .port
            .finalize_live(MeetingTranscriptionContinueRequest {
                session_id: session_id.clone(),
            })
            .await
            .map_err(|_| MeetingTranscriptionOwnerError::Transcription)?;
        verify_session(resource, &session_id)
    }

    pub async fn continue_recovered_live(
        &self,
        owner: TranscriptionOwner,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionOwnerError> {
        if matches!(
            &*self.state.lock().await,
            OwnerState::Owned { owner: current, .. } if current == &owner
        ) {
            return self.continue_live_owned(&owner).await;
        }
        self.start_recovered_live(owner, false).await
    }

    pub async fn finalize_recovered_live(
        &self,
        owner: TranscriptionOwner,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionOwnerError> {
        if matches!(
            &*self.state.lock().await,
            OwnerState::Owned { owner: current, .. } if current == &owner
        ) {
            return self.finalize_live_owned(&owner).await;
        }
        self.start_recovered_live(owner, true).await
    }

    pub async fn status_owned(
        &self,
        owner: &TranscriptionOwner,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionOwnerError> {
        let session_id = self.require_owner(owner).await?;
        let resource = self
            .port
            .status()
            .await
            .map_err(|_| MeetingTranscriptionOwnerError::Transcription)?;
        verify_session(resource, &session_id)
    }

    pub async fn cleanup_live_owned(
        &self,
        owner: &TranscriptionOwner,
    ) -> Result<(), MeetingTranscriptionOwnerError> {
        let session_id = self.require_live_owner(owner).await?;
        let cleanup = AssertUnwindSafe(self.port.cleanup_live(&session_id))
            .catch_unwind()
            .await
            .map_err(|_| MeetingTranscriptionOwnerError::Transcription)
            .and_then(|result| result.map_err(|_| MeetingTranscriptionOwnerError::Transcription));
        let release = self.release(owner).await;
        cleanup.and(release)
    }

    pub async fn cleanup_live_session(
        &self,
        owner: TranscriptionOwner,
    ) -> Result<(), MeetingTranscriptionOwnerError> {
        let TranscriptionOwner::Live { session_id, .. } = &owner else {
            return Err(MeetingTranscriptionOwnerError::NotOwner);
        };
        let session_id = session_id.clone();
        let already_owned = matches!(
            &*self.state.lock().await,
            OwnerState::Owned { owner: current, .. } if current == &owner
        );
        if !already_owned {
            self.acquire_pending(owner.clone()).await?;
        }
        let result = AssertUnwindSafe(self.port.cleanup_live(&session_id))
            .catch_unwind()
            .await
            .map_err(|_| MeetingTranscriptionOwnerError::Transcription)
            .and_then(|result| result.map_err(|_| MeetingTranscriptionOwnerError::Transcription));
        let _ = self.release(&owner).await;
        result
    }

    pub async fn interrupt_live_owned(
        &self,
        owner: &TranscriptionOwner,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionOwnerError> {
        let session_id = self.require_live_owner(owner).await?;
        let resource = self
            .port
            .interrupt_live()
            .await
            .map_err(|_| MeetingTranscriptionOwnerError::Transcription)?;
        verify_session(resource, &session_id)
    }

    pub async fn release(
        &self,
        owner: &TranscriptionOwner,
    ) -> Result<(), MeetingTranscriptionOwnerError> {
        let mut state = self.state.lock().await;
        if !matches!(
            &*state,
            OwnerState::Pending(current) if current == owner
        ) && !matches!(
            &*state,
            OwnerState::Owned { owner: current, .. } if current == owner
        ) {
            return Err(MeetingTranscriptionOwnerError::NotOwner);
        }
        *state = OwnerState::Idle;
        Ok(())
    }

    async fn acquire_pending(
        &self,
        owner: TranscriptionOwner,
    ) -> Result<(), MeetingTranscriptionOwnerError> {
        let mut state = self.state.lock().await;
        if !matches!(*state, OwnerState::Idle) {
            return Err(MeetingTranscriptionOwnerError::Busy);
        }
        *state = OwnerState::Pending(owner);
        Ok(())
    }

    async fn release_pending(&self, owner: &TranscriptionOwner) {
        let mut state = self.state.lock().await;
        if matches!(&*state, OwnerState::Pending(current) if current == owner) {
            *state = OwnerState::Idle;
        }
    }

    async fn require_owner(
        &self,
        owner: &TranscriptionOwner,
    ) -> Result<String, MeetingTranscriptionOwnerError> {
        match &*self.state.lock().await {
            OwnerState::Owned {
                owner: current,
                session_id,
            } if current == owner => Ok(session_id.clone()),
            _ => Err(MeetingTranscriptionOwnerError::NotOwner),
        }
    }

    async fn require_live_owner(
        &self,
        owner: &TranscriptionOwner,
    ) -> Result<String, MeetingTranscriptionOwnerError> {
        if !matches!(owner, TranscriptionOwner::Live { .. }) {
            return Err(MeetingTranscriptionOwnerError::NotOwner);
        }
        self.require_owner(owner).await
    }

    async fn start_recovered_live(
        &self,
        owner: TranscriptionOwner,
        finalize: bool,
    ) -> Result<MeetingTranscriptionResource, MeetingTranscriptionOwnerError> {
        let TranscriptionOwner::Live { session_id, .. } = &owner else {
            return Err(MeetingTranscriptionOwnerError::NotOwner);
        };
        let session_id = session_id.clone();
        self.acquire_pending(owner.clone()).await?;
        let request = MeetingTranscriptionContinueRequest {
            session_id: session_id.clone(),
        };
        let port = Arc::clone(&self.port);
        let state = Arc::clone(&self.state);
        let task_owner = owner.clone();
        let task_session_id = session_id.clone();
        // The runtime owns the transition from Pending to a settled state. If the API caller is
        // dropped while FunASR is finishing, dropping this JoinHandle detaches the task instead of
        // cancelling the port operation and leaving the coordinator permanently Pending.
        let operation = tokio::spawn(async move {
            let result = AssertUnwindSafe(async {
                if finalize {
                    port.finalize_live(request).await
                } else {
                    port.continue_live(request).await
                }
            })
            .catch_unwind()
            .await;
            let mut owner_state = state.lock().await;
            match result {
                Ok(Ok(resource))
                    if resource.session_id.as_deref() == Some(task_session_id.as_str()) =>
                {
                    if !matches!(
                        &*owner_state,
                        OwnerState::Pending(current) if current == &task_owner
                    ) {
                        Err(MeetingTranscriptionOwnerError::NotOwner)
                    } else {
                        *owner_state = OwnerState::Owned {
                            owner: task_owner,
                            session_id: task_session_id,
                        };
                        Ok(resource)
                    }
                }
                Ok(Ok(_)) => {
                    if matches!(
                        &*owner_state,
                        OwnerState::Pending(current) if current == &task_owner
                    ) {
                        *owner_state = OwnerState::Idle;
                    }
                    Err(MeetingTranscriptionOwnerError::SessionMismatch)
                }
                Ok(Err(_)) | Err(_) => {
                    if matches!(
                        &*owner_state,
                        OwnerState::Pending(current) if current == &task_owner
                    ) {
                        *owner_state = OwnerState::Idle;
                    }
                    Err(MeetingTranscriptionOwnerError::Transcription)
                }
            }
        });
        match operation.await {
            Ok(result) => result,
            Err(_) => {
                self.release_pending(&owner).await;
                Err(MeetingTranscriptionOwnerError::Transcription)
            }
        }
    }
}

fn verify_session(
    resource: MeetingTranscriptionResource,
    session_id: &str,
) -> Result<MeetingTranscriptionResource, MeetingTranscriptionOwnerError> {
    if resource.session_id.as_deref() != Some(session_id) {
        return Err(MeetingTranscriptionOwnerError::SessionMismatch);
    }
    Ok(resource)
}

impl MeetingTranscriptionPort for MeetingTranscriptionCoordinator {
    fn status(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        self.port.status()
    }

    fn start(
        &self,
        _request: MeetingTranscriptionStartRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Err(MeetingTranscriptionPortError::invalid_request()) })
    }

    fn stop(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Err(MeetingTranscriptionPortError::invalid_request()) })
    }

    fn inspect_live(
        &self,
        session_id: &str,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionInspectionResource> {
        self.port.inspect_live(session_id)
    }

    fn continue_live(
        &self,
        _request: MeetingTranscriptionContinueRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Err(MeetingTranscriptionPortError::invalid_request()) })
    }

    fn cleanup_live(&self, _session_id: &str) -> MeetingTranscriptionPortFuture<'_, ()> {
        Box::pin(async { Err(MeetingTranscriptionPortError::invalid_request()) })
    }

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

impl From<MeetingTranscriptionOwnerError> for MeetingTranscriptionPortError {
    fn from(error: MeetingTranscriptionOwnerError) -> Self {
        match error {
            MeetingTranscriptionOwnerError::Busy => Self::active(),
            MeetingTranscriptionOwnerError::NotOwner
            | MeetingTranscriptionOwnerError::SessionMismatch => Self::invalid_request(),
            MeetingTranscriptionOwnerError::Transcription
            | MeetingTranscriptionOwnerError::InvalidTranscript => Self::failed(),
        }
    }
}

pub(super) fn map_transcription_owner_error(
    error: MeetingTranscriptionOwnerError,
) -> MeetingPortError {
    match error {
        MeetingTranscriptionOwnerError::Busy | MeetingTranscriptionOwnerError::NotOwner => {
            MeetingPortError::conflict()
        }
        MeetingTranscriptionOwnerError::SessionMismatch
        | MeetingTranscriptionOwnerError::Transcription
        | MeetingTranscriptionOwnerError::InvalidTranscript => MeetingPortError::failed(),
    }
}

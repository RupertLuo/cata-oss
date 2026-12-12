use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use catalyst_core_service::{
    MeetingTranscriptionCoordinator, MeetingTranscriptionOwnerError, TranscriptionOwner,
};
use catalyst_local_api::{
    MeetingTranscriptionContinueRequest, MeetingTranscriptionPort, MeetingTranscriptionPortFuture,
    MeetingTranscriptionResource, MeetingTranscriptionSource, MeetingTranscriptionStartRequest,
    MeetingTranscriptionState,
};
use catalyst_meeting::{JobId, MeetingId, SourceId};

#[tokio::test]
async fn live_owner_cannot_be_aborted_by_another_job() {
    let fake = Arc::new(FakeTranscription::recording("session-live"));
    let coordinator = MeetingTranscriptionCoordinator::new(fake.clone());
    let live = TranscriptionOwner::Live {
        meeting_id: MeetingId::generate().unwrap(),
        session_id: "session-live".to_owned(),
    };
    coordinator.restore_live(live.clone()).await.unwrap();
    let other = TranscriptionOwner::Job {
        meeting_id: MeetingId::generate().unwrap(),
        job_id: JobId::generate().unwrap(),
        source_id: SourceId::generate().unwrap(),
    };

    assert_eq!(
        coordinator.abort(&other).await.unwrap_err(),
        MeetingTranscriptionOwnerError::NotOwner
    );
    assert_eq!(fake.abort_calls.load(Ordering::SeqCst), 0);
    assert_eq!(coordinator.owner().await, Some(live));
}

#[tokio::test]
async fn unscoped_abort_cannot_bypass_a_meeting_owner() {
    let fake = Arc::new(FakeTranscription::recording("session-live"));
    let coordinator = MeetingTranscriptionCoordinator::new(fake);
    let live = TranscriptionOwner::Live {
        meeting_id: MeetingId::generate().unwrap(),
        session_id: "session-live".to_owned(),
    };
    coordinator.restore_live(live.clone()).await.unwrap();

    let error = MeetingTranscriptionPort::abort(&coordinator)
        .await
        .unwrap_err();

    assert_eq!(error.code(), "meeting_transcription_request_invalid");
    assert_eq!(coordinator.owner().await, Some(live));
}

#[tokio::test]
async fn abort_job_if_owned_is_a_noop_without_a_matching_owner() {
    let fake = Arc::new(FakeTranscription::recording("session-idle"));
    let coordinator = MeetingTranscriptionCoordinator::new(fake.clone());

    let aborted = coordinator
        .abort_job_if_owned(&MeetingId::generate().unwrap(), &JobId::generate().unwrap())
        .await
        .unwrap();

    assert!(!aborted);
    assert_eq!(fake.abort_calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn abort_job_if_owned_aborts_only_the_exact_job() {
    let fake = Arc::new(FakeTranscription::recording("session-job"));
    let coordinator = MeetingTranscriptionCoordinator::new(fake.clone());
    let owner = job_owner();
    let TranscriptionOwner::Job {
        meeting_id, job_id, ..
    } = &owner
    else {
        unreachable!();
    };
    let running = {
        let coordinator = coordinator.clone();
        let owner = owner.clone();
        tokio::spawn(async move {
            coordinator
                .run_audio(owner, PathBuf::from("owned.wav"))
                .await
        })
    };
    wait_for_owner(&coordinator, &owner).await;

    assert!(
        !coordinator
            .abort_job_if_owned(meeting_id, &JobId::generate().unwrap())
            .await
            .unwrap()
    );
    assert_eq!(fake.abort_calls.load(Ordering::SeqCst), 0);
    assert!(
        coordinator
            .abort_job_if_owned(meeting_id, job_id)
            .await
            .unwrap()
    );
    assert_eq!(fake.abort_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        running.await.unwrap().unwrap_err(),
        MeetingTranscriptionOwnerError::Transcription
    );
}

#[tokio::test]
async fn different_jobs_cannot_share_or_release_the_owner() {
    let fake = Arc::new(FakeTranscription::recording("session-job"));
    let coordinator = MeetingTranscriptionCoordinator::new(fake);
    let first = job_owner();
    let second = job_owner();
    let running = {
        let coordinator = coordinator.clone();
        let first = first.clone();
        tokio::spawn(async move {
            coordinator
                .run_audio(first, PathBuf::from("first.wav"))
                .await
        })
    };
    wait_for_owner(&coordinator, &first).await;

    assert_eq!(
        coordinator
            .run_audio(second.clone(), PathBuf::from("second.wav"))
            .await
            .unwrap_err(),
        MeetingTranscriptionOwnerError::Busy
    );
    assert_eq!(
        coordinator.release(&second).await.unwrap_err(),
        MeetingTranscriptionOwnerError::NotOwner
    );
    coordinator.abort(&first).await.unwrap();
    assert_eq!(
        running.await.unwrap().unwrap_err(),
        MeetingTranscriptionOwnerError::Transcription
    );
}

#[tokio::test]
async fn dropping_recovered_finalization_caller_does_not_strand_pending_owner() {
    let fake = Arc::new(BlockingFinalization::new("session-recovered"));
    let coordinator = MeetingTranscriptionCoordinator::new(fake.clone());
    let owner = TranscriptionOwner::Live {
        meeting_id: MeetingId::generate().unwrap(),
        session_id: "session-recovered".to_owned(),
    };
    let finalization = {
        let coordinator = coordinator.clone();
        let owner = owner.clone();
        tokio::spawn(async move { coordinator.finalize_recovered_live(owner).await })
    };
    fake.entered.notified().await;

    finalization.abort();
    assert!(finalization.await.unwrap_err().is_cancelled());
    fake.release.notify_one();

    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        loop {
            if coordinator.status_owned(&owner).await.is_ok() {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("background finalization must settle coordinator ownership");
    coordinator.release(&owner).await.unwrap();
    assert_eq!(coordinator.owner().await, None);
}

#[tokio::test]
async fn panicking_recovered_finalization_does_not_strand_pending_owner() {
    let coordinator = MeetingTranscriptionCoordinator::new(Arc::new(PanickingFinalization));
    let owner = TranscriptionOwner::Live {
        meeting_id: MeetingId::generate().unwrap(),
        session_id: "session-panics".to_owned(),
    };

    assert_eq!(
        coordinator
            .finalize_recovered_live(owner)
            .await
            .unwrap_err(),
        MeetingTranscriptionOwnerError::Transcription
    );
    assert_eq!(coordinator.owner().await, None);
}

async fn wait_for_owner(
    coordinator: &MeetingTranscriptionCoordinator,
    expected: &TranscriptionOwner,
) {
    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        loop {
            if coordinator.owner().await.as_ref() == Some(expected) {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

fn job_owner() -> TranscriptionOwner {
    TranscriptionOwner::Job {
        meeting_id: MeetingId::generate().unwrap(),
        job_id: JobId::generate().unwrap(),
        source_id: SourceId::generate().unwrap(),
    }
}

struct FakeTranscription {
    resource: Mutex<MeetingTranscriptionResource>,
    abort_calls: AtomicUsize,
}

struct BlockingFinalization {
    session_id: String,
    completed: AtomicBool,
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

struct PanickingFinalization;

impl MeetingTranscriptionPort for PanickingFinalization {
    fn status(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Ok(MeetingTranscriptionResource::idle()) })
    }

    fn start(
        &self,
        _request: MeetingTranscriptionStartRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Err(catalyst_local_api::MeetingTranscriptionPortError::failed()) })
    }

    fn stop(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Err(catalyst_local_api::MeetingTranscriptionPortError::failed()) })
    }

    fn finalize_live(
        &self,
        _request: MeetingTranscriptionContinueRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { panic!("synthetic finalization panic") })
    }

    fn cleanup_live(&self, _session_id: &str) -> MeetingTranscriptionPortFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

impl BlockingFinalization {
    fn new(session_id: &str) -> Self {
        Self {
            session_id: session_id.to_owned(),
            completed: AtomicBool::new(false),
            entered: tokio::sync::Notify::new(),
            release: tokio::sync::Notify::new(),
        }
    }
}

impl MeetingTranscriptionPort for BlockingFinalization {
    fn status(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async {
            Ok(MeetingTranscriptionResource {
                session_id: Some(self.session_id.clone()),
                source: Some(MeetingTranscriptionSource::OfflineLive),
                state: if self.completed.load(Ordering::Acquire) {
                    MeetingTranscriptionState::Completed
                } else {
                    MeetingTranscriptionState::Stopping
                },
                ..MeetingTranscriptionResource::default()
            })
        })
    }

    fn start(
        &self,
        _request: MeetingTranscriptionStartRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async {
            Err(catalyst_local_api::MeetingTranscriptionPortError::invalid_request())
        })
    }

    fn stop(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async {
            Err(catalyst_local_api::MeetingTranscriptionPortError::invalid_request())
        })
    }

    fn finalize_live(
        &self,
        _request: MeetingTranscriptionContinueRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async {
            self.entered.notify_one();
            self.release.notified().await;
            self.completed.store(true, Ordering::Release);
            Ok(MeetingTranscriptionResource {
                session_id: Some(self.session_id.clone()),
                source: Some(MeetingTranscriptionSource::OfflineLive),
                state: MeetingTranscriptionState::Completed,
                ..MeetingTranscriptionResource::default()
            })
        })
    }

    fn cleanup_live(&self, _session_id: &str) -> MeetingTranscriptionPortFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

impl FakeTranscription {
    fn recording(session_id: &str) -> Self {
        Self {
            resource: Mutex::new(MeetingTranscriptionResource {
                session_id: Some(session_id.to_owned()),
                source: Some(MeetingTranscriptionSource::OfflineLive),
                state: MeetingTranscriptionState::Recording,
                ..MeetingTranscriptionResource::default()
            }),
            abort_calls: AtomicUsize::new(0),
        }
    }
}

impl MeetingTranscriptionPort for FakeTranscription {
    fn status(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Ok(lock(&self.resource).clone()) })
    }

    fn start(
        &self,
        _request: MeetingTranscriptionStartRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Ok(lock(&self.resource).clone()) })
    }

    fn stop(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Ok(lock(&self.resource).clone()) })
    }

    fn abort(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async {
            self.abort_calls.fetch_add(1, Ordering::SeqCst);
            let mut resource = lock(&self.resource);
            resource.state = MeetingTranscriptionState::Aborted;
            Ok(resource.clone())
        })
    }

    fn cleanup_live(&self, _session_id: &str) -> MeetingTranscriptionPortFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

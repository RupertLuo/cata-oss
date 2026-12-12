use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use catalyst_core_service::{LocalBackendMeetingPort, meeting_root_from_selected_channel};
use catalyst_local_api::{
    FailureSnapshotResource, MeetingAllowedActionResource, MeetingCommand, MeetingKindResource,
    MeetingLifecycleResource, MeetingListQuery, MeetingLiveAction, MeetingLiveStartRequest,
    MeetingPort, MeetingPrimaryStatusResource, MeetingTranscriptSegmentResource,
    MeetingTranscriptionContinueRequest, MeetingTranscriptionInspectionResource,
    MeetingTranscriptionPort, MeetingTranscriptionPortError, MeetingTranscriptionPortFuture,
    MeetingTranscriptionResource, MeetingTranscriptionSource, MeetingTranscriptionStartRequest,
    MeetingTranscriptionState,
};
use catalyst_meeting::{LiveState, MeetingStore, SegmentId, SourceMediaType, SourceRole};
use tempfile::TempDir;

#[derive(Default)]
struct FakeTranscription {
    root: PathBuf,
    starts: Mutex<Vec<MeetingTranscriptionStartRequest>>,
    controls: Mutex<Vec<&'static str>>,
    resource: Mutex<MeetingTranscriptionResource>,
    inspection: Mutex<Option<MeetingTranscriptionInspectionResource>>,
    finalize_result: Mutex<Option<MeetingTranscriptionResource>>,
    cleanup_failure: Mutex<bool>,
    start_failure: Mutex<Option<MeetingTranscriptionPortError>>,
    saw_formal_before_start: Mutex<bool>,
    saw_completed_formal_before_cleanup: Mutex<bool>,
    seal_gate: Mutex<Option<Arc<SealGate>>>,
    finalize_gate: Mutex<Option<Arc<SealGate>>>,
    panic_on_seal: AtomicBool,
    fail_seal_as_failed: AtomicBool,
    fail_seal_after_gate: AtomicBool,
    panic_on_cleanup: AtomicBool,
}

struct SealGate {
    recording: PathBuf,
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

impl SealGate {
    fn new(recording: PathBuf) -> Self {
        Self {
            recording,
            entered: tokio::sync::Notify::new(),
            release: tokio::sync::Notify::new(),
        }
    }
}

impl FakeTranscription {
    fn new(root: PathBuf) -> Self {
        Self {
            root,
            resource: Mutex::new(MeetingTranscriptionResource::idle()),
            ..Self::default()
        }
    }

    fn fail_start(&self) {
        *lock(&self.start_failure) = Some(MeetingTranscriptionPortError::failed());
    }

    fn set_resource(&self, resource: MeetingTranscriptionResource) {
        *lock(&self.resource) = resource;
    }

    fn set_inspection(&self, inspection: MeetingTranscriptionInspectionResource) {
        *lock(&self.inspection) = Some(inspection);
    }

    fn set_finalize_result(&self, resource: MeetingTranscriptionResource) {
        *lock(&self.finalize_result) = Some(resource);
    }

    fn fail_cleanup(&self) {
        *lock(&self.cleanup_failure) = true;
    }

    fn block_seal_until_released(&self, recording: PathBuf) -> Arc<SealGate> {
        let gate = Arc::new(SealGate::new(recording));
        *lock(&self.seal_gate) = Some(Arc::clone(&gate));
        gate
    }

    fn panic_on_seal(&self) {
        self.panic_on_seal.store(true, Ordering::Release);
    }

    fn fail_seal_as_failed(&self) {
        self.fail_seal_as_failed.store(true, Ordering::Release);
    }

    fn fail_seal_after_gate(&self) {
        self.fail_seal_after_gate.store(true, Ordering::Release);
    }

    fn block_finalize_until_released(&self, recording: PathBuf) -> Arc<SealGate> {
        let gate = Arc::new(SealGate::new(recording));
        *lock(&self.finalize_gate) = Some(Arc::clone(&gate));
        gate
    }

    fn panic_on_cleanup(&self) {
        self.panic_on_cleanup.store(true, Ordering::Release);
    }
}

impl MeetingTranscriptionPort for FakeTranscription {
    fn status(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move {
            let gate = lock(&self.seal_gate).clone();
            if let Some(gate) = gate
                && lock(&self.resource).state == MeetingTranscriptionState::Stopping
            {
                gate.entered.notify_one();
                gate.release.notified().await;
                let mut resource = lock(&self.resource);
                if resource.state == MeetingTranscriptionState::Stopping {
                    resource.recording_paths = vec![gate.recording.clone()];
                    resource.recording_available = true;
                    if self.fail_seal_after_gate.swap(false, Ordering::AcqRel) {
                        resource.state = MeetingTranscriptionState::Failed;
                        resource.error_code = Some("meeting_live_finish_failed".to_owned());
                    } else {
                        resource.state = MeetingTranscriptionState::Completed;
                    }
                }
            }
            let resource = lock(&self.resource).clone();
            write_fake_transcript_evidence(&resource);
            Ok(resource)
        })
    }

    fn start(
        &self,
        request: MeetingTranscriptionStartRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move {
            *lock(&self.saw_formal_before_start) = MeetingStore::open(&self.root)
                .and_then(|store| store.list_meetings("account-1", false, ""))
                .is_ok_and(|meetings| meetings.len() == 1);
            let session_number = {
                let mut starts = lock(&self.starts);
                starts.push(request.clone());
                starts.len()
            };
            if let Some(error) = lock(&self.start_failure).take() {
                return Err(error);
            }
            let mut resource = MeetingTranscriptionResource::starting(
                format!("session-{session_number}"),
                request.source,
            );
            resource.state = MeetingTranscriptionState::Recording;
            *lock(&self.resource) = resource.clone();
            Ok(resource)
        })
    }

    fn stop(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move {
            lock(&self.controls).push("stop");
            Ok(lock(&self.resource).clone())
        })
    }

    fn seal_live(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move {
            lock(&self.controls).push("seal-live");
            if self.panic_on_seal.swap(false, Ordering::AcqRel) {
                panic!("synthetic seal panic");
            }
            let mut resource = lock(&self.resource);
            if self.fail_seal_as_failed.swap(false, Ordering::AcqRel) {
                resource.state = MeetingTranscriptionState::Failed;
                return Err(MeetingTranscriptionPortError::failed());
            }
            if lock(&self.seal_gate).is_some() {
                resource.state = MeetingTranscriptionState::Stopping;
            }
            Ok(resource.clone())
        })
    }

    fn interrupt_live(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move {
            lock(&self.controls).push("interrupt-live");
            let mut resource = lock(&self.resource).clone();
            resource.state = MeetingTranscriptionState::Aborted;
            *lock(&self.resource) = resource.clone();
            Ok(resource)
        })
    }

    fn finalize_live(
        &self,
        request: MeetingTranscriptionContinueRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move {
            lock(&self.controls).push("finalize-live");
            let gate = lock(&self.finalize_gate).clone();
            if let Some(gate) = gate {
                gate.entered.notify_one();
                gate.release.notified().await;
            }
            let mut resource = lock(&self.finalize_result)
                .take()
                .filter(|resource| resource.session_id.as_deref() == Some(&request.session_id))
                .ok_or_else(MeetingTranscriptionPortError::failed)?;
            if let Some(gate) = lock(&self.finalize_gate).take() {
                resource.recording_paths = vec![gate.recording.clone()];
                resource.recording_available = true;
            }
            write_fake_transcript_evidence(&resource);
            *lock(&self.resource) = resource.clone();
            Ok(resource)
        })
    }

    fn cleanup_live(&self, session_id: &str) -> MeetingTranscriptionPortFuture<'_, ()> {
        let session_id = session_id.to_owned();
        Box::pin(async move {
            lock(&self.controls).push("cleanup-live");
            *lock(&self.saw_completed_formal_before_cleanup) = MeetingStore::open(&self.root)
                .and_then(|store| store.list_meetings("account-1", false, ""))
                .is_ok_and(|meetings| {
                    meetings.len() == 1
                        && meetings[0].sources_confirmed
                        && meetings[0].lifecycle == catalyst_meeting::MeetingLifecycle::Ended
                        && MeetingStore::open(&self.root)
                            .and_then(|store| store.live_session(&meetings[0].meeting_id))
                            .is_ok_and(|live| {
                                live.is_some_and(|live| live.state == LiveState::Completed)
                            })
                });
            if self.panic_on_cleanup.swap(false, Ordering::AcqRel) {
                panic!("synthetic cleanup panic");
            }
            if *lock(&self.cleanup_failure) {
                return Err(MeetingTranscriptionPortError::failed());
            }
            let mut resource = lock(&self.resource);
            if resource.session_id.as_deref() == Some(session_id.as_str()) {
                *resource = MeetingTranscriptionResource::idle();
            }
            Ok(())
        })
    }

    fn inspect_live(
        &self,
        session_id: &str,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionInspectionResource> {
        let session_id = session_id.to_owned();
        Box::pin(async move {
            lock(&self.controls).push("inspect-live");
            lock(&self.inspection)
                .clone()
                .filter(|inspection| inspection.session_id == session_id)
                .ok_or_else(MeetingTranscriptionPortError::failed)
        })
    }

    fn continue_live(
        &self,
        request: MeetingTranscriptionContinueRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move {
            lock(&self.controls).push("continue-live");
            let inspection = lock(&self.inspection)
                .clone()
                .filter(|inspection| inspection.session_id == request.session_id)
                .ok_or_else(MeetingTranscriptionPortError::failed)?;
            let resource = MeetingTranscriptionResource {
                session_id: Some(request.session_id),
                source: Some(inspection.source),
                state: MeetingTranscriptionState::Recording,
                elapsed_ms: inspection.captured_samples / 16,
                ..MeetingTranscriptionResource::default()
            };
            *lock(&self.resource) = resource.clone();
            Ok(resource)
        })
    }

    fn pause(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move {
            lock(&self.controls).push("pause");
            let mut resource = lock(&self.resource).clone();
            resource.state = MeetingTranscriptionState::Paused;
            *lock(&self.resource) = resource.clone();
            Ok(resource)
        })
    }

    fn resume(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async move {
            lock(&self.controls).push("resume");
            let mut resource = lock(&self.resource).clone();
            resource.state = MeetingTranscriptionState::Recording;
            *lock(&self.resource) = resource.clone();
            Ok(resource)
        })
    }
}

#[test]
fn formal_meeting_root_is_a_sibling_of_selected_channel() {
    assert_eq!(
        meeting_root_from_selected_channel(Path::new("/data/selected-channel")),
        PathBuf::from("/data/meetings")
    );
}

#[tokio::test]
async fn list_and_detail_share_workflow() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = port
        .command(
            "account-1".to_owned(),
            MeetingCommand::LiveStart {
                request: MeetingLiveStartRequest {
                    kind: MeetingKindResource::OfflineLive,
                    title: Some("产品评审".to_owned()),
                },
            },
        )
        .await
        .unwrap();

    let listed = port
        .list("account-1".to_owned(), MeetingListQuery::default())
        .await
        .unwrap()
        .data
        .into_iter()
        .find(|item| item.meeting_id == started.meeting_id)
        .unwrap();
    let detail = port
        .detail("account-1".to_owned(), started.meeting_id)
        .await
        .unwrap();

    assert_eq!(listed.workflow, detail.workflow);
    assert_eq!(
        detail.workflow.primary,
        MeetingPrimaryStatusResource::Recording
    );
}

#[tokio::test]
async fn live_start_creates_formal_identity_before_capture_and_persists_the_session() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();

    let detail = port
        .command(
            "account-1".to_owned(),
            MeetingCommand::LiveStart {
                request: MeetingLiveStartRequest {
                    kind: MeetingKindResource::OfflineLive,
                    title: Some("产品评审".to_owned()),
                },
            },
        )
        .await
        .unwrap();

    assert!(*lock(&transcription.saw_formal_before_start));
    assert_eq!(lock(&transcription.starts).len(), 1);
    assert!(detail.title.ends_with("-产品评审"));
    assert_eq!(detail.kind, MeetingKindResource::OfflineLive);
    let store = MeetingStore::open(&root).unwrap();
    let meeting_id = catalyst_meeting::MeetingId::parse(&detail.meeting_id).unwrap();
    let live = store.live_session(&meeting_id).unwrap().unwrap();
    assert_eq!(live.session_id, "session-1");
    assert_eq!(live.state, LiveState::Recording);
}

#[tokio::test]
async fn failed_capture_without_a_low_level_session_rolls_back_the_empty_meeting() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    transcription.fail_start();
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();

    assert!(
        port.command(
            "account-1".to_owned(),
            MeetingCommand::LiveStart {
                request: MeetingLiveStartRequest {
                    kind: MeetingKindResource::OnlineLive,
                    title: None,
                },
            },
        )
        .await
        .is_err()
    );

    assert!(*lock(&transcription.saw_formal_before_start));
    assert!(
        MeetingStore::open(&root)
            .unwrap()
            .list_meetings("account-1", false, "")
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn cancelled_pending_capture_rolls_back_the_empty_meeting() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let mut aborted = MeetingTranscriptionResource::starting(
        "session-cancelled",
        MeetingTranscriptionSource::OfflineLive,
    );
    aborted.state = MeetingTranscriptionState::Aborted;
    transcription.set_resource(aborted);
    transcription.fail_start();
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();

    assert!(
        port.command(
            "account-1".to_owned(),
            MeetingCommand::LiveStart {
                request: MeetingLiveStartRequest {
                    kind: MeetingKindResource::OfflineLive,
                    title: Some("取消的会议".to_owned()),
                },
            },
        )
        .await
        .is_err()
    );

    assert!(
        MeetingStore::open(&root)
            .unwrap()
            .list_meetings("account-1", false, "")
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn stop_acknowledges_durable_finalization_before_sealing_finishes() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let output = temp.path().join("low-level-output");
    fs::create_dir(&output).unwrap();
    let recording = output.join("recording.m4a");
    fs::write(&recording, b"recording").unwrap();
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let gate = transcription.block_seal_until_released(recording);
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&port).await;
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    let mut stopping = {
        let port = port.clone();
        let meeting_id = started.meeting_id.clone();
        tokio::spawn(async move {
            port.command(
                "account-1".to_owned(),
                MeetingCommand::LiveControl {
                    meeting_id,
                    action: MeetingLiveAction::Stop,
                },
            )
            .await
        })
    };
    gate.entered.notified().await;

    let stopped =
        match tokio::time::timeout(std::time::Duration::from_millis(100), &mut stopping).await {
            Ok(stopped) => stopped.unwrap().unwrap(),
            Err(_) => {
                gate.release.notify_one();
                let _ = stopping.await;
                panic!("Stop did not acknowledge the durable finalizing transition");
            }
        };

    assert_eq!(
        stopped.workflow.primary,
        MeetingPrimaryStatusResource::Saving
    );
    assert!(stopped.workflow.blocks_new_live);
    assert_eq!(
        stopped.live.as_ref().unwrap().state,
        catalyst_local_api::MeetingLiveStateResource::Finalizing
    );
    assert_eq!(
        MeetingStore::open(&root)
            .unwrap()
            .live_session(&meeting_id)
            .unwrap()
            .unwrap()
            .state,
        LiveState::Finalizing
    );

    gate.release.notify_one();
    port.shutdown().await;
    assert_eq!(
        MeetingStore::open(&root)
            .unwrap()
            .live_session(&meeting_id)
            .unwrap()
            .unwrap()
            .state,
        LiveState::Completed
    );
}

#[tokio::test]
async fn stop_returns_after_complete_recording_publication() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let output = temp.path().join("low-level-output");
    fs::create_dir(&output).unwrap();
    let recording = output.join("recording.m4a");
    fs::write(&recording, b"recording").unwrap();
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = port
        .command(
            "account-1".to_owned(),
            MeetingCommand::LiveStart {
                request: MeetingLiveStartRequest {
                    kind: MeetingKindResource::OnlineLive,
                    title: Some("客户访谈".to_owned()),
                },
            },
        )
        .await
        .unwrap();

    for action in [MeetingLiveAction::Pause, MeetingLiveAction::Resume] {
        port.command(
            "account-1".to_owned(),
            MeetingCommand::LiveControl {
                meeting_id: started.meeting_id.clone(),
                action,
            },
        )
        .await
        .unwrap();
    }
    transcription.set_resource(MeetingTranscriptionResource {
        session_id: Some("session-1".to_owned()),
        source: Some(MeetingTranscriptionSource::OnlineLive),
        state: MeetingTranscriptionState::Completed,
        segments: vec![
            MeetingTranscriptSegmentResource {
                start_ms: 0,
                end_ms: Some(1_000),
                speaker: Some("SPK0".to_owned()),
                text: "现场内容".to_owned(),
            },
            MeetingTranscriptSegmentResource {
                start_ms: 1_100,
                end_ms: None,
                speaker: Some("SPK0".to_owned()),
                text: "尚未稳定的尾部".to_owned(),
            },
        ],
        transcript_path: None,
        recording_paths: vec![recording],
        recording_available: true,
        ..MeetingTranscriptionResource::default()
    });
    let stopped = stop_live(&port, &started.meeting_id).await.unwrap();

    assert_eq!(lock(&transcription.starts).len(), 1);
    assert_eq!(
        &*lock(&transcription.controls),
        &["pause", "resume", "seal-live", "cleanup-live"]
    );
    assert_eq!(stopped.lifecycle, MeetingLifecycleResource::Ended);
    assert!(stopped.sources_confirmed);
    assert_eq!(stopped.recordings.len(), 1);
    assert!(stopped.transcript.is_none());
    let meeting_id = catalyst_meeting::MeetingId::parse(&stopped.meeting_id).unwrap();
    assert_eq!(
        stopped.live.as_ref().unwrap().state,
        catalyst_local_api::MeetingLiveStateResource::Completed
    );
    wait_for_live_state(&root, &meeting_id, LiveState::Completed).await;
    let store = MeetingStore::open(&root).unwrap();
    let sources = store.sources(&meeting_id).unwrap();
    assert_eq!(sources.len(), 1);
    assert!(
        sources
            .iter()
            .all(|source| source.role == SourceRole::SegmentMaterial)
    );
    assert_eq!(
        store.live_session(&meeting_id).unwrap().unwrap().state,
        LiveState::Completed
    );
    assert!(store.active_jobs().unwrap().is_empty());
    assert!(store.transcript(&meeting_id).unwrap().is_none());
    assert!(*lock(&transcription.saw_completed_formal_before_cleanup));
}

#[tokio::test]
async fn dropping_stop_caller_does_not_strand_live_publication() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let output = temp.path().join("low-level-output");
    fs::create_dir(&output).unwrap();
    let recording = output.join("recording.m4a");
    fs::write(&recording, b"recording").unwrap();
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let gate = transcription.block_seal_until_released(recording);
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&port).await;
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    let stopping = {
        let port = port.clone();
        let meeting_id = started.meeting_id.clone();
        tokio::spawn(async move { stop_live(&port, &meeting_id).await })
    };
    gate.entered.notified().await;

    stopping.abort();
    assert!(stopping.await.unwrap_err().is_cancelled());
    gate.release.notify_one();

    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let store = MeetingStore::open(&root).unwrap();
            if store
                .live_session(&meeting_id)
                .unwrap()
                .is_some_and(|live| live.state == LiveState::Completed)
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("server-owned stop must finish publication after caller cancellation");
    let store = MeetingStore::open(&root).unwrap();
    assert_eq!(store.sources(&meeting_id).unwrap().len(), 1);
    assert!(lock(&transcription.controls).contains(&"cleanup-live"));
}

#[tokio::test]
async fn shutdown_drains_a_detached_stop_before_interrupting_live_capture() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let output = temp.path().join("low-level-output");
    fs::create_dir(&output).unwrap();
    let recording = output.join("recording.m4a");
    fs::write(&recording, b"recording").unwrap();
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let gate = transcription.block_seal_until_released(recording);
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&port).await;
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    let stopping = {
        let port = port.clone();
        let meeting_id = started.meeting_id.clone();
        tokio::spawn(async move { stop_live(&port, &meeting_id).await })
    };
    gate.entered.notified().await;
    stopping.abort();
    assert!(stopping.await.unwrap_err().is_cancelled());

    let shutdown = {
        let port = port.clone();
        tokio::spawn(async move { port.shutdown().await })
    };
    tokio::task::yield_now().await;
    assert!(!shutdown.is_finished());
    gate.release.notify_one();
    tokio::time::timeout(std::time::Duration::from_secs(2), shutdown)
        .await
        .expect("shutdown must drain detached finalization")
        .unwrap();

    let store = MeetingStore::open(&root).unwrap();
    assert_eq!(
        store.live_session(&meeting_id).unwrap().unwrap().state,
        LiveState::Completed
    );
    assert!(!lock(&transcription.controls).contains(&"interrupt-live"));
}

#[tokio::test]
async fn panicking_stop_becomes_a_retryable_save_failure() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&port).await;
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    transcription.panic_on_seal();

    assert!(stop_live(&port, &started.meeting_id).await.is_err());

    let store = MeetingStore::open(&root).unwrap();
    let live = store.live_session(&meeting_id).unwrap().unwrap();
    assert_eq!(live.state, LiveState::Finalizing);
    assert_eq!(
        live.interruption_reason.as_deref(),
        Some("live_recording_unavailable")
    );
    let detail = port
        .detail("account-1".to_owned(), started.meeting_id.clone())
        .await
        .unwrap();
    assert_eq!(
        detail.workflow.primary,
        MeetingPrimaryStatusResource::SaveFailed
    );
    assert!(
        detail
            .workflow
            .allowed_actions
            .contains(&MeetingAllowedActionResource::RetryLiveSave)
    );
    assert!(!detail.workflow.blocks_new_live);
    assert!(start_live(&port).await.meeting_id != started.meeting_id);
}

#[tokio::test]
async fn offline_live_publication_archives_exactly_one_regular_m4a() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let recording = temp.path().join("recording.m4a");
    fs::write(&recording, b"offline recording").unwrap();
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&port).await;
    transcription.set_resource(completed_resource(vec![recording], Vec::new()));

    let stopped = stop_live(&port, &started.meeting_id).await.unwrap();

    assert_eq!(stopped.recordings.len(), 1);
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    let sources = MeetingStore::open(&root)
        .unwrap()
        .sources(&meeting_id)
        .unwrap();
    assert_eq!(sources.len(), 1);
    assert_eq!(sources[0].original_name, "recording.m4a");
    assert_eq!(sources[0].media_type, SourceMediaType::Audio);
    assert_eq!(sources[0].role, SourceRole::SegmentMaterial);
    assert!(sources[0].segment_id.is_some());
    assert!(*lock(&transcription.saw_completed_formal_before_cleanup));
}

#[tokio::test]
async fn new_live_publication_rejects_wav_extra_and_missing_recording_sets() {
    for (kind, source, names, missing) in [
        (
            MeetingKindResource::OfflineLive,
            MeetingTranscriptionSource::OfflineLive,
            vec!["recording-microphone.wav"],
            false,
        ),
        (
            MeetingKindResource::OnlineLive,
            MeetingTranscriptionSource::OnlineLive,
            vec!["recording-microphone.wav", "recording-system.wav"],
            false,
        ),
        (
            MeetingKindResource::OfflineLive,
            MeetingTranscriptionSource::OfflineLive,
            vec!["recording.m4a", "recording-microphone.wav"],
            false,
        ),
        (
            MeetingKindResource::OnlineLive,
            MeetingTranscriptionSource::OnlineLive,
            vec!["recording.m4a", "extra.m4a"],
            false,
        ),
        (
            MeetingKindResource::OfflineLive,
            MeetingTranscriptionSource::OfflineLive,
            vec!["recording.m4a"],
            true,
        ),
    ] {
        let temp = TempDir::new().unwrap();
        let root = temp.path().join("meetings");
        let transcription = Arc::new(FakeTranscription::new(root.clone()));
        let port = LocalBackendMeetingPort::open(
            &root,
            transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
        )
        .unwrap();
        let started = start_live_kind(&port, kind).await;
        let paths = names
            .into_iter()
            .map(|name| {
                let path = temp.path().join(name);
                if !missing {
                    fs::write(&path, name.as_bytes()).unwrap();
                }
                path
            })
            .collect();
        transcription.set_resource(completed_resource_for(source, paths));

        assert!(stop_live(&port, &started.meeting_id).await.is_err());
        let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
        assert!(
            MeetingStore::open(&root)
                .unwrap()
                .sources(&meeting_id)
                .unwrap()
                .is_empty()
        );
        assert!(!lock(&transcription.controls).contains(&"cleanup-live"));
    }
}

#[cfg(any(unix, windows))]
#[tokio::test]
async fn new_live_publication_rejects_a_symlinked_m4a() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let target = temp.path().join("target.m4a");
    let recording = temp.path().join("recording.m4a");
    fs::write(&target, b"recording").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&target, &recording).unwrap();
    #[cfg(windows)]
    std::os::windows::fs::symlink_file(&target, &recording).unwrap();
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&port).await;
    transcription.set_resource(completed_resource(vec![recording], Vec::new()));

    assert!(stop_live(&port, &started.meeting_id).await.is_err());

    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    assert!(
        MeetingStore::open(&root)
            .unwrap()
            .sources(&meeting_id)
            .unwrap()
            .is_empty()
    );
    assert!(!lock(&transcription.controls).contains(&"cleanup-live"));
}

#[tokio::test]
async fn live_publication_rejects_an_unrelated_formal_m4a_without_cleanup() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let unrelated = temp.path().join("unrelated").join("recording.m4a");
    let current = temp.path().join("current").join("recording.m4a");
    fs::create_dir_all(unrelated.parent().unwrap()).unwrap();
    fs::create_dir_all(current.parent().unwrap()).unwrap();
    fs::write(&unrelated, b"unrelated recording").unwrap();
    fs::write(&current, b"current recording").unwrap();
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&port).await;
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    catalyst_meeting::MeetingService::open(&root)
        .unwrap()
        .attach_sources(
            "account-1",
            &meeting_id,
            vec![catalyst_meeting::ImportSource {
                path: unrelated,
                original_name: Some("recording.m4a".to_owned()),
            }],
            2,
        )
        .unwrap();
    transcription.set_resource(completed_resource(vec![current.clone()], Vec::new()));

    assert!(stop_live(&port, &started.meeting_id).await.is_err());

    let store = MeetingStore::open(&root).unwrap();
    assert_eq!(store.sources(&meeting_id).unwrap().len(), 1);
    assert_eq!(
        store.live_session(&meeting_id).unwrap().unwrap().state,
        LiveState::Finalizing
    );
    assert!(!lock(&transcription.controls).contains(&"cleanup-live"));
    assert!(current.is_file());
}

#[tokio::test]
async fn live_publication_rejects_confirmed_malformed_formal_m4a_assignments() {
    for corruption in ["wrong-role", "missing-segment", "wrong-sort"] {
        let temp = TempDir::new().unwrap();
        let root = temp.path().join("meetings");
        let recording = temp.path().join("recording.m4a");
        fs::write(&recording, b"current recording").unwrap();
        let transcription = Arc::new(FakeTranscription::new(root.clone()));
        let port = LocalBackendMeetingPort::open(
            &root,
            transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
        )
        .unwrap();
        let started = start_live(&port).await;
        let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
        attach_current_formal_m4a(&root, &meeting_id, &recording, "session-1");
        let connection = rusqlite::Connection::open(root.join("meeting-v1.sqlite3")).unwrap();
        match corruption {
            "wrong-role" => connection
                .execute(
                    "UPDATE sources SET role = 'supplement', segment_id = NULL WHERE meeting_id = ?1",
                    [meeting_id.as_str()],
                )
                .unwrap(),
            "missing-segment" => connection
                .execute(
                    "UPDATE sources SET segment_id = NULL WHERE meeting_id = ?1",
                    [meeting_id.as_str()],
                )
                .unwrap(),
            "wrong-sort" => connection
                .execute(
                    "UPDATE sources SET sort_order = 1 WHERE meeting_id = ?1",
                    [meeting_id.as_str()],
                )
                .unwrap(),
            _ => unreachable!(),
        };
        assert!(
            MeetingStore::open(&root)
                .unwrap()
                .meeting("account-1", &meeting_id)
                .unwrap()
                .sources_confirmed
        );
        transcription.set_resource(completed_resource(vec![recording.clone()], Vec::new()));

        assert!(stop_live(&port, &started.meeting_id).await.is_err());
        assert!(!lock(&transcription.controls).contains(&"cleanup-live"));
        assert!(recording.is_file());
    }
}

#[tokio::test]
async fn live_publication_idempotently_reuses_the_current_sessions_formal_m4a() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let recording = temp.path().join("recording.m4a");
    fs::write(&recording, b"current recording").unwrap();
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&port).await;
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    attach_current_formal_m4a(&root, &meeting_id, &recording, "session-1");
    transcription.set_resource(completed_resource(vec![recording], Vec::new()));

    let stopped = stop_live(&port, &started.meeting_id).await.unwrap();

    assert_eq!(stopped.recordings.len(), 1);
    assert_eq!(
        MeetingStore::open(&root)
            .unwrap()
            .sources(&meeting_id)
            .unwrap()
            .len(),
        1
    );
    assert!(lock(&transcription.controls).contains(&"cleanup-live"));
}

#[tokio::test]
async fn completed_live_runtime_transcript_does_not_hide_a_valid_recording() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let output = temp.path().join("low-level-output");
    fs::create_dir(&output).unwrap();
    let recording = output.join("recording.m4a");
    let runtime_transcript = output.join("transcript.md");
    fs::write(&recording, b"recording").unwrap();
    fs::write(&runtime_transcript, b"live draft").unwrap();

    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&port).await;
    let mut completed = completed_resource(vec![recording], Vec::new());
    completed.transcript_path = Some(runtime_transcript);
    transcription.set_resource(completed);

    let stopped = stop_live(&port, &started.meeting_id).await.unwrap();
    assert_eq!(stopped.recordings.len(), 1);
    assert_eq!(
        stopped.workflow.primary,
        MeetingPrimaryStatusResource::ReadyToGenerate
    );
}

#[tokio::test]
async fn recovery_inspects_durable_pcm_and_continues_the_same_live_session() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let original = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(&root, original as Arc<dyn MeetingTranscriptionPort>)
        .unwrap();
    let started = start_live(&port).await;
    drop(port);

    let recovered_transcription = Arc::new(FakeTranscription::new(root.clone()));
    recovered_transcription.set_inspection(MeetingTranscriptionInspectionResource {
        session_id: "session-1".to_owned(),
        source: MeetingTranscriptionSource::OfflineLive,
        state: "capture-stopped".to_owned(),
        captured_samples: 32_000,
        microphone_samples: None,
        system_samples: None,
        recoverable: true,
        error_code: None,
        failure: None,
    });
    let recovered = LocalBackendMeetingPort::open(
        &root,
        recovered_transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();

    recovered.recover().await.unwrap();

    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    let store = MeetingStore::open(&root).unwrap();
    let interrupted = store.live_session(&meeting_id).unwrap().unwrap();
    assert_eq!(interrupted.session_id, "session-1");
    assert_eq!(interrupted.state, LiveState::Interrupted);
    assert_eq!(interrupted.ended_at_ms, None);

    let resumed = recovered
        .command(
            "account-1".to_owned(),
            MeetingCommand::LiveControl {
                meeting_id: started.meeting_id,
                action: MeetingLiveAction::Resume,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        resumed.live.unwrap().state,
        catalyst_local_api::MeetingLiveStateResource::Recording
    );
    assert_eq!(
        lock(&recovered_transcription.controls).as_slice(),
        ["inspect-live", "continue-live"]
    );
    let store = MeetingStore::open(&root).unwrap();
    let resumed = store.live_session(&meeting_id).unwrap().unwrap();
    assert_eq!(resumed.session_id, "session-1");
    assert_eq!(resumed.state, LiveState::Recording);
    assert_eq!(
        store.meeting("account-1", &meeting_id).unwrap().lifecycle,
        catalyst_meeting::MeetingLifecycle::Active
    );
}

#[tokio::test]
async fn interrupted_live_can_be_explicitly_ended_without_reconnecting_capture() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let recording = temp.path().join("recording.m4a");
    fs::write(&recording, b"recording").unwrap();
    let original = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(&root, original as Arc<dyn MeetingTranscriptionPort>)
        .unwrap();
    let started = start_live(&port).await;
    drop(port);

    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    transcription.set_inspection(MeetingTranscriptionInspectionResource {
        session_id: "session-1".to_owned(),
        source: MeetingTranscriptionSource::OfflineLive,
        state: "capture-stopped".to_owned(),
        captured_samples: 32_000,
        microphone_samples: None,
        system_samples: None,
        recoverable: true,
        error_code: None,
        failure: None,
    });
    transcription.set_finalize_result(completed_resource(vec![recording], Vec::new()));
    let recovered = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    recovered.recover().await.unwrap();

    let stopped = stop_live(&recovered, &started.meeting_id).await.unwrap();
    assert_eq!(stopped.recordings.len(), 1);
    assert_eq!(
        lock(&transcription.controls).as_slice(),
        ["inspect-live", "finalize-live", "cleanup-live"]
    );
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    wait_for_live_state(&root, &meeting_id, LiveState::Completed).await;
}

#[tokio::test]
async fn failed_low_level_capture_uses_recoverable_finalization_on_stop() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let recording = temp.path().join("recording.m4a");
    fs::write(&recording, b"recording").unwrap();
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&port).await;
    transcription.set_resource(MeetingTranscriptionResource {
        session_id: Some("session-1".to_owned()),
        source: Some(MeetingTranscriptionSource::OfflineLive),
        state: MeetingTranscriptionState::Failed,
        ..MeetingTranscriptionResource::default()
    });
    transcription.set_inspection(MeetingTranscriptionInspectionResource {
        session_id: "session-1".to_owned(),
        source: MeetingTranscriptionSource::OfflineLive,
        state: "capture-stopped".to_owned(),
        captured_samples: 32_000,
        microphone_samples: None,
        system_samples: None,
        recoverable: true,
        error_code: None,
        failure: None,
    });
    transcription.set_finalize_result(completed_resource(vec![recording], Vec::new()));

    let accepted = port
        .command(
            "account-1".to_owned(),
            MeetingCommand::LiveControl {
                meeting_id: started.meeting_id.clone(),
                action: MeetingLiveAction::Stop,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        accepted.workflow.primary,
        MeetingPrimaryStatusResource::Saving
    );
    port.shutdown().await;

    assert_eq!(
        lock(&transcription.controls).as_slice(),
        ["finalize-live", "cleanup-live"]
    );
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    assert_eq!(
        MeetingStore::open(&root)
            .unwrap()
            .live_session(&meeting_id)
            .unwrap()
            .unwrap()
            .state,
        LiveState::Completed
    );
}

#[tokio::test]
async fn low_level_failure_racing_with_seal_uses_recoverable_finalization() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let recording = temp.path().join("recording.m4a");
    fs::write(&recording, b"recording").unwrap();
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&port).await;
    transcription.fail_seal_as_failed();
    transcription.set_inspection(MeetingTranscriptionInspectionResource {
        session_id: "session-1".to_owned(),
        source: MeetingTranscriptionSource::OfflineLive,
        state: "capture-stopped".to_owned(),
        captured_samples: 32_000,
        microphone_samples: None,
        system_samples: None,
        recoverable: true,
        error_code: None,
        failure: None,
    });
    transcription.set_finalize_result(completed_resource(vec![recording], Vec::new()));

    let accepted = port
        .command(
            "account-1".to_owned(),
            MeetingCommand::LiveControl {
                meeting_id: started.meeting_id.clone(),
                action: MeetingLiveAction::Stop,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        accepted.workflow.primary,
        MeetingPrimaryStatusResource::Saving
    );
    port.shutdown().await;

    assert_eq!(
        lock(&transcription.controls).as_slice(),
        ["seal-live", "finalize-live", "cleanup-live"]
    );
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    assert_eq!(
        MeetingStore::open(&root)
            .unwrap()
            .live_session(&meeting_id)
            .unwrap()
            .unwrap()
            .state,
        LiveState::Completed
    );
}

#[tokio::test]
async fn asynchronous_finish_failure_after_seal_acceptance_is_finalized_once() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let output = temp.path().join("low-level-output");
    fs::create_dir(&output).unwrap();
    let recording = output.join("recording.m4a");
    fs::write(&recording, b"recording").unwrap();
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&port).await;
    let gate = transcription.block_seal_until_released(recording.clone());
    transcription.fail_seal_after_gate();
    transcription.set_inspection(MeetingTranscriptionInspectionResource {
        session_id: "session-1".to_owned(),
        source: MeetingTranscriptionSource::OfflineLive,
        state: "capture-stopped".to_owned(),
        captured_samples: 32_000,
        microphone_samples: None,
        system_samples: None,
        recoverable: true,
        error_code: Some("meeting_live_finish_failed".to_owned()),
        failure: None,
    });
    transcription.set_finalize_result(completed_resource(vec![recording], Vec::new()));

    let accepted = port
        .command(
            "account-1".to_owned(),
            MeetingCommand::LiveControl {
                meeting_id: started.meeting_id.clone(),
                action: MeetingLiveAction::Stop,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        accepted.workflow.primary,
        MeetingPrimaryStatusResource::Saving
    );
    gate.entered.notified().await;
    gate.release.notify_one();
    port.shutdown().await;

    assert_eq!(
        lock(&transcription.controls).as_slice(),
        ["seal-live", "finalize-live", "cleanup-live"]
    );
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    assert_eq!(
        MeetingStore::open(&root)
            .unwrap()
            .live_session(&meeting_id)
            .unwrap()
            .unwrap()
            .state,
        LiveState::Completed
    );
}

#[tokio::test]
async fn shutdown_interrupts_and_flushes_live_capture_without_ending_it() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&port).await;

    port.shutdown().await;

    assert_eq!(lock(&transcription.controls).as_slice(), ["interrupt-live"]);
    let store = MeetingStore::open(&root).unwrap();
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    let live = store.live_session(&meeting_id).unwrap().unwrap();
    assert_eq!(live.state, LiveState::Interrupted);
    assert_eq!(live.ended_at_ms, None);
    assert_eq!(live.interruption_reason.as_deref(), Some("app_exit"));
    assert_eq!(
        store.meeting("account-1", &meeting_id).unwrap().lifecycle,
        catalyst_meeting::MeetingLifecycle::Interrupted
    );
}

#[tokio::test]
async fn recovery_normalizes_a_recoverable_app_exit_to_the_resume_workflow() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let active = Arc::new(FakeTranscription::new(root.clone()));
    let port =
        LocalBackendMeetingPort::open(&root, active.clone() as Arc<dyn MeetingTranscriptionPort>)
            .unwrap();
    let started = start_live(&port).await;
    port.shutdown().await;

    let recovered_transcription = Arc::new(FakeTranscription::new(root.clone()));
    recovered_transcription.set_inspection(MeetingTranscriptionInspectionResource {
        session_id: "session-1".to_owned(),
        source: MeetingTranscriptionSource::OfflineLive,
        state: "capture-stopped".to_owned(),
        captured_samples: 16_000,
        microphone_samples: None,
        system_samples: None,
        recoverable: true,
        error_code: None,
        failure: None,
    });
    let recovered = LocalBackendMeetingPort::open(
        &root,
        recovered_transcription as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();

    recovered.recover().await.unwrap();

    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    let store = MeetingStore::open(&root).unwrap();
    let live = store.live_session(&meeting_id).unwrap().unwrap();
    assert_eq!(live.state, LiveState::Interrupted);
    assert_eq!(
        live.interruption_reason.as_deref(),
        Some("live_recording_interrupted")
    );
    let detail = recovered
        .detail("account-1".to_owned(), started.meeting_id)
        .await
        .unwrap();
    assert_eq!(
        detail.workflow.primary,
        MeetingPrimaryStatusResource::RecordingInterrupted
    );
    assert!(
        detail
            .workflow
            .allowed_actions
            .contains(&MeetingAllowedActionResource::ResumeLive)
    );
    assert!(
        detail
            .workflow
            .allowed_actions
            .contains(&MeetingAllowedActionResource::StopLive)
    );
}

#[tokio::test]
async fn recovery_converts_a_recoverable_paused_capture_to_the_same_resume_workflow() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let active = Arc::new(FakeTranscription::new(root.clone()));
    let port =
        LocalBackendMeetingPort::open(&root, active.clone() as Arc<dyn MeetingTranscriptionPort>)
            .unwrap();
    let started = start_live(&port).await;
    port.command(
        "account-1".to_owned(),
        MeetingCommand::LiveControl {
            meeting_id: started.meeting_id.clone(),
            action: MeetingLiveAction::Pause,
        },
    )
    .await
    .unwrap();
    drop(port);

    let recovered_transcription = Arc::new(FakeTranscription::new(root.clone()));
    recovered_transcription.set_inspection(MeetingTranscriptionInspectionResource {
        session_id: "session-1".to_owned(),
        source: MeetingTranscriptionSource::OfflineLive,
        state: "capture-stopped".to_owned(),
        captured_samples: 32_000,
        microphone_samples: None,
        system_samples: None,
        recoverable: true,
        error_code: None,
        failure: None,
    });
    let recovered = LocalBackendMeetingPort::open(
        &root,
        recovered_transcription as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();

    recovered.recover().await.unwrap();

    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    let live = MeetingStore::open(&root)
        .unwrap()
        .live_session(&meeting_id)
        .unwrap()
        .unwrap();
    assert_eq!(live.state, LiveState::Interrupted);
    assert_eq!(
        live.interruption_reason.as_deref(),
        Some("live_recording_interrupted")
    );
}

#[tokio::test]
async fn recovery_rolls_back_an_empty_starting_capture() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let meeting_id = {
        let mut service = catalyst_meeting::MeetingService::open(&root).unwrap();
        let detail = service
            .create_live(
                "account-1",
                catalyst_meeting::MeetingTitle::new("空录音").unwrap(),
                catalyst_meeting::MeetingKind::OfflineLive,
                1,
            )
            .unwrap();
        let meeting_id = detail.meeting.meeting_id;
        service
            .record_live_session(
                "account-1",
                catalyst_meeting::LiveSessionRecord {
                    meeting_id: meeting_id.clone(),
                    session_id: "session-empty-start".to_owned(),
                    mode: catalyst_meeting::MeetingKind::OfflineLive,
                    state: LiveState::Starting,
                    started_at_ms: 2,
                    ended_at_ms: None,
                    interruption_reason: None,
                    draft_transcript_state: catalyst_meeting::DraftTranscriptState::Pending,
                    draft_transcript_error: None,
                },
            )
            .unwrap();
        meeting_id
    };
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    transcription.set_inspection(MeetingTranscriptionInspectionResource {
        session_id: "session-empty-start".to_owned(),
        source: MeetingTranscriptionSource::OfflineLive,
        state: "empty".to_owned(),
        captured_samples: 0,
        microphone_samples: None,
        system_samples: None,
        recoverable: false,
        error_code: None,
        failure: None,
    });
    let recovered =
        LocalBackendMeetingPort::open(&root, transcription as Arc<dyn MeetingTranscriptionPort>)
            .unwrap();

    recovered.recover().await.unwrap();

    assert!(matches!(
        MeetingStore::open(&root)
            .unwrap()
            .meeting("account-1", &meeting_id),
        Err(catalyst_meeting::MeetingError::NotFound)
    ));
}

#[tokio::test]
async fn recovery_marks_a_missing_nonterminal_capture_interrupted() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let active_transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        active_transcription as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = port
        .command(
            "account-1".to_owned(),
            MeetingCommand::LiveStart {
                request: MeetingLiveStartRequest {
                    kind: MeetingKindResource::OfflineLive,
                    title: Some("意外退出".to_owned()),
                },
            },
        )
        .await
        .unwrap();
    drop(port);

    let idle = Arc::new(FakeTranscription::new(root.clone()));
    let recovered =
        LocalBackendMeetingPort::open(&root, idle as Arc<dyn MeetingTranscriptionPort>).unwrap();
    recovered.recover().await.unwrap();

    let store = MeetingStore::open(&root).unwrap();
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    let meeting = store.meeting("account-1", &meeting_id).unwrap();
    assert_eq!(
        meeting.lifecycle,
        catalyst_meeting::MeetingLifecycle::Interrupted
    );
    let live = store.live_session(&meeting_id).unwrap().unwrap();
    assert_eq!(live.state, LiveState::Interrupted);
    assert_eq!(
        live.interruption_reason.as_deref(),
        Some("live_recording_unavailable")
    );
    let detail = recovered
        .detail("account-1".to_owned(), started.meeting_id)
        .await
        .unwrap();
    assert_eq!(
        detail.workflow.primary,
        MeetingPrimaryStatusResource::SaveFailed
    );
    assert!(
        !detail
            .workflow
            .allowed_actions
            .contains(&MeetingAllowedActionResource::RetryLiveSave)
    );
    assert!(
        detail
            .workflow
            .allowed_actions
            .contains(&MeetingAllowedActionResource::Trash)
    );
}

#[tokio::test]
async fn recovery_preserves_the_durable_transcription_failure_time() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let active = Arc::new(FakeTranscription::new(root.clone()));
    let port =
        LocalBackendMeetingPort::open(&root, active as Arc<dyn MeetingTranscriptionPort>).unwrap();
    let started = start_live(&port).await;
    drop(port);

    let recovered_transcription = Arc::new(FakeTranscription::new(root.clone()));
    recovered_transcription.set_inspection(MeetingTranscriptionInspectionResource {
        session_id: "session-1".to_owned(),
        source: MeetingTranscriptionSource::OfflineLive,
        state: "capture-failed".to_owned(),
        captured_samples: 32_000,
        microphone_samples: None,
        system_samples: None,
        recoverable: false,
        error_code: Some("transcription_process_failed".to_owned()),
        failure: Some(FailureSnapshotResource {
            code: "transcription_process_failed".to_owned(),
            message: "Transcription failed.".to_owned(),
            action: Some("Retry transcription.".to_owned()),
            occurred_at_ms: 4_242,
            diagnostic: None,
        }),
    });
    let recovered = LocalBackendMeetingPort::open(
        &root,
        recovered_transcription as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();

    recovered.recover().await.unwrap();

    let detail = recovered
        .detail("account-1".to_owned(), started.meeting_id.clone())
        .await
        .unwrap();
    let live_failure = detail.live.unwrap().failure.unwrap();
    assert_eq!(live_failure.code, "transcription_process_failed");
    assert_eq!(live_failure.occurred_at_ms, 4_242);
    assert_eq!(detail.workflow.failure.unwrap().occurred_at_ms, 4_242);
}

#[tokio::test]
async fn recovery_lands_a_matching_completed_low_level_session() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let output = temp.path().join("low-level-output");
    fs::create_dir(&output).unwrap();
    let recording = output.join("recording.m4a");
    fs::write(&recording, b"recording").unwrap();
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let started = {
        let port = LocalBackendMeetingPort::open(
            &root,
            transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
        )
        .unwrap();
        start_live(&port).await
    };
    transcription.set_resource(completed_resource(vec![recording], Vec::new()));
    let recovered =
        LocalBackendMeetingPort::open(&root, transcription as Arc<dyn MeetingTranscriptionPort>)
            .unwrap();

    recovered.recover().await.unwrap();

    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    wait_for_live_state(&root, &meeting_id, LiveState::Completed).await;
    let store = MeetingStore::open(&root).unwrap();
    assert_eq!(store.sources(&meeting_id).unwrap().len(), 1);
    assert!(
        store
            .meeting("account-1", &meeting_id)
            .unwrap()
            .sources_confirmed
    );
    let detail = recovered
        .detail("account-1".to_owned(), started.meeting_id)
        .await
        .unwrap();
    assert_eq!(
        detail.workflow.primary,
        MeetingPrimaryStatusResource::ReadyToGenerate
    );
}

#[tokio::test]
async fn recovery_completes_landed_finalizing_sources_without_a_low_level_session() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let recording = temp.path().join("recording-microphone.wav");
    fs::write(&recording, b"recording").unwrap();
    let meeting_id = {
        let mut service = catalyst_meeting::MeetingService::open(&root).unwrap();
        let detail = service
            .create_live(
                "account-1",
                catalyst_meeting::MeetingTitle::new("已落盘会议").unwrap(),
                catalyst_meeting::MeetingKind::OfflineLive,
                1,
            )
            .unwrap();
        let meeting_id = detail.meeting.meeting_id;
        service
            .record_live_session(
                "account-1",
                catalyst_meeting::LiveSessionRecord {
                    meeting_id: meeting_id.clone(),
                    session_id: "session-finalizing".to_owned(),
                    mode: catalyst_meeting::MeetingKind::OfflineLive,
                    state: LiveState::Finalizing,
                    started_at_ms: 2,
                    ended_at_ms: None,
                    interruption_reason: None,
                    draft_transcript_state: catalyst_meeting::DraftTranscriptState::Completed,
                    draft_transcript_error: None,
                },
            )
            .unwrap();
        let detail = service
            .attach_live_recordings(
                "account-1",
                &meeting_id,
                vec![recording],
                SegmentId::generate().unwrap(),
                3,
            )
            .unwrap();
        set_live_manifest_session(&root, &detail.sources[0], None);
        meeting_id
    };
    let idle = Arc::new(FakeTranscription::new(root.clone()));
    let recovered =
        LocalBackendMeetingPort::open(&root, idle as Arc<dyn MeetingTranscriptionPort>).unwrap();

    recovered.recover().await.unwrap();

    wait_for_live_state(&root, &meeting_id, LiveState::Completed).await;
    assert!(
        MeetingStore::open(&root)
            .unwrap()
            .meeting("account-1", &meeting_id)
            .unwrap()
            .sources_confirmed
    );
}

#[tokio::test]
async fn recovery_does_not_trust_a_corrupted_registered_formal_recording() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let recording = temp.path().join("recording-microphone.wav");
    fs::write(&recording, b"recording").unwrap();
    let (meeting_id, formal_path) = {
        let mut service = catalyst_meeting::MeetingService::open(&root).unwrap();
        let detail = service
            .create_live(
                "account-1",
                catalyst_meeting::MeetingTitle::new("损坏的正式录音").unwrap(),
                catalyst_meeting::MeetingKind::OfflineLive,
                1,
            )
            .unwrap();
        let meeting_id = detail.meeting.meeting_id;
        service
            .record_live_session(
                "account-1",
                catalyst_meeting::LiveSessionRecord {
                    meeting_id: meeting_id.clone(),
                    session_id: "session-corrupted-formal".to_owned(),
                    mode: catalyst_meeting::MeetingKind::OfflineLive,
                    state: LiveState::Finalizing,
                    started_at_ms: 2,
                    ended_at_ms: None,
                    interruption_reason: None,
                    draft_transcript_state: catalyst_meeting::DraftTranscriptState::Pending,
                    draft_transcript_error: None,
                },
            )
            .unwrap();
        let detail = service
            .attach_live_recordings(
                "account-1",
                &meeting_id,
                vec![recording],
                SegmentId::generate().unwrap(),
                3,
            )
            .unwrap();
        let source = detail
            .sources
            .iter()
            .find(|source| source.media_type == catalyst_meeting::SourceMediaType::Audio)
            .unwrap();
        set_live_manifest_session(&root, source, None);
        let formal_path = service
            .source_path("account-1", &meeting_id, &source.source_id)
            .unwrap();
        (meeting_id, formal_path)
    };
    fs::write(&formal_path, b"corrupted").unwrap();
    let idle = Arc::new(FakeTranscription::new(root.clone()));
    let recovered =
        LocalBackendMeetingPort::open(&root, idle.clone() as Arc<dyn MeetingTranscriptionPort>)
            .unwrap();

    recovered.recover().await.unwrap();

    let store = MeetingStore::open(&root).unwrap();
    let live = store.live_session(&meeting_id).unwrap().unwrap();
    assert_eq!(live.state, LiveState::Finalizing);
    assert_eq!(
        live.interruption_reason.as_deref(),
        Some("live_recording_unavailable")
    );
    assert_eq!(lock(&idle.controls).as_slice(), ["finalize-live"]);
}

#[tokio::test]
async fn recovery_finishes_an_explicitly_ended_session_from_its_durable_workspace() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let output = temp.path().join("low-level-output");
    fs::create_dir(&output).unwrap();
    let recording = output.join("recording.m4a");
    fs::write(&recording, b"recording").unwrap();
    let meeting_id = {
        let mut service = catalyst_meeting::MeetingService::open(&root).unwrap();
        let detail = service
            .create_live(
                "account-1",
                catalyst_meeting::MeetingTitle::new("结束时退出").unwrap(),
                catalyst_meeting::MeetingKind::OfflineLive,
                1,
            )
            .unwrap();
        let meeting_id = detail.meeting.meeting_id;
        service
            .record_live_session(
                "account-1",
                catalyst_meeting::LiveSessionRecord {
                    meeting_id: meeting_id.clone(),
                    session_id: "session-finalizing-workspace".to_owned(),
                    mode: catalyst_meeting::MeetingKind::OfflineLive,
                    state: LiveState::Finalizing,
                    started_at_ms: 2,
                    ended_at_ms: None,
                    interruption_reason: None,
                    draft_transcript_state: catalyst_meeting::DraftTranscriptState::Pending,
                    draft_transcript_error: None,
                },
            )
            .unwrap();
        meeting_id
    };
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    transcription.set_inspection(MeetingTranscriptionInspectionResource {
        session_id: "session-finalizing-workspace".to_owned(),
        source: MeetingTranscriptionSource::OfflineLive,
        state: "capture-stopped".to_owned(),
        captured_samples: 16_000,
        microphone_samples: None,
        system_samples: None,
        recoverable: true,
        error_code: None,
        failure: None,
    });
    transcription.set_finalize_result(completed_resource(vec![recording], Vec::new()));
    {
        let mut result = lock(&transcription.finalize_result);
        result.as_mut().unwrap().session_id = Some("session-finalizing-workspace".to_owned());
    }
    let recovered = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();

    recovered.recover().await.unwrap();

    wait_for_live_state(&root, &meeting_id, LiveState::Completed).await;
    assert_eq!(
        lock(&transcription.controls).as_slice(),
        ["finalize-live", "cleanup-live"]
    );
    assert_eq!(
        MeetingStore::open(&root)
            .unwrap()
            .sources(&meeting_id)
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn recovery_requires_and_lands_the_online_m4a() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let recording = temp.path().join("recording.m4a");
    fs::write(&recording, b"recording").unwrap();
    let meeting_id = {
        let mut service = catalyst_meeting::MeetingService::open(&root).unwrap();
        let detail = service
            .create_live(
                "account-1",
                catalyst_meeting::MeetingTitle::new("线上恢复").unwrap(),
                catalyst_meeting::MeetingKind::OnlineLive,
                1,
            )
            .unwrap();
        let meeting_id = detail.meeting.meeting_id;
        service
            .record_live_session(
                "account-1",
                catalyst_meeting::LiveSessionRecord {
                    meeting_id: meeting_id.clone(),
                    session_id: "session-online-finalizing".to_owned(),
                    mode: catalyst_meeting::MeetingKind::OnlineLive,
                    state: LiveState::Finalizing,
                    started_at_ms: 2,
                    ended_at_ms: None,
                    interruption_reason: None,
                    draft_transcript_state: catalyst_meeting::DraftTranscriptState::Pending,
                    draft_transcript_error: None,
                },
            )
            .unwrap();
        meeting_id
    };
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    transcription.set_finalize_result(MeetingTranscriptionResource {
        session_id: Some("session-online-finalizing".to_owned()),
        source: Some(MeetingTranscriptionSource::OnlineLive),
        state: MeetingTranscriptionState::Completed,
        recording_paths: vec![recording],
        recording_available: true,
        ..MeetingTranscriptionResource::default()
    });
    let recovered = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();

    recovered.recover().await.unwrap();

    let store = MeetingStore::open(&root).unwrap();
    assert_eq!(
        store.live_session(&meeting_id).unwrap().unwrap().state,
        LiveState::Completed
    );
    assert_eq!(
        store
            .sources(&meeting_id)
            .unwrap()
            .iter()
            .filter(|source| source.media_type == catalyst_meeting::SourceMediaType::Audio)
            .count(),
        1
    );
    assert_eq!(
        lock(&transcription.controls).as_slice(),
        ["finalize-live", "cleanup-live"]
    );
}

#[tokio::test]
async fn missing_recording_records_the_exact_retryable_failure() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = port
        .command(
            "account-1".to_owned(),
            MeetingCommand::LiveStart {
                request: MeetingLiveStartRequest {
                    kind: MeetingKindResource::OfflineLive,
                    title: None,
                },
            },
        )
        .await
        .unwrap();
    transcription.set_resource(MeetingTranscriptionResource {
        session_id: Some("session-1".to_owned()),
        source: Some(MeetingTranscriptionSource::OfflineLive),
        state: MeetingTranscriptionState::Completed,
        recording_paths: vec![temp.path().join("recording.m4a")],
        recording_available: true,
        ..MeetingTranscriptionResource::default()
    });

    let result = stop_live(&port, &started.meeting_id).await;

    assert!(result.is_err());
    let store = MeetingStore::open(&root).unwrap();
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    let live = store.live_session(&meeting_id).unwrap().unwrap();
    assert_eq!(live.state, LiveState::Finalizing);
    assert_eq!(
        live.interruption_reason.as_deref(),
        Some("live_recording_archive_failed")
    );
    assert!(store.sources(&meeting_id).unwrap().is_empty());
    assert!(store.active_jobs().unwrap().is_empty());
    let detail = port
        .detail("account-1".to_owned(), started.meeting_id)
        .await
        .unwrap();
    assert_eq!(
        detail.workflow.primary,
        MeetingPrimaryStatusResource::SaveFailed
    );
    assert!(
        detail
            .workflow
            .allowed_actions
            .contains(&MeetingAllowedActionResource::RetryLiveSave)
    );
}

#[tokio::test]
async fn unavailable_recording_does_not_remain_stuck_in_saving() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&port).await;
    transcription.set_resource(MeetingTranscriptionResource {
        session_id: Some("session-1".to_owned()),
        source: Some(MeetingTranscriptionSource::OfflineLive),
        state: MeetingTranscriptionState::Aborted,
        ..MeetingTranscriptionResource::default()
    });

    assert!(stop_live(&port, &started.meeting_id).await.is_err());

    let store = MeetingStore::open(&root).unwrap();
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    let live = store.live_session(&meeting_id).unwrap().unwrap();
    assert_eq!(live.state, LiveState::Finalizing);
    assert_eq!(
        live.interruption_reason.as_deref(),
        Some("live_recording_unavailable")
    );
    let detail = port
        .detail("account-1".to_owned(), started.meeting_id)
        .await
        .unwrap();
    assert_eq!(
        detail.workflow.primary,
        MeetingPrimaryStatusResource::SaveFailed
    );
    assert_eq!(
        detail.workflow.error_code.as_deref(),
        Some("live_recording_unavailable")
    );
    assert!(
        detail
            .workflow
            .allowed_actions
            .contains(&MeetingAllowedActionResource::RetryLiveSave)
    );
}

#[tokio::test]
async fn dropping_retry_caller_does_not_strand_live_publication() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let recording = temp.path().join("recording.m4a");
    fs::write(&recording, b"recording").unwrap();
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&port).await;
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    transcription.set_resource(MeetingTranscriptionResource {
        session_id: Some("session-1".to_owned()),
        source: Some(MeetingTranscriptionSource::OfflineLive),
        state: MeetingTranscriptionState::Aborted,
        ..MeetingTranscriptionResource::default()
    });
    assert!(stop_live(&port, &started.meeting_id).await.is_err());
    transcription.set_finalize_result(completed_resource(Vec::new(), Vec::new()));
    let gate = transcription.block_finalize_until_released(recording);
    let retrying = {
        let port = port.clone();
        let meeting_id = started.meeting_id.clone();
        tokio::spawn(async move {
            port.command(
                "account-1".to_owned(),
                MeetingCommand::LiveRetrySave { meeting_id },
            )
            .await
        })
    };
    gate.entered.notified().await;

    retrying.abort();
    assert!(retrying.await.unwrap_err().is_cancelled());
    gate.release.notify_one();

    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if MeetingStore::open(&root)
                .unwrap()
                .live_session(&meeting_id)
                .unwrap()
                .is_some_and(|live| live.state == LiveState::Completed)
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("server-owned retry must finish publication after caller cancellation");
    assert!(lock(&transcription.controls).contains(&"cleanup-live"));
}

#[tokio::test]
async fn a_new_live_session_starts_after_explicit_end_save_failure() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let missing = temp.path().join("recording.m4a");
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let first = start_live(&port).await;
    transcription.set_resource(completed_resource(vec![missing], Vec::new()));
    assert!(stop_live(&port, &first.meeting_id).await.is_err());

    let second = port
        .command(
            "account-1".to_owned(),
            MeetingCommand::LiveStart {
                request: MeetingLiveStartRequest {
                    kind: MeetingKindResource::OfflineLive,
                    title: None,
                },
            },
        )
        .await;
    assert!(second.is_ok());
    assert_eq!(lock(&transcription.starts).len(), 2);
    let unresolved = port
        .detail("account-1".to_owned(), first.meeting_id)
        .await
        .unwrap();

    assert_eq!(
        unresolved.workflow.primary,
        MeetingPrimaryStatusResource::SaveFailed
    );
    assert_eq!(
        unresolved.workflow.error_code.as_deref(),
        Some("live_recording_archive_failed")
    );
    assert!(
        unresolved
            .workflow
            .allowed_actions
            .contains(&MeetingAllowedActionResource::RetryLiveSave)
    );
}

#[tokio::test]
async fn a_new_live_session_is_rejected_while_an_older_recording_is_unresolved() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let first = start_live(&port).await;

    let second = port
        .command(
            "account-1".to_owned(),
            MeetingCommand::LiveStart {
                request: MeetingLiveStartRequest {
                    kind: MeetingKindResource::OfflineLive,
                    title: None,
                },
            },
        )
        .await;
    assert!(second.is_err());
    let unresolved = port
        .detail("account-1".to_owned(), first.meeting_id)
        .await
        .unwrap();
    assert_eq!(
        unresolved.workflow.primary,
        MeetingPrimaryStatusResource::Recording
    );
    assert!(
        !unresolved
            .workflow
            .allowed_actions
            .contains(&MeetingAllowedActionResource::Trash)
    );
}

#[tokio::test]
async fn zero_stable_segments_still_complete_the_live_meeting() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let output = temp.path().join("low-level-output");
    fs::create_dir(&output).unwrap();
    let recording = output.join("recording.m4a");
    fs::write(&recording, b"silence").unwrap();
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&port).await;
    transcription.set_resource(completed_resource(vec![recording], Vec::new()));

    let stopped = stop_live(&port, &started.meeting_id).await.unwrap();

    assert_eq!(stopped.recordings.len(), 1);
    assert!(stopped.transcript.is_none());
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    wait_for_live_state(&root, &meeting_id, LiveState::Completed).await;
    let store = MeetingStore::open(&root).unwrap();
    assert_eq!(
        store.meeting("account-1", &meeting_id).unwrap().lifecycle,
        catalyst_meeting::MeetingLifecycle::Ended,
    );
    assert!(
        store
            .sources(&meeting_id)
            .unwrap()
            .iter()
            .all(|source| source.role != SourceRole::LiveDraftTranscript)
    );
    assert_eq!(
        store
            .live_session(&meeting_id)
            .unwrap()
            .unwrap()
            .interruption_reason,
        None,
    );
}

#[tokio::test]
async fn retry_save_reuses_the_same_completed_session() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let missing = temp.path().join("recording.m4a");
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&port).await;
    transcription.set_resource(completed_resource(vec![missing.clone()], Vec::new()));
    assert!(stop_live(&port, &started.meeting_id).await.is_err());

    fs::write(&missing, b"recovered").unwrap();
    let retried = port
        .command(
            "account-1".to_owned(),
            MeetingCommand::LiveRetrySave {
                meeting_id: started.meeting_id.clone(),
            },
        )
        .await
        .unwrap();

    assert_eq!(retried.recordings.len(), 1);
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    wait_for_live_state(&root, &meeting_id, LiveState::Completed).await;
    let sources = MeetingStore::open(&root)
        .unwrap()
        .sources(&meeting_id)
        .unwrap();
    assert_eq!(
        sources
            .iter()
            .filter(|source| source.media_type == catalyst_meeting::SourceMediaType::Audio)
            .count(),
        1,
    );
}

#[tokio::test]
async fn retry_live_save_after_restart_finalizes_the_persisted_session_before_cleanup() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let missing = temp.path().join("recording.m4a");
    let before_restart = Arc::new(FakeTranscription::new(root.clone()));
    let first_port = LocalBackendMeetingPort::open(
        &root,
        before_restart.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&first_port).await;
    before_restart.set_resource(completed_resource(vec![missing.clone()], Vec::new()));
    assert!(stop_live(&first_port, &started.meeting_id).await.is_err());

    fs::write(&missing, b"recovered after restart").unwrap();
    let after_restart = Arc::new(FakeTranscription::new(root.clone()));
    after_restart.set_finalize_result(completed_resource(vec![missing], Vec::new()));
    let recovered_port = LocalBackendMeetingPort::open(
        &root,
        after_restart.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();

    let retried = recovered_port
        .command(
            "account-1".to_owned(),
            MeetingCommand::LiveRetrySave {
                meeting_id: started.meeting_id.clone(),
            },
        )
        .await
        .unwrap();

    assert_eq!(retried.meeting_id, started.meeting_id);
    assert_eq!(retried.recordings.len(), 1);
    assert_eq!(
        lock(&after_restart.controls).as_slice(),
        ["finalize-live", "cleanup-live"]
    );
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    let store = MeetingStore::open(&root).unwrap();
    let live = store.live_session(&meeting_id).unwrap().unwrap();
    assert_eq!(live.session_id, "session-1");
    assert_eq!(live.state, LiveState::Completed);
    assert_eq!(
        store
            .sources(&meeting_id)
            .unwrap()
            .iter()
            .filter(|source| source.media_type == catalyst_meeting::SourceMediaType::Audio)
            .count(),
        1
    );
}

#[tokio::test]
async fn cleanup_failure_does_not_revert_a_formally_completed_live_meeting() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let recording = temp.path().join("recording.m4a");
    fs::write(&recording, b"formal recording").unwrap();
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&port).await;
    transcription.set_resource(completed_resource(vec![recording], Vec::new()));
    transcription.fail_cleanup();

    let stopped = stop_live(&port, &started.meeting_id).await.unwrap();

    assert_eq!(stopped.recordings.len(), 1);
    let meeting_id = catalyst_meeting::MeetingId::parse(&started.meeting_id).unwrap();
    let store = MeetingStore::open(&root).unwrap();
    assert_eq!(
        store.live_session(&meeting_id).unwrap().unwrap().state,
        LiveState::Completed
    );
    assert_eq!(
        store.meeting("account-1", &meeting_id).unwrap().lifecycle,
        catalyst_meeting::MeetingLifecycle::Ended
    );
}

#[tokio::test]
async fn cleanup_panic_releases_the_transcription_owner() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let recording = temp.path().join("recording.m4a");
    fs::write(&recording, b"formal recording").unwrap();
    let transcription = Arc::new(FakeTranscription::new(root.clone()));
    let port = LocalBackendMeetingPort::open(
        &root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();
    let started = start_live(&port).await;
    transcription.set_resource(completed_resource(vec![recording], Vec::new()));
    transcription.panic_on_cleanup();

    stop_live(&port, &started.meeting_id).await.unwrap();
    let next = start_live(&port).await;

    assert_ne!(next.meeting_id, started.meeting_id);
    assert_eq!(lock(&transcription.starts).len(), 2);
}

async fn start_live(port: &LocalBackendMeetingPort) -> catalyst_local_api::MeetingDetailResource {
    start_live_kind(port, MeetingKindResource::OfflineLive).await
}

async fn start_live_kind(
    port: &LocalBackendMeetingPort,
    kind: MeetingKindResource,
) -> catalyst_local_api::MeetingDetailResource {
    port.command(
        "account-1".to_owned(),
        MeetingCommand::LiveStart {
            request: MeetingLiveStartRequest { kind, title: None },
        },
    )
    .await
    .unwrap()
}

async fn stop_live(
    port: &LocalBackendMeetingPort,
    meeting_id: &str,
) -> Result<catalyst_local_api::MeetingDetailResource, catalyst_local_api::MeetingPortError> {
    let accepted = port
        .command(
            "account-1".to_owned(),
            MeetingCommand::LiveControl {
                meeting_id: meeting_id.to_owned(),
                action: MeetingLiveAction::Stop,
            },
        )
        .await?;
    if accepted.workflow.primary != MeetingPrimaryStatusResource::Saving {
        return Ok(accepted);
    }
    let settled = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let detail = port
                .detail("account-1".to_owned(), meeting_id.to_owned())
                .await?;
            if detail.workflow.primary != MeetingPrimaryStatusResource::Saving {
                return Ok::<_, catalyst_local_api::MeetingPortError>(detail);
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .map_err(|_| catalyst_local_api::MeetingPortError::failed())??;
    if settled.workflow.primary == MeetingPrimaryStatusResource::SaveFailed {
        return Err(catalyst_local_api::MeetingPortError::failed());
    }
    Ok(settled)
}

fn completed_resource(
    recording_paths: Vec<PathBuf>,
    segments: Vec<MeetingTranscriptSegmentResource>,
) -> MeetingTranscriptionResource {
    completed_resource_for(MeetingTranscriptionSource::OfflineLive, recording_paths)
        .with_segments(segments)
}

trait ResourceTestExt {
    fn with_segments(self, segments: Vec<MeetingTranscriptSegmentResource>) -> Self;
}

impl ResourceTestExt for MeetingTranscriptionResource {
    fn with_segments(mut self, segments: Vec<MeetingTranscriptSegmentResource>) -> Self {
        self.segments = segments;
        self
    }
}

fn completed_resource_for(
    source: MeetingTranscriptionSource,
    recording_paths: Vec<PathBuf>,
) -> MeetingTranscriptionResource {
    MeetingTranscriptionResource {
        session_id: Some("session-1".to_owned()),
        source: Some(source),
        state: MeetingTranscriptionState::Completed,
        transcript_path: None,
        recording_paths,
        recording_available: true,
        ..MeetingTranscriptionResource::default()
    }
}

fn write_fake_transcript_evidence(resource: &MeetingTranscriptionResource) {
    if resource.state != MeetingTranscriptionState::Completed {
        return;
    }
    let Some(session_id) = resource.session_id.as_deref() else {
        return;
    };
    let Some(source) = resource.source else {
        return;
    };
    let Some(output) = resource
        .recording_paths
        .first()
        .filter(|recording| recording.is_file())
        .and_then(|recording| recording.parent())
    else {
        return;
    };
    let source = match source {
        MeetingTranscriptionSource::OfflineLive => "offline",
        MeetingTranscriptionSource::OnlineLive => "online",
        MeetingTranscriptionSource::AudioUpload => return,
    };
    fs::write(
        output.join("session.json"),
        format!(
            r#"{{"captured_end_sample":0,"sample_rate":16000,"session_id":"{session_id}","source":"{source}","state":"completed","vad_consumed_sample":0}}"#,
        ),
    )
    .unwrap();
    fs::write(output.join("segments.jsonl"), "").unwrap();
}

fn attach_current_formal_m4a(
    root: &Path,
    meeting_id: &catalyst_meeting::MeetingId,
    recording: &Path,
    session_id: &str,
) {
    let detail = catalyst_meeting::MeetingService::open(root)
        .unwrap()
        .attach_live_recordings(
            "account-1",
            meeting_id,
            vec![recording.to_owned()],
            SegmentId::generate().unwrap(),
            3,
        )
        .unwrap();
    let source = detail
        .sources
        .iter()
        .find(|source| source.media_type == SourceMediaType::Audio)
        .unwrap();
    set_live_manifest_session(root, source, Some(session_id));
}

fn set_live_manifest_session(
    root: &Path,
    source: &catalyst_meeting::SourceRecord,
    session_id: Option<&str>,
) {
    let manifest_path = root
        .join(&source.relative_path)
        .parent()
        .unwrap()
        .join("source-manifest.json");
    let mut manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
    let object = manifest.as_object_mut().unwrap();
    match session_id {
        Some(session_id) => {
            object.insert(
                "liveCaptureSessionId".to_owned(),
                serde_json::Value::String(session_id.to_owned()),
            );
        }
        None => {
            object.remove("liveCaptureSessionId");
        }
    }
    fs::write(&manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
}

async fn wait_for_live_state(
    root: &Path,
    meeting_id: &catalyst_meeting::MeetingId,
    expected: LiveState,
) {
    for _ in 0..100 {
        let state = MeetingStore::open(root)
            .unwrap()
            .live_session(meeting_id)
            .unwrap()
            .unwrap()
            .state;
        if state == expected {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("live session did not reach {expected:?}");
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

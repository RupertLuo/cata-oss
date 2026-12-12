use std::fs;
use std::sync::{Arc, Mutex};

use catalyst_core_service::LocalBackendMeetingPort;
use catalyst_local_api::{
    MeetingTranscriptSegmentResource, MeetingTranscriptionContinueRequest,
    MeetingTranscriptionInspectionResource, MeetingTranscriptionPort,
    MeetingTranscriptionPortError, MeetingTranscriptionPortFuture, MeetingTranscriptionResource,
    MeetingTranscriptionSource, MeetingTranscriptionStartRequest, MeetingTranscriptionState,
};
use catalyst_meeting::{
    DraftTranscriptState, ImportSource, LiveSessionRecord, LiveState, MeetingKind, MeetingService,
    MeetingStore, MeetingTitle, SegmentId, SourceMediaType, SourceRole,
};
use tempfile::TempDir;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::path::PathBuf;

#[cfg(unix)]
use catalyst_core_service::{LocalBackendMeetingTranscriptionPort, MeetingTranscriptionConfig};
#[cfg(unix)]
use catalyst_core_service::{MeetingProcessTerminator, TerminationFuture};
#[cfg(unix)]
use catalyst_local_api::{
    AccountSnapshot, ApiState, BootstrapSnapshot, CapabilityToken, EventJournal, ProductSnapshot,
    ProductState, RequestAuthenticator, RuntimeSnapshot,
};
#[cfg(unix)]
use tokio::process::{Child, Command};

struct FailingFinalizationPort {
    session_id: String,
    error_code: String,
}

struct CompletedFinalizationPort {
    resource: MeetingTranscriptionResource,
}

#[derive(Default)]
struct CleanupTrackingPort {
    cleanup_calls: Mutex<Vec<String>>,
}

impl MeetingTranscriptionPort for CleanupTrackingPort {
    fn status(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Ok(MeetingTranscriptionResource::idle()) })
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

    fn cleanup_live(&self, session_id: &str) -> MeetingTranscriptionPortFuture<'_, ()> {
        self.cleanup_calls
            .lock()
            .unwrap()
            .push(session_id.to_owned());
        Box::pin(async { Ok(()) })
    }
}

impl MeetingTranscriptionPort for CompletedFinalizationPort {
    fn status(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Ok(self.resource.clone()) })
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

    fn cleanup_live(&self, _session_id: &str) -> MeetingTranscriptionPortFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

impl FailingFinalizationPort {
    fn new(session_id: &str, error_code: &str) -> Self {
        Self {
            session_id: session_id.to_owned(),
            error_code: error_code.to_owned(),
        }
    }
}

impl MeetingTranscriptionPort for FailingFinalizationPort {
    fn status(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async {
            Ok(MeetingTranscriptionResource {
                session_id: Some(self.session_id.clone()),
                source: Some(MeetingTranscriptionSource::OfflineLive),
                state: MeetingTranscriptionState::Failed,
                error_code: Some(self.error_code.clone()),
                ..MeetingTranscriptionResource::default()
            })
        })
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
        let session_id = session_id.to_owned();
        Box::pin(async move {
            Ok(MeetingTranscriptionInspectionResource {
                session_id,
                source: MeetingTranscriptionSource::OfflineLive,
                state: "completed".to_owned(),
                captured_samples: 32_000,
                microphone_samples: None,
                system_samples: None,
                recoverable: false,
                error_code: Some("meeting_live_finish_failed".to_owned()),
                failure: None,
            })
        })
    }

    fn finalize_live(
        &self,
        _request: MeetingTranscriptionContinueRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Err(MeetingTranscriptionPortError::failed()) })
    }

    fn cleanup_live(&self, _session_id: &str) -> MeetingTranscriptionPortFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

#[tokio::test]
async fn failed_m4a_finish_preserves_the_low_level_error_code() {
    let fixture = finalizing_meeting_fixture("session-finish-failure");
    let transcription = Arc::new(FailingFinalizationPort::new(
        "session-finish-failure",
        "meeting_live_finish_failed",
    ));
    let port = LocalBackendMeetingPort::open(
        &fixture.root,
        transcription as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();

    port.recover().await.unwrap();

    let store = MeetingStore::open(&fixture.root).unwrap();
    let live = store.live_session(&fixture.meeting_id).unwrap().unwrap();
    assert_eq!(live.state, LiveState::Finalizing);
    assert_eq!(
        live.interruption_reason.as_deref(),
        Some("meeting_live_finish_failed")
    );
}

#[tokio::test]
async fn recovery_retains_uncommitted_transcript_evidence_after_formal_completion() {
    let fixture = formally_completed_live_fixture_with_draft_state(
        "session-cleanup-pending",
        DraftTranscriptState::Pending,
    );
    let transcription = Arc::new(CleanupTrackingPort::default());
    let port = LocalBackendMeetingPort::open(
        &fixture.root,
        transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();

    port.recover().await.unwrap();

    assert!(transcription.cleanup_calls.lock().unwrap().is_empty());
    let store = MeetingStore::open(&fixture.root).unwrap();
    assert_eq!(
        store
            .sources(&fixture.meeting_id)
            .unwrap()
            .iter()
            .filter(|source| source.media_type == SourceMediaType::Audio)
            .count(),
        1
    );
    assert_eq!(
        store
            .live_session(&fixture.meeting_id)
            .unwrap()
            .unwrap()
            .state,
        LiveState::Completed
    );
}

#[tokio::test]
async fn completed_recovery_retains_low_level_session_for_invalid_formal_m4a() {
    for corruption in [
        "missing",
        "corrupt",
        "symlink",
        "missing-provenance",
        "wrong-provenance",
    ] {
        let fixture = formally_completed_live_fixture(&format!("session-{corruption}"));
        let store = MeetingStore::open(&fixture.root).unwrap();
        let source = store.sources(&fixture.meeting_id).unwrap().remove(0);
        drop(store);
        let formal_path = fixture.root.join(&source.relative_path);
        match corruption {
            "missing" => std::fs::remove_file(&formal_path).unwrap(),
            "corrupt" => std::fs::write(&formal_path, "corrupt").unwrap(),
            "symlink" => {
                let target = fixture.output.join("symlink-target.m4a");
                std::fs::create_dir_all(target.parent().unwrap()).unwrap();
                std::fs::write(&target, "recording").unwrap();
                std::fs::remove_file(&formal_path).unwrap();
                #[cfg(unix)]
                std::os::unix::fs::symlink(&target, &formal_path).unwrap();
                #[cfg(windows)]
                std::os::windows::fs::symlink_file(&target, &formal_path).unwrap();
            }
            "wrong-provenance" => {
                set_live_manifest_session(&fixture.root, &source, Some("different-session"));
            }
            "missing-provenance" => {
                set_live_manifest_session(&fixture.root, &source, None);
            }
            _ => unreachable!(),
        }
        let transcription = Arc::new(CleanupTrackingPort::default());
        let port = LocalBackendMeetingPort::open(
            &fixture.root,
            transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
        )
        .unwrap();

        port.recover().await.unwrap();

        assert!(transcription.cleanup_calls.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn completed_recovery_cleans_valid_current_and_legacy_formal_sources() {
    for fixture in [
        formally_completed_live_fixture("session-current-cleanup"),
        formally_completed_legacy_live_fixture("session-legacy-cleanup"),
    ] {
        let expected_session = MeetingStore::open(&fixture.root)
            .unwrap()
            .live_session(&fixture.meeting_id)
            .unwrap()
            .unwrap()
            .session_id;
        let transcription = Arc::new(CleanupTrackingPort::default());
        let port = LocalBackendMeetingPort::open(
            &fixture.root,
            transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
        )
        .unwrap();

        port.recover().await.unwrap();

        assert_eq!(
            transcription.cleanup_calls.lock().unwrap().as_slice(),
            [expected_session]
        );
    }
}

#[tokio::test]
async fn online_live_requires_exact_microphone_and_system_recordings() {
    let fixture = online_finalizing_meeting_fixture("session-online-incomplete");
    let transcription = Arc::new(CompletedFinalizationPort {
        resource: completed_online_resource(
            "session-online-incomplete",
            vec![fixture.output.join("recording-microphone.wav")],
        ),
    });
    let port = LocalBackendMeetingPort::open(
        &fixture.root,
        transcription as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();

    port.recover().await.unwrap();

    let store = MeetingStore::open(&fixture.root).unwrap();
    assert!(store.sources(&fixture.meeting_id).unwrap().is_empty());
    assert_eq!(
        store
            .live_session(&fixture.meeting_id)
            .unwrap()
            .unwrap()
            .state,
        LiveState::Finalizing
    );
}

#[tokio::test]
async fn completed_recovery_land_failure_stays_finalizing_and_is_retryable() {
    let fixture = online_recording_meeting_fixture("session-online-retryable");
    let transcription = Arc::new(CompletedFinalizationPort {
        resource: completed_online_resource(
            "session-online-retryable",
            vec![fixture.output.join("recording-microphone.wav")],
        ),
    });
    let port = LocalBackendMeetingPort::open(
        &fixture.root,
        transcription as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();

    port.recover().await.unwrap();

    let store = MeetingStore::open(&fixture.root).unwrap();
    let failed = store.live_session(&fixture.meeting_id).unwrap().unwrap();
    assert_eq!(failed.state, LiveState::Finalizing);
    assert_eq!(
        failed.interruption_reason.as_deref(),
        Some("live_recording_unavailable")
    );
    drop(store);

    let mut service = MeetingService::open(&fixture.root).unwrap();
    let retried = service
        .retry_live_save("account-1", &fixture.meeting_id, 3)
        .unwrap()
        .live_session
        .unwrap();
    assert_eq!(retried.state, LiveState::Finalizing);
    assert_eq!(retried.session_id, "session-online-retryable");
    assert_eq!(retried.interruption_reason, None);
}

#[tokio::test]
async fn online_live_lands_the_single_m4a_without_a_draft() {
    let fixture = online_finalizing_meeting_fixture("session-online-complete");
    let transcription = Arc::new(CompletedFinalizationPort {
        resource: completed_online_resource(
            "session-online-complete",
            vec![fixture.output.join("recording.m4a")],
        ),
    });
    let port = LocalBackendMeetingPort::open(
        &fixture.root,
        transcription as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();

    port.recover().await.unwrap();

    let store = MeetingStore::open(&fixture.root).unwrap();
    let sources = store.sources(&fixture.meeting_id).unwrap();
    assert_eq!(sources.len(), 1);
    assert!(sources[0].segment_id.is_some());
    assert!(
        sources
            .iter()
            .all(|source| source.role == SourceRole::SegmentMaterial)
    );
    assert!(!fixture.output.join("live-draft.md").exists());
    assert_eq!(
        store
            .live_session(&fixture.meeting_id)
            .unwrap()
            .unwrap()
            .state,
        LiveState::Completed
    );
    let transcript = store
        .live_transcript_page(
            "service-recovery-test",
            "account-1",
            1,
            &fixture.meeting_id,
            None,
            100,
        )
        .unwrap();
    assert_eq!(transcript.state, DraftTranscriptState::Completed);
    assert_eq!(transcript.data.len(), 1);
    assert_eq!(transcript.data[0].text, "在线会议内容");
}

#[tokio::test]
async fn recovery_reconciles_transcript_after_recording_landed_before_commit() {
    let fixture = online_finalizing_meeting_fixture("session-transcript-crash-window");
    MeetingService::open(&fixture.root)
        .unwrap()
        .attach_live_recordings(
            "account-1",
            &fixture.meeting_id,
            vec![fixture.output.join("recording.m4a")],
            SegmentId::generate().unwrap(),
            3,
        )
        .unwrap();
    let transcription = Arc::new(CompletedFinalizationPort {
        resource: completed_online_resource(
            "session-transcript-crash-window",
            vec![fixture.output.join("recording.m4a")],
        ),
    });
    let port = LocalBackendMeetingPort::open(
        &fixture.root,
        transcription as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();

    port.recover().await.unwrap();

    let store = MeetingStore::open(&fixture.root).unwrap();
    let transcript = store
        .live_transcript_page(
            "service-recovery-test",
            "account-1",
            1,
            &fixture.meeting_id,
            None,
            100,
        )
        .unwrap();
    assert_eq!(transcript.state, DraftTranscriptState::Completed);
    assert_eq!(transcript.data[0].text, "在线会议内容");
    assert_eq!(
        store
            .live_session(&fixture.meeting_id)
            .unwrap()
            .unwrap()
            .state,
        LiveState::Completed
    );
}

#[tokio::test]
async fn transcript_persistence_failure_keeps_the_recording_and_completes_the_meeting() {
    let fixture = online_finalizing_meeting_fixture("session-transcript-retry");
    fs::write(fixture.output.join("segments.jsonl"), "not-json\n").unwrap();
    let transcription = Arc::new(CompletedFinalizationPort {
        resource: completed_online_resource(
            "session-transcript-retry",
            vec![fixture.output.join("recording.m4a")],
        ),
    });
    let port = LocalBackendMeetingPort::open(
        &fixture.root,
        transcription as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();

    port.recover().await.unwrap();

    let store = MeetingStore::open(&fixture.root).unwrap();
    let live = store.live_session(&fixture.meeting_id).unwrap().unwrap();
    assert_eq!(live.state, LiveState::Completed);
    assert_eq!(live.draft_transcript_state, DraftTranscriptState::Failed);
    assert_eq!(
        live.draft_transcript_error.as_deref(),
        Some("meeting_live_draft_transcript_persist_failed")
    );
    assert_eq!(live.interruption_reason, None);
    assert_eq!(
        store
            .sources(&fixture.meeting_id)
            .unwrap()
            .iter()
            .filter(|source| source.media_type == SourceMediaType::Audio)
            .count(),
        1
    );
    assert!(fixture.output.is_dir());
}

#[tokio::test]
async fn recovery_completes_an_already_landed_recording_when_the_draft_is_invalid() {
    let fixture = online_finalizing_meeting_fixture("session-landed-invalid-draft");
    MeetingService::open(&fixture.root)
        .unwrap()
        .attach_live_recordings(
            "account-1",
            &fixture.meeting_id,
            vec![fixture.output.join("recording.m4a")],
            SegmentId::generate().unwrap(),
            3,
        )
        .unwrap();
    fs::write(fixture.output.join("segments.jsonl"), "not-json\n").unwrap();
    let transcription = Arc::new(CompletedFinalizationPort {
        resource: completed_online_resource(
            "session-landed-invalid-draft",
            vec![fixture.output.join("recording.m4a")],
        ),
    });
    let port = LocalBackendMeetingPort::open(
        &fixture.root,
        transcription as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();

    port.recover().await.unwrap();

    let store = MeetingStore::open(&fixture.root).unwrap();
    let live = store.live_session(&fixture.meeting_id).unwrap().unwrap();
    assert_eq!(live.state, LiveState::Completed);
    assert_eq!(live.draft_transcript_state, DraftTranscriptState::Failed);
    assert_eq!(live.interruption_reason, None);
}

#[tokio::test]
async fn empty_durable_segments_are_skipped_while_valid_draft_text_is_kept() {
    let fixture = online_finalizing_meeting_fixture("session-empty-durable-segment");
    fs::write(
        fixture.output.join("segments.jsonl"),
        concat!(
            r#"{"end_sample":8000,"segment_id":"segment-empty","sequence":1,"source":"microphone","speaker":"SPK0","start_sample":0,"text":""}"#,
            "\n",
            r#"{"end_sample":16000,"segment_id":"segment-valid","sequence":2,"source":"microphone","speaker":"SPK0","start_sample":8000,"text":"仍然保留"}"#,
            "\n",
        ),
    )
    .unwrap();
    let transcription = Arc::new(CompletedFinalizationPort {
        resource: completed_online_resource(
            "session-empty-durable-segment",
            vec![fixture.output.join("recording.m4a")],
        ),
    });
    let port = LocalBackendMeetingPort::open(
        &fixture.root,
        transcription as Arc<dyn MeetingTranscriptionPort>,
    )
    .unwrap();

    port.recover().await.unwrap();

    let store = MeetingStore::open(&fixture.root).unwrap();
    let live = store.live_session(&fixture.meeting_id).unwrap().unwrap();
    assert_eq!(live.state, LiveState::Completed);
    assert_eq!(live.draft_transcript_state, DraftTranscriptState::Completed);
    let transcript = store
        .live_transcript_page(
            "service-recovery-test",
            "account-1",
            1,
            &fixture.meeting_id,
            None,
            100,
        )
        .unwrap();
    assert_eq!(transcript.data.len(), 1);
    assert_eq!(transcript.data[0].text, "仍然保留");
}

#[tokio::test]
async fn recovery_accepts_new_m4a_and_kind_specific_legacy_formal_layouts() {
    for (kind, names) in [
        (MeetingKind::OfflineLive, vec!["recording.m4a"]),
        (MeetingKind::OnlineLive, vec!["recording.m4a"]),
        (MeetingKind::OfflineLive, vec!["recording-microphone.wav"]),
        (
            MeetingKind::OnlineLive,
            vec!["recording-microphone.wav", "recording-system.wav"],
        ),
    ] {
        let fixture =
            landed_finalizing_meeting_fixture(&format!("session-valid-{kind:?}"), kind, &names);
        let transcription = Arc::new(CleanupTrackingPort::default());
        let port = LocalBackendMeetingPort::open(
            &fixture.root,
            transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
        )
        .unwrap();

        port.recover().await.unwrap();

        let store = MeetingStore::open(&fixture.root).unwrap();
        let sources = store.sources(&fixture.meeting_id).unwrap();
        let mut actual_names = sources
            .iter()
            .map(|source| source.original_name.as_str())
            .collect::<Vec<_>>();
        let mut expected_names = names;
        actual_names.sort_unstable();
        expected_names.sort_unstable();
        assert_eq!(actual_names, expected_names);
        assert!(sources.iter().all(|source| {
            source.media_type == SourceMediaType::Audio
                && source.role == SourceRole::SegmentMaterial
                && source.segment_id.is_some()
        }));
        assert!(sources.iter().all(|source| {
            source.sort_order
                == if source.original_name == "recording-system.wav" {
                    1
                } else {
                    0
                }
        }));
        assert_eq!(
            store
                .live_session(&fixture.meeting_id)
                .unwrap()
                .unwrap()
                .state,
            LiveState::Completed
        );
        assert_eq!(transcription.cleanup_calls.lock().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn recovery_rejects_mixed_partial_and_extra_formal_audio_layouts() {
    for (kind, names) in [
        (
            MeetingKind::OfflineLive,
            vec!["recording.m4a", "recording-microphone.wav"],
        ),
        (MeetingKind::OnlineLive, vec!["recording-microphone.wav"]),
        (
            MeetingKind::OnlineLive,
            vec![
                "recording-microphone.wav",
                "recording-system.wav",
                "extra.m4a",
            ],
        ),
        (
            MeetingKind::OfflineLive,
            vec!["recording-microphone.wav", "recording-system.wav"],
        ),
    ] {
        let fixture =
            landed_finalizing_meeting_fixture(&format!("session-invalid-{kind:?}"), kind, &names);
        let transcription = Arc::new(CleanupTrackingPort::default());
        let port = LocalBackendMeetingPort::open(
            &fixture.root,
            transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
        )
        .unwrap();

        port.recover().await.unwrap();

        let store = MeetingStore::open(&fixture.root).unwrap();
        let live = store.live_session(&fixture.meeting_id).unwrap().unwrap();
        assert_eq!(live.state, LiveState::Finalizing);
        assert!(transcription.cleanup_calls.lock().unwrap().is_empty());
    }
}

struct FinalizingFixture {
    _temp: TempDir,
    root: std::path::PathBuf,
    meeting_id: catalyst_meeting::MeetingId,
    output: std::path::PathBuf,
}

fn finalizing_meeting_fixture(session_id: &str) -> FinalizingFixture {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("meetings");
    let meeting_id = {
        let mut service = MeetingService::open(&root).unwrap();
        let detail = service
            .create_live(
                "account-1",
                MeetingTitle::new("封装失败恢复").unwrap(),
                MeetingKind::OfflineLive,
                1,
            )
            .unwrap();
        let meeting_id = detail.meeting.meeting_id;
        service
            .record_live_session(
                "account-1",
                LiveSessionRecord {
                    meeting_id: meeting_id.clone(),
                    session_id: session_id.to_owned(),
                    mode: MeetingKind::OfflineLive,
                    state: LiveState::Finalizing,
                    started_at_ms: 2,
                    ended_at_ms: None,
                    interruption_reason: None,
                    draft_transcript_state: DraftTranscriptState::Pending,
                    draft_transcript_error: None,
                },
            )
            .unwrap();
        meeting_id
    };
    FinalizingFixture {
        output: temp.path().join("unused-output"),
        _temp: temp,
        root,
        meeting_id,
    }
}

fn formally_completed_live_fixture(session_id: &str) -> FinalizingFixture {
    formally_completed_live_fixture_with_draft_state(session_id, DraftTranscriptState::Completed)
}

fn formally_completed_live_fixture_with_draft_state(
    session_id: &str,
    draft_transcript_state: DraftTranscriptState,
) -> FinalizingFixture {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("meetings");
    let recording = temp.path().join("recording.m4a");
    std::fs::write(&recording, "recording").unwrap();
    let meeting_id = {
        let mut service = MeetingService::open(&root).unwrap();
        let detail = service
            .create_live(
                "account-1",
                MeetingTitle::new("已完成待清理").unwrap(),
                MeetingKind::OfflineLive,
                1,
            )
            .unwrap();
        let meeting_id = detail.meeting.meeting_id;
        service
            .record_live_session(
                "account-1",
                LiveSessionRecord {
                    meeting_id: meeting_id.clone(),
                    session_id: session_id.to_owned(),
                    mode: MeetingKind::OfflineLive,
                    state: LiveState::Finalizing,
                    started_at_ms: 2,
                    ended_at_ms: None,
                    interruption_reason: None,
                    draft_transcript_state,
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
        set_live_manifest_session(&root, &detail.sources[0], Some(session_id));
        service
            .complete_live_recording("account-1", &meeting_id, 4)
            .unwrap();
        meeting_id
    };
    FinalizingFixture {
        output: temp.path().join("unused-output"),
        _temp: temp,
        root,
        meeting_id,
    }
}

#[tokio::test]
async fn recovery_rejects_confirmed_inconsistent_legacy_segment_assignments() {
    for corruption in ["segment", "role", "swapped", "duplicate", "noncontiguous"] {
        let fixture = landed_finalizing_meeting_fixture(
            &format!("session-legacy-inconsistent-{corruption}"),
            MeetingKind::OnlineLive,
            &["recording-microphone.wav", "recording-system.wav"],
        );
        let connection =
            rusqlite::Connection::open(fixture.root.join("meeting-v1.sqlite3")).unwrap();
        match corruption {
            "segment" => {
                let segment_id = SegmentId::generate().unwrap();
                connection
                    .execute(
                        "INSERT INTO segments (segment_id, meeting_id, sort_order) VALUES (?1, ?2, 1)",
                        rusqlite::params![segment_id.as_str(), fixture.meeting_id.as_str()],
                    )
                    .unwrap();
                connection
                    .execute(
                        "UPDATE sources SET segment_id = ?1 WHERE meeting_id = ?2 AND original_name = 'recording-system.wav'",
                        rusqlite::params![segment_id.as_str(), fixture.meeting_id.as_str()],
                    )
                    .unwrap();
            }
            "role" => {
                connection
                    .execute(
                        "UPDATE sources SET role = 'supplement' WHERE meeting_id = ?1 AND original_name = 'recording-system.wav'",
                        [fixture.meeting_id.as_str()],
                    )
                    .unwrap();
            }
            "swapped" => {
                connection
                    .execute(
                        "UPDATE sources SET sort_order = CASE original_name WHEN 'recording-microphone.wav' THEN 1 ELSE 0 END WHERE meeting_id = ?1",
                        [fixture.meeting_id.as_str()],
                    )
                    .unwrap();
            }
            "duplicate" => {
                connection
                    .execute(
                        "UPDATE sources SET sort_order = 0 WHERE meeting_id = ?1",
                        [fixture.meeting_id.as_str()],
                    )
                    .unwrap();
            }
            "noncontiguous" => {
                connection
                    .execute(
                        "UPDATE sources SET sort_order = 2 WHERE meeting_id = ?1 AND original_name = 'recording-system.wav'",
                        [fixture.meeting_id.as_str()],
                    )
                    .unwrap();
            }
            _ => unreachable!(),
        }
        let transcription = Arc::new(CleanupTrackingPort::default());
        let port = LocalBackendMeetingPort::open(
            &fixture.root,
            transcription.clone() as Arc<dyn MeetingTranscriptionPort>,
        )
        .unwrap();

        port.recover().await.unwrap();

        let store = MeetingStore::open(&fixture.root).unwrap();
        assert_eq!(
            store
                .live_session(&fixture.meeting_id)
                .unwrap()
                .unwrap()
                .state,
            LiveState::Finalizing
        );
        assert!(transcription.cleanup_calls.lock().unwrap().is_empty());
    }
}

fn formally_completed_legacy_live_fixture(session_id: &str) -> FinalizingFixture {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("meetings");
    let recording = temp.path().join("recording-microphone.wav");
    std::fs::write(&recording, "recording").unwrap();
    let meeting_id = {
        let mut service = MeetingService::open(&root).unwrap();
        let detail = service
            .create_live(
                "account-1",
                MeetingTitle::new("旧版已完成待清理").unwrap(),
                MeetingKind::OfflineLive,
                1,
            )
            .unwrap();
        let meeting_id = detail.meeting.meeting_id;
        service
            .record_live_session(
                "account-1",
                LiveSessionRecord {
                    meeting_id: meeting_id.clone(),
                    session_id: session_id.to_owned(),
                    mode: MeetingKind::OfflineLive,
                    state: LiveState::Finalizing,
                    started_at_ms: 2,
                    ended_at_ms: None,
                    interruption_reason: None,
                    draft_transcript_state: DraftTranscriptState::Completed,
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
        service
            .complete_live_recording("account-1", &meeting_id, 4)
            .unwrap();
        meeting_id
    };
    FinalizingFixture {
        output: temp.path().join("low-level-output"),
        _temp: temp,
        root,
        meeting_id,
    }
}

fn landed_finalizing_meeting_fixture(
    session_id: &str,
    kind: MeetingKind,
    names: &[&str],
) -> FinalizingFixture {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("meetings");
    let output = temp.path().join("formal-inputs");
    std::fs::create_dir(&output).unwrap();
    let imports: Vec<ImportSource> = names
        .iter()
        .map(|name| {
            let path = output.join(name);
            std::fs::write(&path, name).unwrap();
            ImportSource {
                path,
                original_name: None,
            }
        })
        .collect();
    let meeting_id = {
        let mut service = MeetingService::open(&root).unwrap();
        let detail = service
            .create_live(
                "account-1",
                MeetingTitle::new("正式录音布局恢复").unwrap(),
                kind,
                1,
            )
            .unwrap();
        let meeting_id = detail.meeting.meeting_id;
        service
            .record_live_session(
                "account-1",
                LiveSessionRecord {
                    meeting_id: meeting_id.clone(),
                    session_id: session_id.to_owned(),
                    mode: kind,
                    state: LiveState::Finalizing,
                    started_at_ms: 2,
                    ended_at_ms: None,
                    interruption_reason: None,
                    draft_transcript_state: DraftTranscriptState::Completed,
                    draft_transcript_error: None,
                },
            )
            .unwrap();
        let detail = service
            .attach_live_recordings(
                "account-1",
                &meeting_id,
                imports.into_iter().map(|source| source.path).collect(),
                SegmentId::generate().unwrap(),
                3,
            )
            .unwrap();
        let current = names.iter().any(|name| name.ends_with(".m4a"));
        for source in &detail.sources {
            set_live_manifest_session(&root, source, current.then_some(session_id));
        }
        meeting_id
    };
    FinalizingFixture {
        _temp: temp,
        root,
        meeting_id,
        output,
    }
}

fn set_live_manifest_session(
    root: &std::path::Path,
    source: &catalyst_meeting::SourceRecord,
    session_id: Option<&str>,
) {
    let manifest_path = root
        .join(&source.relative_path)
        .parent()
        .unwrap()
        .join("source-manifest.json");
    let mut manifest: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&manifest_path).unwrap()).unwrap();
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
    std::fs::write(&manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
}

fn online_finalizing_meeting_fixture(session_id: &str) -> FinalizingFixture {
    online_meeting_fixture(session_id, LiveState::Finalizing)
}

fn online_recording_meeting_fixture(session_id: &str) -> FinalizingFixture {
    online_meeting_fixture(session_id, LiveState::Recording)
}

fn online_meeting_fixture(session_id: &str, state: LiveState) -> FinalizingFixture {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("meetings");
    let output = temp.path().join("low-level-output");
    std::fs::create_dir(&output).unwrap();
    std::fs::write(output.join("recording-microphone.wav"), "microphone").unwrap();
    std::fs::write(output.join("recording-system.wav"), "system").unwrap();
    std::fs::write(output.join("recording.m4a"), "recording").unwrap();
    std::fs::write(
        output.join("session.json"),
        format!(
            r#"{{"captured_end_sample":16000,"sample_rate":16000,"session_id":"{session_id}","source":"online","state":"completed","vad_consumed_sample":16000}}"#,
        ),
    )
    .unwrap();
    std::fs::write(
        output.join("segments.jsonl"),
        r#"{"end_sample":16000,"segment_id":"segment-online-1","sequence":1,"source":"microphone","speaker":"SPK0","start_sample":0,"text":"在线会议内容"}
"#,
    )
    .unwrap();
    let meeting_id = {
        let mut service = MeetingService::open(&root).unwrap();
        let detail = service
            .create_live(
                "account-1",
                MeetingTitle::new("在线双轨恢复").unwrap(),
                MeetingKind::OnlineLive,
                1,
            )
            .unwrap();
        let meeting_id = detail.meeting.meeting_id;
        service
            .record_live_session(
                "account-1",
                LiveSessionRecord {
                    meeting_id: meeting_id.clone(),
                    session_id: session_id.to_owned(),
                    mode: MeetingKind::OnlineLive,
                    state,
                    started_at_ms: 2,
                    ended_at_ms: None,
                    interruption_reason: None,
                    draft_transcript_state: DraftTranscriptState::Pending,
                    draft_transcript_error: None,
                },
            )
            .unwrap();
        meeting_id
    };
    FinalizingFixture {
        _temp: temp,
        root,
        meeting_id,
        output,
    }
}

fn completed_online_resource(
    session_id: &str,
    recording_paths: Vec<std::path::PathBuf>,
) -> MeetingTranscriptionResource {
    MeetingTranscriptionResource {
        session_id: Some(session_id.to_owned()),
        source: Some(MeetingTranscriptionSource::OnlineLive),
        state: MeetingTranscriptionState::Completed,
        segments: vec![MeetingTranscriptSegmentResource {
            start_ms: 0,
            end_ms: Some(1_000),
            speaker: Some("SPK0".to_owned()),
            text: "不再生成现场草稿".to_owned(),
        }],
        recording_paths,
        recording_available: true,
        ..MeetingTranscriptionResource::default()
    }
}

#[cfg(unix)]
#[derive(Clone, Copy)]
enum DurableFixtureState {
    CaptureStopped,
    Completed,
}

#[cfg(unix)]
struct InterruptedFinishFixture {
    _temp: TempDir,
    config: MeetingTranscriptionConfig,
    output: PathBuf,
    session_id: String,
}

#[cfg(unix)]
struct RecordingPidTerminator {
    pids: Mutex<Vec<u32>>,
}

#[cfg(unix)]
impl MeetingProcessTerminator for RecordingPidTerminator {
    fn terminate_child<'a>(&'a self, _child: &'a mut Child) -> TerminationFuture<'a> {
        Box::pin(async { Err(std::io::Error::other("unexpected child termination")) })
    }

    fn terminate_pid(&self, pid: u32) -> TerminationFuture<'_> {
        self.pids.lock().unwrap().push(pid);
        Box::pin(async move {
            let status = Command::new("/bin/kill")
                .args(["-TERM", &pid.to_string()])
                .status()
                .await?;
            status
                .success()
                .then_some(())
                .ok_or_else(|| std::io::Error::other("finish termination failed"))
        })
    }
}

#[cfg(unix)]
#[tokio::test]
async fn capture_stopped_recovery_uses_one_m4a_finish() {
    let fixture = interrupted_finish_fixture(DurableFixtureState::CaptureStopped, false, false);
    let port = LocalBackendMeetingTranscriptionPort::new(fixture.config, test_api_state());

    let completed = port
        .finalize_live(MeetingTranscriptionContinueRequest {
            session_id: fixture.session_id.clone(),
        })
        .await
        .unwrap();

    assert_finished_m4a_resource(&completed, &fixture.session_id);
    assert_eq!(
        completed
            .segments
            .iter()
            .map(|segment| segment.text.as_str())
            .collect::<Vec<_>>(),
        ["中断前内容"]
    );
    assert_eq!(
        fs::read_to_string(fixture.output.join("commands.log")).unwrap(),
        "inspect-live\nfinish-live\n"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn completed_durable_recovery_does_not_shortcut_an_existing_wav() {
    let fixture = interrupted_finish_fixture(DurableFixtureState::Completed, true, false);
    let port = LocalBackendMeetingTranscriptionPort::new(fixture.config, test_api_state());

    let completed = port
        .finalize_live(MeetingTranscriptionContinueRequest {
            session_id: fixture.session_id.clone(),
        })
        .await
        .unwrap();

    assert_finished_m4a_resource(&completed, &fixture.session_id);
    assert!(fixture.output.join("recording-microphone.wav").is_file());
    assert_eq!(
        fs::read_to_string(fixture.output.join("commands.log")).unwrap(),
        "inspect-live\nfinish-live\n"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn failed_interrupted_m4a_finish_is_retryable_after_restart() {
    let fixture = interrupted_finish_fixture(DurableFixtureState::CaptureStopped, false, true);
    let first = LocalBackendMeetingTranscriptionPort::new(fixture.config.clone(), test_api_state());

    assert!(
        first
            .finalize_live(MeetingTranscriptionContinueRequest {
                session_id: fixture.session_id.clone(),
            })
            .await
            .is_err()
    );
    let failed = first.status().await.unwrap();
    assert_eq!(failed.state, MeetingTranscriptionState::Failed);
    assert_eq!(
        failed.error_code.as_deref(),
        Some("meeting_live_finish_failed")
    );
    assert!(failed.recording_paths.is_empty());
    assert!(!failed.recording_available);
    assert!(fixture.output.is_dir());
    assert!(fixture.output.join("recording-microphone.wav").is_file());
    drop(first);

    let restarted = LocalBackendMeetingTranscriptionPort::new(fixture.config, test_api_state());
    let completed = restarted
        .finalize_live(MeetingTranscriptionContinueRequest {
            session_id: fixture.session_id.clone(),
        })
        .await
        .unwrap();

    assert_finished_m4a_resource(&completed, &fixture.session_id);
    assert_eq!(
        fs::read_to_string(fixture.output.join("commands.log")).unwrap(),
        "inspect-live\nfinish-live\ninspect-live\nfinish-live\n"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn shutdown_at_interrupted_finish_claim_terminates_the_registered_child() {
    let fixture = interrupted_finish_fixture(DurableFixtureState::CaptureStopped, false, false);
    fs::write(fixture.output.join("block-finish"), "block").unwrap();
    let terminator = Arc::new(RecordingPidTerminator {
        pids: Mutex::new(Vec::new()),
    });
    let port = Arc::new(
        LocalBackendMeetingTranscriptionPort::new_with_process_terminator(
            fixture.config,
            test_api_state(),
            terminator.clone(),
        ),
    );
    let finalizing_port = Arc::clone(&port);
    let session_id = fixture.session_id.clone();
    let finalization = tokio::spawn(async move {
        finalizing_port
            .finalize_live(MeetingTranscriptionContinueRequest { session_id })
            .await
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if port.status().await.unwrap().state == MeetingTranscriptionState::Stopping {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("interrupted finish ownership claim");

    port.shutdown().await;
    assert!(
        tokio::time::timeout(std::time::Duration::from_secs(5), finalization)
            .await
            .expect("interrupted finish shutdown settlement")
            .unwrap()
            .is_err()
    );
    let terminated = terminator.pids.lock().unwrap().clone();
    assert_eq!(terminated.len(), 1);
    assert_ne!(terminated[0], 0);
    let failed = port.status().await.unwrap();
    assert_eq!(failed.state, MeetingTranscriptionState::Failed);
    assert_eq!(
        failed.error_code.as_deref(),
        Some("meeting_live_finish_failed")
    );
    assert!(failed.recording_paths.is_empty());
    assert!(!failed.recording_available);
    assert!(fixture.output.is_dir());
}

#[cfg(unix)]
#[tokio::test]
async fn dropping_the_caller_does_not_strand_an_interrupted_finish() {
    let fixture = interrupted_finish_fixture(DurableFixtureState::CaptureStopped, false, false);
    fs::write(fixture.output.join("block-finish"), "block").unwrap();
    let terminator = Arc::new(RecordingPidTerminator {
        pids: Mutex::new(Vec::new()),
    });
    let port = Arc::new(
        LocalBackendMeetingTranscriptionPort::new_with_process_terminator(
            fixture.config,
            test_api_state(),
            terminator.clone(),
        ),
    );
    let finalizing_port = Arc::clone(&port);
    let session_id = fixture.session_id.clone();
    let finalization = tokio::spawn(async move {
        finalizing_port
            .finalize_live(MeetingTranscriptionContinueRequest { session_id })
            .await
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if fixture.output.join("finish-started").is_file() {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("blocked interrupted finish start");

    finalization.abort();
    assert!(finalization.await.unwrap_err().is_cancelled());
    fs::write(fixture.output.join("release-finish"), "release").unwrap();
    let completed = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let status = port.status().await.unwrap();
            if matches!(
                status.state,
                MeetingTranscriptionState::Completed | MeetingTranscriptionState::Failed
            ) {
                return status;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("background interrupted finish settlement");
    assert_finished_m4a_resource(&completed, &fixture.session_id);

    port.shutdown().await;
    assert!(terminator.pids.lock().unwrap().is_empty());
    fs::remove_file(fixture.output.join("block-finish")).unwrap();
    fs::remove_file(fixture.output.join("release-finish")).unwrap();
    let retried = port
        .finalize_live(MeetingTranscriptionContinueRequest {
            session_id: fixture.session_id.clone(),
        })
        .await
        .unwrap();
    assert_finished_m4a_resource(&retried, &fixture.session_id);
}

#[cfg(unix)]
fn assert_finished_m4a_resource(resource: &MeetingTranscriptionResource, session_id: &str) {
    assert_eq!(resource.state, MeetingTranscriptionState::Completed);
    assert_eq!(resource.session_id.as_deref(), Some(session_id));
    assert_eq!(resource.recording_paths.len(), 1);
    assert_eq!(
        resource.recording_paths[0]
            .file_name()
            .and_then(|name| name.to_str()),
        Some("recording.m4a")
    );
    assert!(resource.recording_available);
}

#[cfg(unix)]
fn interrupted_finish_fixture(
    state: DurableFixtureState,
    existing_wav: bool,
    fail_once: bool,
) -> InterruptedFinishFixture {
    let temp = tempfile::tempdir().unwrap();
    let binary = temp.path().join("fake-interrupted-finish-live.sh");
    let config_path = temp.path().join("config.json");
    let root = temp.path().join("meeting-transcriptions-v1");
    let session_id = match state {
        DurableFixtureState::CaptureStopped => "session-capture-stopped",
        DurableFixtureState::Completed => "session-already-completed",
    }
    .to_owned();
    let output = root.join(&session_id);
    fs::create_dir_all(&output).unwrap();
    fs::write(&config_path, "{}").unwrap();
    let durable_state = match state {
        DurableFixtureState::CaptureStopped => "capture-stopped",
        DurableFixtureState::Completed => "completed",
    };
    fs::write(
        output.join("session.json"),
        format!(
            r#"{{"captured_end_sample":16000,"nano_completed_sequence":1,"sample_rate":16000,"schema_version":1,"session_id":"{session_id}","sidecar_acked_sample":16000,"source":"offline","speaker_commit_sample":16000,"state":"{durable_state}","vad_consumed_sample":16000}}"#,
        ),
    )
    .unwrap();
    fs::write(
        output.join("segments.jsonl"),
        r#"{"decoder_end_sample":16000,"decoder_start_sample":0,"end_sample":16000,"segment_id":"segment-1","sequence":1,"source":"mono","speaker":"SPK0","speaker_committed":true,"start_sample":0,"text":"中断前内容"}
"#,
    )
    .unwrap();
    if existing_wav {
        fs::write(
            output.join("recording-microphone.wav"),
            "legacy private wav",
        )
        .unwrap();
    }
    if fail_once {
        fs::write(output.join("fail-finish-once"), "fail").unwrap();
    }
    fs::write(
        &binary,
        r#"#!/bin/sh
command="$1"
shift
output=""
m4a=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output) output="$2"; shift 2 ;;
    --m4a) m4a=1; shift ;;
    *) shift ;;
  esac
done
session_id=$(basename "$output")
printf '%s\n' "$command" >> "$output/commands.log"
if [ "$command" = "inspect-live" ]; then
  state=$(sed -n 's/.*"state":"\([^"]*\)".*/\1/p' "$output/session.json")
  if [ "$state" = "completed" ]; then recoverable=false; else recoverable=true; fi
  printf '%s\n' "{\"kind\":\"live.inspection.completed\",\"sessionId\":\"$session_id\",\"source\":\"offline\",\"state\":\"$state\",\"sampleRate\":16000,\"capturedEndSample\":16000,\"monoCompleteSamples\":16000,\"microphoneCompleteSamples\":null,\"systemCompleteSamples\":null,\"recoverable\":$recoverable,\"errorCode\":null}"
  exit 0
fi
if [ "$command" = "recover-live" ] || [ "$command" = "seal-live" ]; then
  exit 91
fi
if [ "$command" = "finish-live" ]; then
  if [ "$m4a" -ne 1 ]; then exit 92; fi
  if [ -f "$output/block-finish" ]; then
    sleep 1
    printf '%s' "$$" > "$output/finish.pid"
    : > "$output/finish-started"
    trap 'exit 0' TERM
    while [ ! -f "$output/release-finish" ]; do sleep 1; done
  fi
  if [ -f "$output/fail-finish-once" ]; then
    rm "$output/fail-finish-once"
    printf '%s' 'temporary wav' > "$output/recording-microphone.wav"
    exit 4
  fi
  printf '%s' 'recording' > "$output/recording.m4a"
  printf '%s\n' "{\"captured_end_sample\":16000,\"nano_completed_sequence\":1,\"sample_rate\":16000,\"schema_version\":1,\"session_id\":\"$session_id\",\"sidecar_acked_sample\":16000,\"source\":\"offline\",\"speaker_commit_sample\":16000,\"state\":\"completed\",\"vad_consumed_sample\":16000}" > "$output/session.json"
  printf '%s\n' "{\"kind\":\"live.finished\",\"sessionId\":\"$session_id\",\"state\":\"completed\",\"manifestPath\":\"artifacts.json\",\"artifacts\":[{\"role\":\"playback\",\"source\":\"microphone\",\"path\":\"recording.m4a\"}]}"
  exit 0
fi
exit 93
"#,
    )
    .unwrap();
    let mut permissions = fs::metadata(&binary).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&binary, permissions).unwrap();
    let config = MeetingTranscriptionConfig::new(binary, config_path, root).unwrap();
    InterruptedFinishFixture {
        _temp: temp,
        config,
        output,
        session_id,
    }
}

#[cfg(unix)]
fn test_api_state() -> ApiState {
    let token = CapabilityToken::generate().unwrap();
    ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-1", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active(),
            RuntimeSnapshot::ready(36),
        ),
        EventJournal::new("service-1", 32),
    )
}

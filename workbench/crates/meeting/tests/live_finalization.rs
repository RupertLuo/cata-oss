use catalyst_meeting::{
    DraftTranscriptState, LiveSessionRecord, LiveState, MeetingKind, MeetingService, MeetingStore,
    MeetingTitle, SegmentId,
};
use tempfile::TempDir;

#[test]
fn a_precise_finalization_error_remains_retryable() {
    let temp = TempDir::new().unwrap();
    let mut store = MeetingStore::open(temp.path()).unwrap();
    let meeting = store
        .create_live_meeting(
            "account-1",
            MeetingTitle::new("精确错误恢复").unwrap(),
            MeetingKind::OfflineLive,
            10,
        )
        .unwrap();
    store
        .put_live_session(LiveSessionRecord {
            meeting_id: meeting.meeting_id.clone(),
            session_id: "session-precise-error".to_owned(),
            mode: MeetingKind::OfflineLive,
            state: LiveState::Finalizing,
            started_at_ms: 11,
            ended_at_ms: None,
            interruption_reason: Some("meeting_live_seal_failed".to_owned()),
            draft_transcript_state: DraftTranscriptState::Pending,
            draft_transcript_error: None,
        })
        .unwrap();

    let retried = store.retry_live_save(&meeting.meeting_id, 12).unwrap();

    assert_eq!(retried.state, LiveState::Finalizing);
    assert_eq!(retried.interruption_reason, None);
}

#[test]
fn completed_live_sessions_are_discoverable_for_idempotent_cleanup() {
    let temp = TempDir::new().unwrap();
    let mut store = MeetingStore::open(temp.path()).unwrap();
    let completed = store
        .create_live_meeting(
            "account-1",
            MeetingTitle::new("已完成会话").unwrap(),
            MeetingKind::OfflineLive,
            10,
        )
        .unwrap();
    store
        .put_live_session(LiveSessionRecord {
            meeting_id: completed.meeting_id.clone(),
            session_id: "session-completed".to_owned(),
            mode: MeetingKind::OfflineLive,
            state: LiveState::Finalizing,
            started_at_ms: 11,
            ended_at_ms: None,
            interruption_reason: None,
            draft_transcript_state: DraftTranscriptState::Pending,
            draft_transcript_error: None,
        })
        .unwrap();
    store
        .complete_live_recording(&completed.meeting_id, 12)
        .unwrap();
    let finalizing = store
        .create_live_meeting(
            "account-1",
            MeetingTitle::new("仍在保存").unwrap(),
            MeetingKind::OfflineLive,
            20,
        )
        .unwrap();
    store
        .put_live_session(LiveSessionRecord {
            meeting_id: finalizing.meeting_id,
            session_id: "session-finalizing".to_owned(),
            mode: MeetingKind::OfflineLive,
            state: LiveState::Finalizing,
            started_at_ms: 21,
            ended_at_ms: None,
            interruption_reason: None,
            draft_transcript_state: DraftTranscriptState::Pending,
            draft_transcript_error: None,
        })
        .unwrap();

    let sessions = store.completed_live_sessions().unwrap();

    assert_eq!(
        sessions
            .iter()
            .map(|session| session.session_id.as_str())
            .collect::<Vec<_>>(),
        ["session-completed"]
    );
}

#[test]
fn live_recording_manifests_mark_live_capture_generation() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let output = temp.path().join("output");
    std::fs::create_dir(&output).unwrap();
    let microphone = output.join("recording-microphone.wav");
    let system = output.join("recording-system.wav");
    std::fs::write(&microphone, "microphone").unwrap();
    std::fs::write(&system, "system").unwrap();
    let mut service = MeetingService::open(&root).unwrap();
    let meeting = service
        .create_live(
            "account-1",
            MeetingTitle::new("在线录音清单").unwrap(),
            MeetingKind::OnlineLive,
            10,
        )
        .unwrap();
    service
        .record_live_session(
            "account-1",
            LiveSessionRecord {
                meeting_id: meeting.meeting.meeting_id.clone(),
                session_id: "session-online-manifest".to_owned(),
                mode: MeetingKind::OnlineLive,
                state: LiveState::Finalizing,
                started_at_ms: 10,
                ended_at_ms: None,
                interruption_reason: None,
                draft_transcript_state: DraftTranscriptState::Pending,
                draft_transcript_error: None,
            },
        )
        .unwrap();

    let detail = service
        .attach_live_recordings(
            "account-1",
            &meeting.meeting.meeting_id,
            vec![microphone, system],
            SegmentId::generate().unwrap(),
            11,
        )
        .unwrap();

    assert!(detail.meeting.sources_confirmed);
    assert_eq!(detail.sources.len(), 2);
    assert_eq!(detail.sources[0].segment_id, detail.sources[1].segment_id);
    for source in detail.sources {
        let manifest_path = root
            .join(&source.relative_path)
            .parent()
            .unwrap()
            .join("source-manifest.json");
        let manifest: serde_json::Value =
            serde_json::from_slice(&std::fs::read(manifest_path).unwrap()).unwrap();
        assert_eq!(manifest["generationSource"], "liveCapture");
        assert_eq!(manifest["liveCaptureSessionId"], "session-online-manifest");
    }
}

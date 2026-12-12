use catalyst_meeting::{
    DraftTranscriptState, LiveSessionRecord, LiveState, LiveTranscriptSegment, MeetingKind,
    MeetingStore, MeetingTitle,
};
use tempfile::tempdir;

#[test]
fn long_meeting_sqlite_working_set_is_paged_and_reopenable() {
    let profile = std::env::var("CATALYST_PERFORMANCE_PROFILE").unwrap_or_else(|_| "smoke".into());
    let seed = std::env::var("CATALYST_PERFORMANCE_SEED").unwrap_or_else(|_| "1592594996".into());
    let segment_count = if profile == "stress" {
        20_000_u64
    } else {
        2_000_u64
    };
    let directory = tempdir().unwrap();
    let meeting_id = {
        let mut store = MeetingStore::open(directory.path()).unwrap();
        let meeting = store
            .create_meeting(
                "synthetic-account",
                MeetingTitle::new("Synthetic long meeting").unwrap(),
                MeetingKind::OfflineLive,
                1,
            )
            .unwrap();
        store
            .put_live_session(LiveSessionRecord {
                meeting_id: meeting.meeting_id.clone(),
                session_id: "synthetic-session".into(),
                mode: MeetingKind::OfflineLive,
                state: LiveState::Finalizing,
                started_at_ms: 2,
                ended_at_ms: None,
                interruption_reason: None,
                draft_transcript_state: DraftTranscriptState::Running,
                draft_transcript_error: None,
            })
            .unwrap();
        store
            .replace_live_transcript(
                "synthetic-account",
                &meeting.meeting_id,
                "synthetic-session",
                (0..segment_count).map(|sequence| {
                    Ok(LiveTranscriptSegment {
                        sequence,
                        start_ms: sequence * 1_000,
                        end_ms: sequence * 1_000 + 900,
                        speaker: Some(format!("S{}", sequence % 4)),
                        text: format!("synthetic-{seed}-segment-{sequence}"),
                    })
                }),
                3,
            )
            .unwrap();
        meeting.meeting_id
    };

    let store = MeetingStore::open(directory.path()).unwrap();
    let mut cursor = None;
    let mut expected_sequence = 0_u64;
    loop {
        let page = store
            .live_transcript_page(
                "synthetic-service",
                "synthetic-account",
                1,
                &meeting_id,
                cursor.as_deref(),
                200,
            )
            .unwrap();
        assert_eq!(page.state, DraftTranscriptState::Completed);
        assert!(!page.data.is_empty());
        assert!(page.data.len() <= 200);
        for segment in page.data {
            assert_eq!(segment.sequence, expected_sequence);
            expected_sequence += 1;
        }
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(expected_sequence, segment_count);
    drop(store);
    assert!(MeetingStore::open(directory.path()).is_ok());
}

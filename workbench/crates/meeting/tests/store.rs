use std::path::PathBuf;

use catalyst_meeting::{
    DraftTranscriptState, JobGoal, JobKind, JobStage, JobState, JobTurnPurpose, LiveSessionRecord,
    LiveState, LiveTranscriptSegment, MeetingError, MeetingKind, MeetingLifecycle, MeetingService,
    MeetingStore, MeetingTitle, MinuteKind, MinuteVersion, SegmentId, SourceAssignment, SourceId,
    SourceMediaType, SourceRecord, SourceRole, TranscriptRecord, VersionId,
};
use rusqlite::Connection;
use tempfile::tempdir;

fn create_meeting(
    store: &mut MeetingStore,
    account_id: &str,
    now_ms: i64,
) -> catalyst_meeting::MeetingRecord {
    store
        .create_meeting(
            account_id,
            MeetingTitle::new("产品周会").unwrap(),
            MeetingKind::Imported,
            now_ms,
        )
        .unwrap()
}

fn goal(workspace: &str) -> JobGoal {
    JobGoal::new(
        vec![MinuteKind::Detailed],
        "突出行动项",
        "gpt-5.4",
        "high",
        workspace,
        None,
    )
    .unwrap()
}

fn confirm_and_freeze_sources(store: &mut MeetingStore, meeting: &catalyst_meeting::MeetingRecord) {
    let source_id = SourceId::generate().unwrap();
    store
        .put_source(SourceRecord {
            source_id: source_id.clone(),
            meeting_id: meeting.meeting_id.clone(),
            segment_id: None,
            role: SourceRole::SegmentMaterial,
            media_type: SourceMediaType::Audio,
            original_name: "recording.wav".into(),
            relative_path: PathBuf::from("records/meeting/sources/recording/original.wav"),
            digest: "c".repeat(64),
            byte_size: 10,
            sort_order: 0,
        })
        .unwrap();
    store
        .replace_source_assignments(
            &meeting.meeting_id,
            vec![SourceAssignment {
                source_id,
                segment_id: Some(SegmentId::generate().unwrap()),
                role: SourceRole::SegmentMaterial,
                media_type: SourceMediaType::Audio,
                sort_order: 0,
            }],
            2,
        )
        .unwrap();
    store
        .freeze_sources("account-a", &meeting.meeting_id, 3)
        .unwrap();
}

#[test]
fn opens_schema_v5_with_foreign_keys_source_freeze_and_wal() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    assert_eq!(store.schema_version().unwrap(), 5);
    assert!(store.foreign_keys_enabled().unwrap());
    let meeting = create_meeting(&mut store, "account-a", 1);
    assert!(!meeting.sources_frozen);
    drop(store);

    let connection = Connection::open(dir.path().join("meeting-v1.sqlite3")).unwrap();
    let journal_mode: String = connection
        .pragma_query_value(None, "journal_mode", |row| row.get(0))
        .unwrap();
    assert_eq!(journal_mode, "wal");
}

#[test]
fn migrates_schema_v4_to_paginated_live_transcript_storage() {
    let dir = tempdir().unwrap();
    drop(MeetingStore::open(dir.path()).unwrap());
    let connection = Connection::open(dir.path().join("meeting-v1.sqlite3")).unwrap();
    connection
        .execute_batch(
            "DROP TABLE live_transcript_segments;
             PRAGMA user_version = 4;",
        )
        .unwrap();
    drop(connection);

    let store = MeetingStore::open(dir.path()).unwrap();
    assert_eq!(store.schema_version().unwrap(), 5);
    drop(store);
    let connection = Connection::open(dir.path().join("meeting-v1.sqlite3")).unwrap();
    let exists: bool = connection
        .query_row(
            "SELECT EXISTS(
                SELECT 1 FROM sqlite_master
                 WHERE type = 'table' AND name = 'live_transcript_segments'
             )",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(exists);
}

#[test]
fn failed_job_snapshot_survives_restart_and_completed_jobs_remain_empty() {
    let dir = tempdir().unwrap();
    let (failed_id, completed_id) = {
        let mut store = MeetingStore::open(dir.path()).unwrap();
        let failed_meeting = create_meeting(&mut store, "account-a", 1);
        let failed = store
            .begin_job(
                &failed_meeting.meeting_id,
                JobKind::InitialMinutes,
                JobStage::Minutes,
                goal("records/meeting/jobs/failed"),
                4,
            )
            .unwrap();
        let failed = store
            .finish_job(&failed.job_id, JobState::Failed, Some("output_invalid"), 5)
            .unwrap();

        let completed_meeting = create_meeting(&mut store, "account-a", 10);
        let completed = store
            .begin_job(
                &completed_meeting.meeting_id,
                JobKind::InitialMinutes,
                JobStage::Minutes,
                goal("records/meeting/jobs/completed"),
                13,
            )
            .unwrap();
        let completed = store
            .finish_job(&completed.job_id, JobState::Completed, None, 14)
            .unwrap();
        (failed.job_id, completed.job_id)
    };

    let store = MeetingStore::open(dir.path()).unwrap();
    let failed = store.job(&failed_id).unwrap();
    assert_eq!(failed.failure.as_ref().unwrap().version, 1);
    assert_eq!(failed.failure.as_ref().unwrap().code, "output_invalid");
    assert_eq!(failed.failure.as_ref().unwrap().occurred_at_ms, 5);
    assert!(store.job(&completed_id).unwrap().failure.is_none());
}

#[test]
fn migrates_schema_v1_sources_and_preserves_existing_rows() {
    let dir = tempdir().unwrap();
    let database = dir.path().join("meeting-v1.sqlite3");
    let connection = Connection::open(&database).unwrap();
    connection
        .execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE meetings (
                meeting_id TEXT PRIMARY KEY NOT NULL,
                account_id TEXT NOT NULL,
                title TEXT NOT NULL,
                kind TEXT NOT NULL,
                lifecycle TEXT NOT NULL,
                pre_trash_lifecycle TEXT,
                sources_confirmed INTEGER NOT NULL,
                thread_id TEXT UNIQUE,
                workspace_path TEXT,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL,
                ended_at_ms INTEGER,
                trashed_at_ms INTEGER
             ) STRICT;
             CREATE TABLE segments (
                segment_id TEXT PRIMARY KEY NOT NULL,
                meeting_id TEXT NOT NULL REFERENCES meetings(meeting_id) ON DELETE CASCADE,
                sort_order INTEGER NOT NULL
             ) STRICT;
             CREATE TABLE live_sessions (
                meeting_id TEXT PRIMARY KEY NOT NULL REFERENCES meetings(meeting_id)
                    ON DELETE CASCADE,
                session_id TEXT NOT NULL UNIQUE,
                mode TEXT NOT NULL,
                state TEXT NOT NULL,
                started_at_ms INTEGER NOT NULL,
                ended_at_ms INTEGER,
                interruption_reason TEXT
             ) STRICT;
             CREATE TABLE sources (
                source_id TEXT PRIMARY KEY NOT NULL,
                meeting_id TEXT NOT NULL REFERENCES meetings(meeting_id) ON DELETE CASCADE,
                segment_id TEXT REFERENCES segments(segment_id) ON DELETE SET NULL,
                role TEXT NOT NULL CHECK (role IN ('segmentMaterial', 'supplement')),
                media_type TEXT NOT NULL,
                original_name TEXT NOT NULL,
                relative_path TEXT NOT NULL,
                digest TEXT NOT NULL,
                byte_size INTEGER NOT NULL,
                sort_order INTEGER NOT NULL
             ) STRICT;
             INSERT INTO meetings (
                meeting_id, account_id, title, kind, lifecycle, sources_confirmed,
                created_at_ms, updated_at_ms
             ) VALUES (
                '11111111111111111111111111111111', 'account-a', '旧会议',
                'imported', 'active', 1, 1, 1
             );
             INSERT INTO sources (
                source_id, meeting_id, segment_id, role, media_type, original_name,
                relative_path, digest, byte_size, sort_order
             ) VALUES (
                '22222222222222222222222222222222',
                '11111111111111111111111111111111',
                NULL, 'supplement', 'document', 'notes.pdf',
                'records/meeting/sources/source/original.pdf',
                'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                10, 0
             );
             PRAGMA user_version = 1;",
        )
        .unwrap();
    drop(connection);

    let store = MeetingStore::open(dir.path()).unwrap();
    assert_eq!(store.schema_version().unwrap(), 5);
    let meeting_id =
        catalyst_meeting::MeetingId::parse("11111111111111111111111111111111").unwrap();
    let meeting = store.meeting("account-a", &meeting_id).unwrap();
    assert!(!meeting.sources_frozen);
    assert_eq!(store.sources(&meeting_id).unwrap().len(), 1);
}

#[test]
fn migrates_schema_v2_live_session_draft_state_without_losing_the_session() {
    let dir = tempdir().unwrap();
    let database = dir.path().join("meeting-v1.sqlite3");
    let connection = Connection::open(&database).unwrap();
    connection
        .execute_batch(
            "CREATE TABLE live_sessions (
                meeting_id TEXT PRIMARY KEY NOT NULL,
                session_id TEXT NOT NULL UNIQUE,
                mode TEXT NOT NULL,
                state TEXT NOT NULL,
                started_at_ms INTEGER NOT NULL,
                ended_at_ms INTEGER,
                interruption_reason TEXT
             ) STRICT;
             INSERT INTO live_sessions (
                meeting_id, session_id, mode, state, started_at_ms
             ) VALUES (
                '11111111111111111111111111111111',
                'funasr-session-existing',
                'offlineLive',
                'interrupted',
                10
             );
             PRAGMA user_version = 2;",
        )
        .unwrap();
    drop(connection);

    let store = MeetingStore::open(dir.path()).unwrap();
    assert_eq!(store.schema_version().unwrap(), 5);
    let meeting_id =
        catalyst_meeting::MeetingId::parse("11111111111111111111111111111111").unwrap();
    let live = store.live_session(&meeting_id).unwrap().unwrap();
    assert_eq!(live.session_id, "funasr-session-existing");
    assert_eq!(live.draft_transcript_state, DraftTranscriptState::Pending);
    assert_eq!(live.draft_transcript_error, None);
}

#[test]
fn interrupted_job_remains_the_only_active_job_and_continues_in_place() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    let meeting = create_meeting(&mut store, "account-a", 1);
    let first = store
        .begin_job(
            &meeting.meeting_id,
            JobKind::InitialMinutes,
            JobStage::HighQualityTranscript,
            goal("meeting-runs/job-a"),
            10,
        )
        .unwrap();

    assert!(matches!(
        store.begin_job(
            &meeting.meeting_id,
            JobKind::AiEdit,
            JobStage::Minutes,
            goal("meeting-runs/job-b"),
            11,
        ),
        Err(MeetingError::ActiveJob)
    ));
    store.interrupt_job(&first.job_id, "app_exit", 12).unwrap();
    assert!(matches!(
        store.begin_job(
            &meeting.meeting_id,
            JobKind::AiEdit,
            JobStage::Minutes,
            goal("meeting-runs/job-c"),
            13,
        ),
        Err(MeetingError::ActiveJob)
    ));
    assert_eq!(
        store.continue_job(&first.job_id, 14).unwrap().job_id,
        first.job_id
    );
    store
        .finish_job(&first.job_id, JobState::Completed, None, 15)
        .unwrap();
    assert!(
        store
            .begin_job(
                &meeting.meeting_id,
                JobKind::AiEdit,
                JobStage::Minutes,
                goal("meeting-runs/job-d"),
                16,
            )
            .is_ok()
    );
}

#[test]
fn latest_job_preserves_a_terminal_failure_without_making_it_active() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    let meeting = create_meeting(&mut store, "account-a", 1);
    let job = store
        .begin_job(
            &meeting.meeting_id,
            JobKind::InitialMinutes,
            JobStage::Minutes,
            goal("meeting-runs/job-a"),
            2,
        )
        .unwrap();
    store
        .finish_job(&job.job_id, JobState::Failed, Some("output_invalid"), 3)
        .unwrap();

    assert!(store.active_job(&meeting.meeting_id).unwrap().is_none());
    let latest = store.latest_job(&meeting.meeting_id).unwrap().unwrap();
    assert_eq!(latest.job_id, job.job_id);
    assert_eq!(latest.state, JobState::Failed);
    assert_eq!(latest.error_code.as_deref(), Some("output_invalid"));
}

#[test]
fn cleanup_jobs_includes_every_failed_job() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    let meeting = create_meeting(&mut store, "account-a", 1);
    let failed = store
        .begin_job(
            &meeting.meeting_id,
            JobKind::InitialMinutes,
            JobStage::Minutes,
            goal("meeting-runs/job-failed"),
            2,
        )
        .unwrap();
    store
        .finish_job(
            &failed.job_id,
            JobState::Failed,
            Some("meeting_outputs_invalid"),
            3,
        )
        .unwrap();
    let abandoned = store
        .begin_job(
            &meeting.meeting_id,
            JobKind::InitialMinutes,
            JobStage::Minutes,
            goal("meeting-runs/job-abandoned"),
            4,
        )
        .unwrap();
    store.abandon_job(&abandoned.job_id, 5).unwrap();

    let cleanup_ids = store
        .cleanup_jobs()
        .unwrap()
        .into_iter()
        .map(|job| job.job_id)
        .collect::<Vec<_>>();

    assert!(cleanup_ids.contains(&failed.job_id));
    assert!(cleanup_ids.contains(&abandoned.job_id));
}

#[test]
fn abandoning_before_formal_output_unfreezes_sources() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    let meeting = create_meeting(&mut store, "account-a", 1);
    confirm_and_freeze_sources(&mut store, &meeting);
    let job = store
        .begin_job(
            &meeting.meeting_id,
            JobKind::InitialMinutes,
            JobStage::HighQualityTranscript,
            goal("meeting-runs/job-a"),
            4,
        )
        .unwrap();

    let abandoned = store.abandon_job(&job.job_id, 5).unwrap();

    assert_eq!(abandoned.state, JobState::Failed);
    assert_eq!(abandoned.error_code.as_deref(), Some("user_abandoned"));
    assert!(
        !store
            .meeting("account-a", &meeting.meeting_id)
            .unwrap()
            .sources_frozen
    );
}

#[test]
fn abandoning_after_transcript_publication_keeps_sources_frozen() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    let meeting = create_meeting(&mut store, "account-a", 1);
    confirm_and_freeze_sources(&mut store, &meeting);
    let job = store
        .begin_job(
            &meeting.meeting_id,
            JobKind::InitialMinutes,
            JobStage::HighQualityTranscript,
            goal("meeting-runs/job-a"),
            4,
        )
        .unwrap();
    store
        .put_transcript(TranscriptRecord {
            meeting_id: meeting.meeting_id.clone(),
            markdown_relative_path: PathBuf::from("records/m/transcript/final/transcript.md"),
            markdown_digest: "a".repeat(64),
            markdown_byte_size: 12,
            json_relative_path: PathBuf::from("records/m/transcript/final/transcript.json"),
            json_digest: "b".repeat(64),
            json_byte_size: 24,
            job_id: Some(job.job_id.clone()),
            turn_id: Some("turn-transcript".into()),
            created_at_ms: 5,
            modified_at_ms: 5,
        })
        .unwrap();

    store.abandon_job(&job.job_id, 6).unwrap();

    assert!(
        store
            .meeting("account-a", &meeting.meeting_id)
            .unwrap()
            .sources_frozen
    );
}

#[test]
fn binds_exactly_one_hidden_thread_and_workspace() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    let meeting = create_meeting(&mut store, "account-a", 1);
    assert_eq!(
        store
            .meeting("account-a", &meeting.meeting_id)
            .unwrap()
            .thread_id,
        None
    );

    let first_workspace = dir.path().join("cw/one/w");
    let second_workspace = dir.path().join("cw/two/w");
    store
        .bind_thread(
            "account-a",
            &meeting.meeting_id,
            "thread-1",
            first_workspace.to_str().unwrap(),
            2,
        )
        .unwrap();
    assert!(matches!(
        store.bind_thread(
            "account-a",
            &meeting.meeting_id,
            "thread-2",
            second_workspace.to_str().unwrap(),
            3,
        ),
        Err(MeetingError::ThreadAlreadyBound)
    ));
}

#[test]
fn account_scope_and_lifecycle_are_authoritative() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    let first = create_meeting(&mut store, "account-a", 1);
    let second = create_meeting(&mut store, "account-b", 2);

    assert_eq!(
        store.list_meetings("account-a", false, "").unwrap().len(),
        1
    );
    assert!(matches!(
        store.meeting("account-b", &first.meeting_id),
        Err(MeetingError::NotFound)
    ));
    store.trash("account-a", &first.meeting_id, 3).unwrap();
    assert!(
        store
            .list_meetings("account-a", false, "")
            .unwrap()
            .is_empty()
    );
    assert_eq!(store.list_meetings("account-a", true, "").unwrap().len(), 1);
    store.restore("account-a", &first.meeting_id, 4).unwrap();
    assert_eq!(
        store
            .meeting("account-a", &first.meeting_id)
            .unwrap()
            .lifecycle,
        MeetingLifecycle::Active
    );
    assert_eq!(
        store.list_meetings("account-b", false, "").unwrap()[0].meeting_id,
        second.meeting_id
    );
}

#[test]
fn rename_changes_only_title_and_updated_time() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    let before = create_meeting(&mut store, "account-a", 10);
    let workspace = dir.path().join("cw/meeting/workspace");
    store
        .bind_thread(
            "account-a",
            &before.meeting_id,
            "thread-1",
            workspace.to_str().unwrap(),
            11,
        )
        .unwrap();
    let source_count = store.sources(&before.meeting_id).unwrap().len();

    let after = store
        .rename(
            "account-a",
            &before.meeting_id,
            MeetingTitle::new("董事会复盘").unwrap(),
            50,
        )
        .unwrap();

    assert_eq!(after.title.as_str(), "董事会复盘");
    assert_eq!(after.updated_at_ms, 50);
    assert_eq!(after.meeting_id, before.meeting_id);
    assert_eq!(after.thread_id.as_deref(), Some("thread-1"));
    assert_eq!(
        store.sources(&before.meeting_id).unwrap().len(),
        source_count
    );
}

#[test]
fn list_order_uses_meeting_creation_time_not_recent_mutation_time() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    let old = create_meeting(&mut store, "account-a", 10);
    let new = create_meeting(&mut store, "account-a", 20);
    store
        .rename(
            "account-a",
            &old.meeting_id,
            MeetingTitle::new("更新过名称的旧会议").unwrap(),
            30,
        )
        .unwrap();

    let listed_ids = store
        .list_meetings("account-a", false, "")
        .unwrap()
        .into_iter()
        .map(|meeting| meeting.meeting_id)
        .collect::<Vec<_>>();

    assert_eq!(listed_ids, vec![new.meeting_id, old.meeting_id]);
}

#[test]
fn interrupted_live_capture_resumes_in_place_without_ending_the_meeting() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    let meeting = store
        .create_meeting(
            "account-a",
            MeetingTitle::new("现场会议").unwrap(),
            MeetingKind::OfflineLive,
            10,
        )
        .unwrap();
    store
        .put_live_session(LiveSessionRecord {
            meeting_id: meeting.meeting_id.clone(),
            session_id: "session-resume".to_owned(),
            mode: MeetingKind::OfflineLive,
            state: LiveState::Recording,
            started_at_ms: 11,
            ended_at_ms: None,
            interruption_reason: None,
            draft_transcript_state: DraftTranscriptState::Running,
            draft_transcript_error: None,
        })
        .unwrap();

    let interrupted = store
        .interrupt_live_capture(&meeting.meeting_id, "app_exit", 20)
        .unwrap();
    assert_eq!(interrupted.state, LiveState::Interrupted);
    assert_eq!(interrupted.ended_at_ms, None);
    assert_eq!(interrupted.interruption_reason.as_deref(), Some("app_exit"));
    assert_eq!(
        store
            .meeting("account-a", &meeting.meeting_id)
            .unwrap()
            .lifecycle,
        MeetingLifecycle::Interrupted
    );

    let resumed = store.resume_live_capture(&meeting.meeting_id, 30).unwrap();
    assert_eq!(resumed.session_id, "session-resume");
    assert_eq!(resumed.state, LiveState::Recording);
    assert_eq!(resumed.ended_at_ms, None);
    assert_eq!(resumed.interruption_reason, None);
    assert_eq!(
        resumed.draft_transcript_state,
        DraftTranscriptState::Running
    );
    assert_eq!(
        store
            .meeting("account-a", &meeting.meeting_id)
            .unwrap()
            .lifecycle,
        MeetingLifecycle::Active
    );
}

#[test]
fn live_transcript_is_account_scoped_paged_and_reopenable() {
    let dir = tempdir().unwrap();
    let (meeting_id, foreign_meeting_id) = {
        let mut store = MeetingStore::open(dir.path()).unwrap();
        let meeting = store
            .create_meeting(
                "account-a",
                MeetingTitle::new("长会议").unwrap(),
                MeetingKind::OfflineLive,
                10,
            )
            .unwrap();
        store
            .put_live_session(LiveSessionRecord {
                meeting_id: meeting.meeting_id.clone(),
                session_id: "session-history".to_owned(),
                mode: MeetingKind::OfflineLive,
                state: LiveState::Finalizing,
                started_at_ms: 11,
                ended_at_ms: None,
                interruption_reason: None,
                draft_transcript_state: DraftTranscriptState::Running,
                draft_transcript_error: None,
            })
            .unwrap();
        store
            .replace_live_transcript(
                "account-a",
                &meeting.meeting_id,
                "session-history",
                (0..5).map(|sequence| {
                    Ok(LiveTranscriptSegment {
                        sequence,
                        start_ms: sequence * 1_000,
                        end_ms: sequence * 1_000 + 900,
                        speaker: Some("SPK0".to_owned()),
                        text: format!("{sequence}-{}", "x".repeat(400_000)),
                    })
                }),
                20,
            )
            .unwrap();
        let foreign_meeting = store
            .create_meeting(
                "account-a",
                MeetingTitle::new("另一场会议").unwrap(),
                MeetingKind::OfflineLive,
                30,
            )
            .unwrap();
        store
            .put_live_session(LiveSessionRecord {
                meeting_id: foreign_meeting.meeting_id.clone(),
                session_id: "session-foreign-meeting".to_owned(),
                mode: MeetingKind::OfflineLive,
                state: LiveState::Finalizing,
                started_at_ms: 31,
                ended_at_ms: None,
                interruption_reason: None,
                draft_transcript_state: DraftTranscriptState::Running,
                draft_transcript_error: None,
            })
            .unwrap();
        store
            .replace_live_transcript(
                "account-a",
                &foreign_meeting.meeting_id,
                "session-foreign-meeting",
                (0..3).map(|sequence| {
                    Ok(LiveTranscriptSegment {
                        sequence,
                        start_ms: sequence * 1_000,
                        end_ms: sequence * 1_000 + 900,
                        speaker: None,
                        text: format!("foreign-{sequence}"),
                    })
                }),
                40,
            )
            .unwrap();
        (meeting.meeting_id, foreign_meeting.meeting_id)
    };

    let store = MeetingStore::open(dir.path()).unwrap();
    let first = store
        .live_transcript_page("service-1", "account-a", 7, &meeting_id, None, 5)
        .unwrap();
    assert_eq!(first.state, DraftTranscriptState::Completed);
    assert_eq!(
        first
            .data
            .iter()
            .map(|segment| segment.sequence)
            .collect::<Vec<_>>(),
        [0, 1]
    );
    let first_cursor = first.next_cursor.clone().unwrap();
    let second = store
        .live_transcript_page(
            "service-1",
            "account-a",
            7,
            &meeting_id,
            first.next_cursor.as_deref(),
            2,
        )
        .unwrap();
    assert_eq!(
        second
            .data
            .iter()
            .map(|segment| segment.sequence)
            .collect::<Vec<_>>(),
        [2, 3]
    );
    assert!(second.next_cursor.is_some());
    let final_page = store
        .live_transcript_page(
            "service-1",
            "account-a",
            7,
            &meeting_id,
            second.next_cursor.as_deref(),
            5,
        )
        .unwrap();
    assert_eq!(
        final_page
            .data
            .iter()
            .map(|segment| segment.sequence)
            .collect::<Vec<_>>(),
        [4]
    );
    assert!(final_page.next_cursor.is_none());
    assert!(matches!(
        store.live_transcript_page("service-1", "account-a", 7, &meeting_id, Some("invalid"), 2),
        Err(MeetingError::InvalidRecord)
    ));
    assert!(matches!(
        store.live_transcript_page(
            "service-1",
            "account-a",
            8,
            &meeting_id,
            Some(&first_cursor),
            2,
        ),
        Err(MeetingError::InvalidRecord)
    ));
    assert!(matches!(
        store.live_transcript_page(
            "service-2",
            "account-a",
            7,
            &meeting_id,
            Some(&first_cursor),
            2,
        ),
        Err(MeetingError::InvalidRecord)
    ));
    assert!(matches!(
        store.live_transcript_page(
            "service-1",
            "account-b",
            7,
            &meeting_id,
            Some(&first_cursor),
            2,
        ),
        Err(MeetingError::NotFound)
    ));
    assert!(matches!(
        store.live_transcript_page(
            "service-1",
            "account-a",
            7,
            &foreign_meeting_id,
            Some(&first_cursor),
            2,
        ),
        Err(MeetingError::InvalidRecord)
    ));

    let legacy_cursor = serde_json::to_vec(&serde_json::json!({
        "accountId": "account-a",
        "meetingId": meeting_id.as_str(),
        "sessionId": "session-history",
        "afterSequence": 1,
    }))
    .unwrap()
    .iter()
    .map(|byte| format!("{byte:02x}"))
    .collect::<String>();
    assert!(matches!(
        store.live_transcript_page(
            "service-1",
            "account-a",
            7,
            &meeting_id,
            Some(&legacy_cursor),
            2,
        ),
        Err(MeetingError::InvalidRecord)
    ));

    let cursor_bytes = first_cursor
        .as_bytes()
        .chunks_exact(2)
        .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
        .collect::<Vec<_>>();
    let mut foreign_session_cursor: serde_json::Value =
        serde_json::from_slice(&cursor_bytes).unwrap();
    foreign_session_cursor["sessionId"] = serde_json::json!("session-foreign");
    let foreign_session_cursor = serde_json::to_vec(&foreign_session_cursor)
        .unwrap()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    assert!(matches!(
        store.live_transcript_page(
            "service-1",
            "account-a",
            7,
            &meeting_id,
            Some(&foreign_session_cursor),
            2,
        ),
        Err(MeetingError::InvalidRecord)
    ));
}

#[test]
fn incomplete_live_transcript_batches_remain_unaccepted_and_retryable() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    let meeting = store
        .create_meeting(
            "account-a",
            MeetingTitle::new("可恢复会议").unwrap(),
            MeetingKind::OfflineLive,
            10,
        )
        .unwrap();
    store
        .put_live_session(LiveSessionRecord {
            meeting_id: meeting.meeting_id.clone(),
            session_id: "session-retry-history".to_owned(),
            mode: MeetingKind::OfflineLive,
            state: LiveState::Finalizing,
            started_at_ms: 11,
            ended_at_ms: None,
            interruption_reason: None,
            draft_transcript_state: DraftTranscriptState::Running,
            draft_transcript_error: None,
        })
        .unwrap();
    let interrupted = (0..300).map(|sequence| {
        if sequence == 260 {
            Err(MeetingError::InvalidRecord)
        } else {
            Ok(LiveTranscriptSegment {
                sequence,
                start_ms: sequence * 1_000,
                end_ms: sequence * 1_000 + 900,
                speaker: None,
                text: format!("segment-{sequence}"),
            })
        }
    });
    assert!(
        store
            .replace_live_transcript(
                "account-a",
                &meeting.meeting_id,
                "session-retry-history",
                interrupted,
                20,
            )
            .is_err()
    );
    let unaccepted = store
        .live_transcript_page("service-1", "account-a", 1, &meeting.meeting_id, None, 100)
        .unwrap();
    assert_eq!(unaccepted.state, DraftTranscriptState::Running);
    assert!(unaccepted.data.is_empty());

    store
        .replace_live_transcript(
            "account-a",
            &meeting.meeting_id,
            "session-retry-history",
            (0..2).map(|sequence| {
                Ok(LiveTranscriptSegment {
                    sequence,
                    start_ms: sequence * 1_000,
                    end_ms: sequence * 1_000 + 900,
                    speaker: None,
                    text: format!("retry-{sequence}"),
                })
            }),
            30,
        )
        .unwrap();
    let accepted = store
        .live_transcript_page("service-1", "account-a", 1, &meeting.meeting_id, None, 100)
        .unwrap();
    assert_eq!(accepted.state, DraftTranscriptState::Completed);
    assert_eq!(accepted.data.len(), 2);
}

#[test]
fn only_explicit_finalization_completes_a_live_meeting() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    let meeting = store
        .create_meeting(
            "account-a",
            MeetingTitle::new("现场会议").unwrap(),
            MeetingKind::OnlineLive,
            10,
        )
        .unwrap();
    store
        .put_live_session(LiveSessionRecord {
            meeting_id: meeting.meeting_id.clone(),
            session_id: "session-finish".to_owned(),
            mode: MeetingKind::OnlineLive,
            state: LiveState::Finalizing,
            started_at_ms: 11,
            ended_at_ms: None,
            interruption_reason: Some("app_exit".to_owned()),
            draft_transcript_state: DraftTranscriptState::Running,
            draft_transcript_error: None,
        })
        .unwrap();

    let finalizing = store
        .begin_live_finalization(&meeting.meeting_id, 20)
        .unwrap();
    assert_eq!(finalizing.state, LiveState::Finalizing);
    assert_eq!(finalizing.interruption_reason, None);
    assert_eq!(
        store
            .meeting("account-a", &meeting.meeting_id)
            .unwrap()
            .lifecycle,
        MeetingLifecycle::Active
    );

    let completed = store
        .complete_live_recording(&meeting.meeting_id, 30)
        .unwrap();
    assert_eq!(completed.state, LiveState::Completed);
    assert_eq!(completed.ended_at_ms, Some(30));
    let meeting = store.meeting("account-a", &meeting.meeting_id).unwrap();
    assert_eq!(meeting.lifecycle, MeetingLifecycle::Ended);
    assert_eq!(meeting.ended_at_ms, Some(30));
}

#[test]
fn draft_transcript_progress_is_independent_from_capture_state() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    let meeting = store
        .create_meeting(
            "account-a",
            MeetingTitle::new("现场会议").unwrap(),
            MeetingKind::OfflineLive,
            10,
        )
        .unwrap();
    store
        .put_live_session(LiveSessionRecord {
            meeting_id: meeting.meeting_id.clone(),
            session_id: "session-draft".to_owned(),
            mode: MeetingKind::OfflineLive,
            state: LiveState::Recording,
            started_at_ms: 11,
            ended_at_ms: None,
            interruption_reason: None,
            draft_transcript_state: DraftTranscriptState::Pending,
            draft_transcript_error: None,
        })
        .unwrap();

    let running = store
        .update_live_draft_state(&meeting.meeting_id, DraftTranscriptState::Running, None, 12)
        .unwrap();
    assert_eq!(running.state, LiveState::Recording);
    assert_eq!(
        running.draft_transcript_state,
        DraftTranscriptState::Running
    );

    let failed = store
        .update_live_draft_state(
            &meeting.meeting_id,
            DraftTranscriptState::Failed,
            Some("draft_runtime_interrupted"),
            13,
        )
        .unwrap();
    assert_eq!(failed.state, LiveState::Recording);
    assert_eq!(
        failed.draft_transcript_error.as_deref(),
        Some("draft_runtime_interrupted")
    );
    assert!(matches!(
        store.update_live_draft_state(
            &meeting.meeting_id,
            DraftTranscriptState::Completed,
            None,
            14,
        ),
        Err(MeetingError::InvalidTransition)
    ));

    store
        .begin_live_finalization(&meeting.meeting_id, 15)
        .unwrap();
    store
        .update_live_draft_state(&meeting.meeting_id, DraftTranscriptState::Running, None, 16)
        .unwrap();
    let completed = store
        .update_live_draft_state(
            &meeting.meeting_id,
            DraftTranscriptState::Completed,
            None,
            17,
        )
        .unwrap();
    assert_eq!(
        completed.draft_transcript_state,
        DraftTranscriptState::Completed
    );
    assert_eq!(completed.draft_transcript_error, None);
}

#[test]
fn finalizing_live_blocks_another_until_saving_fails() {
    let dir = tempdir().unwrap();
    let mut service = MeetingService::open(dir.path()).unwrap();
    let first = service
        .create_live(
            "account-a",
            MeetingTitle::new("第一场").unwrap(),
            MeetingKind::OfflineLive,
            10,
        )
        .unwrap();
    assert!(matches!(
        service.create_live(
            "account-a",
            MeetingTitle::new("第二场").unwrap(),
            MeetingKind::OnlineLive,
            11,
        ),
        Err(MeetingError::ActiveLiveSession)
    ));
    assert_eq!(
        service.list_meetings("account-a", false, "").unwrap().len(),
        1
    );

    service
        .record_live_session(
            "account-a",
            LiveSessionRecord {
                meeting_id: first.meeting.meeting_id.clone(),
                session_id: "session-one-live".to_owned(),
                mode: MeetingKind::OfflineLive,
                state: LiveState::Starting,
                started_at_ms: 12,
                ended_at_ms: None,
                interruption_reason: None,
                draft_transcript_state: DraftTranscriptState::Pending,
                draft_transcript_error: None,
            },
        )
        .unwrap();
    service
        .begin_live_finalization("account-a", &first.meeting.meeting_id, 13)
        .unwrap();
    assert!(matches!(
        service.resume_live_capture("account-a", &first.meeting.meeting_id, 14),
        Err(MeetingError::InvalidTransition)
    ));
    assert!(matches!(
        service.create_live(
            "account-a",
            MeetingTitle::new("第二场").unwrap(),
            MeetingKind::OnlineLive,
            15,
        ),
        Err(MeetingError::ActiveLiveSession)
    ));

    service
        .update_live_state(
            "account-a",
            &first.meeting.meeting_id,
            LiveState::Finalizing,
            Some("live_recording_archive_failed"),
            16,
        )
        .unwrap();
    assert!(
        service
            .create_live(
                "account-a",
                MeetingTitle::new("第二场").unwrap(),
                MeetingKind::OnlineLive,
                17,
            )
            .is_ok()
    );
}

#[test]
fn trash_rejects_active_capture_and_finalizing_without_changing_it() {
    for (index, state) in [
        LiveState::Starting,
        LiveState::Recording,
        LiveState::Paused,
        LiveState::Finalizing,
    ]
    .into_iter()
    .enumerate()
    {
        let dir = tempdir().unwrap();
        let mut store = MeetingStore::open(dir.path()).unwrap();
        let meeting = create_meeting(&mut store, "account-a", 10);
        store
            .put_live_session(LiveSessionRecord {
                meeting_id: meeting.meeting_id.clone(),
                session_id: format!("session-{index}"),
                mode: MeetingKind::OfflineLive,
                state,
                started_at_ms: 11,
                ended_at_ms: None,
                interruption_reason: None,
                draft_transcript_state: DraftTranscriptState::Pending,
                draft_transcript_error: None,
            })
            .unwrap();

        assert!(matches!(
            store.trash("account-a", &meeting.meeting_id, 20),
            Err(MeetingError::ActiveWork)
        ));
        assert_eq!(
            store
                .live_session(&meeting.meeting_id)
                .unwrap()
                .unwrap()
                .state,
            state,
        );
    }
}

#[test]
fn trash_rejects_a_running_job_without_changing_job_or_meeting() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    let meeting = create_meeting(&mut store, "account-a", 10);
    let job = store
        .begin_job(
            &meeting.meeting_id,
            JobKind::InitialMinutes,
            JobStage::HighQualityTranscript,
            goal("meeting-runs/running"),
            11,
        )
        .unwrap();

    assert!(matches!(
        store.trash("account-a", &meeting.meeting_id, 20),
        Err(MeetingError::ActiveJob)
    ));
    assert_eq!(store.job(&job.job_id).unwrap().state, JobState::Running);
    assert_ne!(
        store
            .meeting("account-a", &meeting.meeting_id)
            .unwrap()
            .lifecycle,
        MeetingLifecycle::Trashed
    );
}

#[test]
fn trash_rejects_waiting_and_interrupted_jobs_without_changing_them() {
    for target in [JobState::WaitingForUser, JobState::Interrupted] {
        let dir = tempdir().unwrap();
        let mut store = MeetingStore::open(dir.path()).unwrap();
        let meeting = create_meeting(&mut store, "account-a", 10);
        let job = store
            .begin_job(
                &meeting.meeting_id,
                JobKind::InitialMinutes,
                JobStage::HighQualityTranscript,
                goal("meeting-runs/resumable"),
                11,
            )
            .unwrap();
        match target {
            JobState::WaitingForUser => {
                store.wait_for_user(&job.job_id, 12).unwrap();
            }
            JobState::Interrupted => {
                store
                    .interrupt_job(&job.job_id, "runtime_interrupted", 12)
                    .unwrap();
            }
            _ => unreachable!(),
        }

        assert!(matches!(
            store.trash("account-a", &meeting.meeting_id, 20),
            Err(MeetingError::ActiveJob)
        ));
        let unchanged = store.job(&job.job_id).unwrap();
        assert_eq!(unchanged.state, target);
        assert_ne!(
            store
                .meeting("account-a", &meeting.meeting_id)
                .unwrap()
                .lifecycle,
            MeetingLifecycle::Trashed
        );
    }
}

#[test]
fn retry_live_save_accepts_every_post_end_failure_without_clearing_end_intent() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    for (index, failure) in [
        "live_seal_timeout",
        "live_recording_unavailable",
        "live_recording_archive_failed",
    ]
    .into_iter()
    .enumerate()
    {
        let meeting = create_meeting(
            &mut store,
            "account-a",
            10 + i64::try_from(index).unwrap() * 10,
        );
        store
            .put_live_session(LiveSessionRecord {
                meeting_id: meeting.meeting_id.clone(),
                session_id: format!("session-retry-{index}"),
                mode: MeetingKind::OfflineLive,
                state: LiveState::Finalizing,
                started_at_ms: 11 + i64::try_from(index).unwrap() * 10,
                ended_at_ms: None,
                interruption_reason: Some(failure.to_owned()),
                draft_transcript_state: DraftTranscriptState::Pending,
                draft_transcript_error: None,
            })
            .unwrap();

        let retried = store
            .retry_live_save(&meeting.meeting_id, 20 + i64::try_from(index).unwrap() * 10)
            .unwrap();

        assert_eq!(retried.state, LiveState::Finalizing);
        assert_eq!(retried.ended_at_ms, None);
        assert_eq!(retried.interruption_reason, None);
        assert_eq!(
            store
                .meeting("account-a", &meeting.meeting_id)
                .unwrap()
                .lifecycle,
            MeetingLifecycle::Active,
        );
        assert!(matches!(
            store.resume_live_capture(&meeting.meeting_id, 21 + i64::try_from(index).unwrap() * 10),
            Err(MeetingError::InvalidTransition)
        ));
    }
}

#[test]
fn live_session_and_final_transcript_survive_reopen() {
    let dir = tempdir().unwrap();
    let meeting_id = {
        let mut store = MeetingStore::open(dir.path()).unwrap();
        let meeting = create_meeting(&mut store, "account-a", 1);
        store
            .put_live_session(LiveSessionRecord {
                meeting_id: meeting.meeting_id.clone(),
                session_id: "funasr-session-1".into(),
                mode: MeetingKind::OfflineLive,
                state: LiveState::Recording,
                started_at_ms: 2,
                ended_at_ms: None,
                interruption_reason: None,
                draft_transcript_state: DraftTranscriptState::Pending,
                draft_transcript_error: None,
            })
            .unwrap();
        store
            .put_transcript(TranscriptRecord {
                meeting_id: meeting.meeting_id.clone(),
                markdown_relative_path: PathBuf::from("records/m/transcript/final/transcript.md"),
                markdown_digest: "a".repeat(64),
                markdown_byte_size: 12,
                json_relative_path: PathBuf::from("records/m/transcript/final/transcript.json"),
                json_digest: "b".repeat(64),
                json_byte_size: 24,
                job_id: None,
                turn_id: None,
                created_at_ms: 3,
                modified_at_ms: 3,
            })
            .unwrap();
        meeting.meeting_id
    };

    let store = MeetingStore::open(dir.path()).unwrap();
    assert_eq!(
        store.live_session(&meeting_id).unwrap().unwrap().session_id,
        "funasr-session-1"
    );
    assert_eq!(
        store
            .transcript(&meeting_id)
            .unwrap()
            .unwrap()
            .markdown_digest,
        "a".repeat(64)
    );
}

#[test]
fn source_confirmation_freezes_complete_contiguous_segments() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    let meeting = create_meeting(&mut store, "account-a", 1);
    let audio_id = SourceId::generate().unwrap();
    let transcript_id = SourceId::generate().unwrap();
    for (source_id, name, media_type, sort_order) in [
        (audio_id.clone(), "part-1.m4a", SourceMediaType::Audio, 0),
        (
            transcript_id.clone(),
            "part-1.txt",
            SourceMediaType::Transcript,
            1,
        ),
    ] {
        store
            .put_source(SourceRecord {
                source_id,
                meeting_id: meeting.meeting_id.clone(),
                segment_id: None,
                role: SourceRole::SegmentMaterial,
                media_type,
                original_name: name.into(),
                relative_path: PathBuf::from(format!("sources/{sort_order}/original")),
                digest: "c".repeat(64),
                byte_size: 10,
                sort_order,
            })
            .unwrap();
    }
    let segment_id = SegmentId::generate().unwrap();

    store
        .replace_source_assignments(
            &meeting.meeting_id,
            vec![
                SourceAssignment {
                    source_id: audio_id,
                    segment_id: Some(segment_id.clone()),
                    role: SourceRole::SegmentMaterial,
                    media_type: SourceMediaType::Audio,
                    sort_order: 0,
                },
                SourceAssignment {
                    source_id: transcript_id,
                    segment_id: Some(segment_id),
                    role: SourceRole::SegmentMaterial,
                    media_type: SourceMediaType::Transcript,
                    sort_order: 0,
                },
            ],
            5,
        )
        .unwrap();

    assert!(
        store
            .meeting("account-a", &meeting.meeting_id)
            .unwrap()
            .sources_confirmed
    );
    let sources = store.sources(&meeting.meeting_id).unwrap();
    assert_eq!(sources.len(), 2);
    assert_eq!(sources[0].segment_id, sources[1].segment_id);
}

#[test]
fn job_turns_are_ordered_and_owned_by_the_job() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    let meeting = create_meeting(&mut store, "account-a", 1);
    let job = store
        .begin_job(
            &meeting.meeting_id,
            JobKind::InitialMinutes,
            JobStage::HighQualityTranscript,
            goal("meeting-runs/job-a"),
            2,
        )
        .unwrap();

    store
        .record_turn(
            &job.job_id,
            "turn-transcript",
            JobTurnPurpose::TranscriptReconciliation,
            0,
        )
        .unwrap();
    store
        .record_turn(&job.job_id, "turn-minutes", JobTurnPurpose::Minutes, 1)
        .unwrap();

    let turns = store.job_turns(&job.job_id).unwrap();
    assert_eq!(
        turns
            .iter()
            .map(|turn| turn.turn_id.as_str())
            .collect::<Vec<_>>(),
        ["turn-transcript", "turn-minutes"]
    );
}

#[test]
fn rejects_a_schema_newer_than_the_binary() {
    let dir = tempdir().unwrap();
    drop(MeetingStore::open(dir.path()).unwrap());
    let connection = Connection::open(dir.path().join("meeting-v1.sqlite3")).unwrap();
    // Exceed the +2 read-only compatibility window to require a hard rejection.
    connection.pragma_update(None, "user_version", 99).unwrap();
    drop(connection);

    assert!(matches!(
        MeetingStore::open(dir.path()),
        Err(MeetingError::SchemaTooNew(99))
    ));
}

#[test]
fn minute_versions_are_immutable_ordered_and_parented_within_one_kind() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    let meeting = create_meeting(&mut store, "account-a", 1);
    let first_job = store
        .begin_job(
            &meeting.meeting_id,
            JobKind::InitialMinutes,
            JobStage::Minutes,
            goal("meeting-runs/job-a"),
            2,
        )
        .unwrap();
    let first_id = VersionId::generate().unwrap();
    store
        .put_minute_versions(vec![MinuteVersion {
            version_id: first_id.clone(),
            meeting_id: meeting.meeting_id.clone(),
            minute_kind: MinuteKind::Detailed,
            relative_path: PathBuf::from(format!(
                "minutes/detailed/{}/minutes.docx",
                first_id.as_str()
            )),
            digest: "d".repeat(64),
            byte_size: 100,
            parent_version_id: None,
            job_id: first_job.job_id.clone(),
            turn_id: Some("turn-first".into()),
            created_at_ms: 3,
            modified_at_ms: 3,
        }])
        .unwrap();
    store
        .finish_job(&first_job.job_id, JobState::Completed, None, 4)
        .unwrap();
    let second_job = store
        .begin_job(
            &meeting.meeting_id,
            JobKind::AiEdit,
            JobStage::Minutes,
            JobGoal::new(
                vec![MinuteKind::Detailed],
                "精简行动项",
                "gpt-5.4",
                "high",
                "meeting-runs/job-b",
                Some(first_id.clone()),
            )
            .unwrap(),
            5,
        )
        .unwrap();
    let second_id = VersionId::generate().unwrap();
    store
        .put_minute_versions(vec![MinuteVersion {
            version_id: second_id.clone(),
            meeting_id: meeting.meeting_id.clone(),
            minute_kind: MinuteKind::Detailed,
            relative_path: PathBuf::from(format!(
                "minutes/detailed/{}/minutes.docx",
                second_id.as_str()
            )),
            digest: "e".repeat(64),
            byte_size: 120,
            parent_version_id: Some(first_id.clone()),
            job_id: second_job.job_id.clone(),
            turn_id: Some("turn-edit".into()),
            created_at_ms: 6,
            modified_at_ms: 6,
        }])
        .unwrap();

    let versions = store.minute_versions(&meeting.meeting_id).unwrap();
    assert_eq!(
        versions
            .iter()
            .map(|version| &version.version_id)
            .collect::<Vec<_>>(),
        [&second_id, &first_id]
    );

    let invalid_id = VersionId::generate().unwrap();
    assert!(matches!(
        store.put_minute_versions(vec![MinuteVersion {
            version_id: invalid_id,
            meeting_id: meeting.meeting_id,
            minute_kind: MinuteKind::Brief,
            relative_path: PathBuf::from("minutes/brief/invalid/minutes.docx"),
            digest: "f".repeat(64),
            byte_size: 90,
            parent_version_id: Some(first_id),
            job_id: second_job.job_id,
            turn_id: Some("turn-invalid".into()),
            created_at_ms: 7,
            modified_at_ms: 7,
        }]),
        Err(MeetingError::InvalidRecord)
    ));
}

#[test]
fn detail_projects_the_single_active_job_without_exposing_other_accounts() {
    let dir = tempdir().unwrap();
    let mut store = MeetingStore::open(dir.path()).unwrap();
    let meeting = create_meeting(&mut store, "account-a", 1);
    let job = store
        .begin_job(
            &meeting.meeting_id,
            JobKind::InitialMinutes,
            JobStage::HighQualityTranscript,
            goal("meeting-runs/job-a"),
            2,
        )
        .unwrap();

    let detail = store.detail("account-a", &meeting.meeting_id).unwrap();
    assert_eq!(detail.meeting.meeting_id, meeting.meeting_id);
    assert_eq!(detail.active_job.unwrap().job_id, job.job_id);
    assert!(detail.sources.is_empty());
    assert!(detail.minute_versions.is_empty());
    assert!(matches!(
        store.detail("account-b", &meeting.meeting_id),
        Err(MeetingError::NotFound)
    ));
}

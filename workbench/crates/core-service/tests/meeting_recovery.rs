use std::future;
use std::io::Write;
use std::sync::Arc;

use catalyst_core_service::{
    ConversationWorkspaceStore, LocalBackendMeetingPort, MeetingConversationFuture,
    MeetingConversationPort, MeetingConversationStart, MeetingJobSupervisor,
    MeetingTurnObservation, MeetingTurnRequest, MeetingTurnState,
};
use catalyst_meeting::{
    CandidateMinute, CandidateTranscript, DraftTranscriptState, ImportSource, JobGoal, JobId,
    JobKind, JobStage, JobState, JobTurnPurpose, LiveSessionRecord, LiveState, MeetingId,
    MeetingKind, MeetingService, MeetingTitle, MinuteKind, SegmentId, SourceAssignment,
    SourceMediaType, SourceRole,
};
use tempfile::TempDir;
use tokio::sync::Mutex;

struct InterruptedConversation;
struct CompletedConversation;

impl MeetingConversationPort for InterruptedConversation {
    fn start_thread(
        &self,
        _request: MeetingConversationStart,
    ) -> MeetingConversationFuture<String> {
        Box::pin(future::pending())
    }

    fn delete_thread(&self, _thread_id: String) -> MeetingConversationFuture<()> {
        Box::pin(async { Ok(()) })
    }

    fn start_turn(
        &self,
        _thread_id: String,
        _request: MeetingTurnRequest,
    ) -> MeetingConversationFuture<String> {
        Box::pin(future::pending())
    }

    fn observe_turn(
        &self,
        _thread_id: String,
        _turn_id: String,
    ) -> MeetingConversationFuture<MeetingTurnObservation> {
        Box::pin(async { Ok(MeetingTurnObservation::Interrupted) })
    }

    fn inspect_turn(
        &self,
        _thread_id: String,
        _turn_id: String,
    ) -> MeetingConversationFuture<MeetingTurnState> {
        Box::pin(async { Ok(MeetingTurnState::Interrupted) })
    }
}

impl MeetingConversationPort for CompletedConversation {
    fn start_thread(
        &self,
        _request: MeetingConversationStart,
    ) -> MeetingConversationFuture<String> {
        Box::pin(future::pending())
    }

    fn delete_thread(&self, _thread_id: String) -> MeetingConversationFuture<()> {
        Box::pin(async { Ok(()) })
    }

    fn start_turn(
        &self,
        _thread_id: String,
        _request: MeetingTurnRequest,
    ) -> MeetingConversationFuture<String> {
        Box::pin(future::pending())
    }

    fn observe_turn(
        &self,
        _thread_id: String,
        _turn_id: String,
    ) -> MeetingConversationFuture<MeetingTurnObservation> {
        Box::pin(async { Ok(MeetingTurnObservation::Completed) })
    }

    fn inspect_turn(
        &self,
        _thread_id: String,
        _turn_id: String,
    ) -> MeetingConversationFuture<MeetingTurnState> {
        Box::pin(async { Ok(MeetingTurnState::Completed) })
    }
}

#[tokio::test]
async fn restart_interrupts_the_exact_persisted_job_without_creating_another() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let source = temp.path().join("source.txt");
    std::fs::write(&source, "会议逐字稿").unwrap();
    let job_id = {
        let mut service = MeetingService::open(&root).unwrap();
        let detail = service
            .import_sources(
                "account-1",
                MeetingTitle::new("重启恢复").unwrap(),
                vec![ImportSource {
                    path: source,
                    original_name: None,
                }],
                10,
            )
            .unwrap();
        service
            .confirm_sources(
                "account-1",
                &detail.meeting.meeting_id,
                vec![SourceAssignment {
                    source_id: detail.sources[0].source_id.clone(),
                    segment_id: Some(SegmentId::generate().unwrap()),
                    role: SourceRole::SegmentMaterial,
                    media_type: SourceMediaType::Transcript,
                    sort_order: 0,
                }],
                11,
            )
            .unwrap();
        service
            .bind_thread(
                "account-1",
                &detail.meeting.meeting_id,
                "thread-recovery",
                temp.path().join("workspaces/existing/w").to_str().unwrap(),
                12,
            )
            .unwrap();
        let job = service
            .begin_job_with_id(
                JobId::generate().unwrap(),
                &detail.meeting.meeting_id,
                JobKind::InitialMinutes,
                JobStage::Minutes,
                JobGoal::new(
                    vec![MinuteKind::Detailed],
                    String::new(),
                    "gpt-5.4".to_owned(),
                    "high".to_owned(),
                    "meeting-runs/recovery".to_owned(),
                    None,
                )
                .unwrap(),
                13,
            )
            .unwrap();
        service
            .record_turn(&job.job_id, "turn-recovery", JobTurnPurpose::Minutes, 0)
            .unwrap();
        job.job_id
    };
    let service = Arc::new(Mutex::new(MeetingService::open(&root).unwrap()));
    let supervisor = MeetingJobSupervisor::new(
        service.clone(),
        ConversationWorkspaceStore::new(temp.path().join("workspaces")),
        Arc::new(InterruptedConversation),
        None,
    );

    supervisor.recover().await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if service.lock().await.job(&job_id).unwrap().state == JobState::Interrupted {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();

    let service = service.lock().await;
    assert_eq!(service.active_jobs().unwrap().len(), 1);
    assert_eq!(service.active_jobs().unwrap()[0].job_id, job_id);
    assert_eq!(
        service.job(&job_id).unwrap().error_code.as_deref(),
        Some("runtime_interrupted")
    );
}

#[tokio::test]
async fn recovery_removes_a_terminal_job_directory_owned_by_its_persisted_goal() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let workspace_store = temp.path().join("workspaces");
    let workspace = workspace_store.join("existing/w");
    std::fs::create_dir_all(workspace.join("meeting-runs/completed")).unwrap();
    std::fs::write(
        workspace.join("meeting-runs/completed/intermediate.txt"),
        "temporary",
    )
    .unwrap();
    let source = temp.path().join("source.txt");
    std::fs::write(&source, "逐字稿").unwrap();
    {
        let mut service = MeetingService::open(&root).unwrap();
        let detail = service
            .import_sources(
                "account-1",
                MeetingTitle::new("已完成会议").unwrap(),
                vec![ImportSource {
                    path: source,
                    original_name: None,
                }],
                10,
            )
            .unwrap();
        service
            .confirm_sources(
                "account-1",
                &detail.meeting.meeting_id,
                vec![SourceAssignment {
                    source_id: detail.sources[0].source_id.clone(),
                    segment_id: Some(SegmentId::generate().unwrap()),
                    role: SourceRole::SegmentMaterial,
                    media_type: SourceMediaType::Transcript,
                    sort_order: 0,
                }],
                11,
            )
            .unwrap();
        service
            .bind_thread(
                "account-1",
                &detail.meeting.meeting_id,
                "thread-completed",
                workspace.to_str().unwrap(),
                12,
            )
            .unwrap();
        let job = service
            .begin_job_with_id(
                JobId::generate().unwrap(),
                &detail.meeting.meeting_id,
                JobKind::InitialMinutes,
                JobStage::Minutes,
                JobGoal::new(
                    vec![MinuteKind::Detailed],
                    String::new(),
                    "gpt-5.4",
                    "high",
                    "meeting-runs/completed",
                    None,
                )
                .unwrap(),
                13,
            )
            .unwrap();
        service
            .finish_job(&job.job_id, JobState::Completed, None, 14)
            .unwrap();
    }
    let service = Arc::new(Mutex::new(MeetingService::open(&root).unwrap()));
    let supervisor = MeetingJobSupervisor::new(
        service,
        ConversationWorkspaceStore::new(workspace_store),
        Arc::new(InterruptedConversation),
        None,
    );

    supervisor.recover().await.unwrap();

    assert!(!workspace.join("meeting-runs/completed").exists());
    assert!(workspace.exists());
}

#[tokio::test]
async fn restart_preserves_user_stopped_and_cleans_failed_jobs() {
    let stopped_temp = TempDir::new().unwrap();
    let stopped = persist_running_job(&stopped_temp, "meeting-runs/stopped");
    {
        let mut service = MeetingService::open(&stopped.root).unwrap();
        service.stop_job(&stopped.job_id, 20).unwrap();
    }
    let stopped_service = Arc::new(Mutex::new(MeetingService::open(&stopped.root).unwrap()));
    MeetingJobSupervisor::new(
        stopped_service.clone(),
        ConversationWorkspaceStore::new(stopped.workspace_store.clone()),
        Arc::new(InterruptedConversation),
        None,
    )
    .recover()
    .await
    .unwrap();
    let stopped_job = stopped_service.lock().await.job(&stopped.job_id).unwrap();
    assert_eq!(stopped_job.state, JobState::Interrupted);
    assert_eq!(stopped_job.error_code.as_deref(), Some("user_stopped"));

    let failed_temp = TempDir::new().unwrap();
    let failed = persist_running_job(&failed_temp, "meeting-runs/failed");
    {
        let mut service = MeetingService::open(&failed.root).unwrap();
        service
            .finish_job(
                &failed.job_id,
                JobState::Failed,
                Some("meeting_outputs_invalid"),
                20,
            )
            .unwrap();
    }
    std::fs::create_dir_all(failed.workspace.join("meeting-runs/failed")).unwrap();
    std::fs::write(
        failed.workspace.join("meeting-runs/failed/partial-output"),
        "partial",
    )
    .unwrap();
    assert!(failed.workspace.join("meeting-runs/failed").is_dir());
    let failed_service = Arc::new(Mutex::new(MeetingService::open(&failed.root).unwrap()));
    MeetingJobSupervisor::new(
        failed_service.clone(),
        ConversationWorkspaceStore::new(failed.workspace_store.clone()),
        Arc::new(CompletedConversation),
        None,
    )
    .recover()
    .await
    .unwrap();
    let failed_job = failed_service.lock().await.job(&failed.job_id).unwrap();
    assert_eq!(failed_job.state, JobState::Failed);
    assert_eq!(
        failed_job.error_code.as_deref(),
        Some("meeting_outputs_invalid")
    );
    assert!(!failed.workspace.join("meeting-runs/failed").exists());
}

#[tokio::test]
async fn recovery_completes_an_already_published_job_without_another_version_or_turn() {
    let temp = TempDir::new().unwrap();
    let persisted = persist_running_job(&temp, "meeting-runs/published");
    let output = persisted
        .workspace
        .join("meeting-runs/published/output/minutes.docx");
    write_docx(&output, "已发布会议纪要");
    {
        let mut service = MeetingService::open(&persisted.root).unwrap();
        service
            .publish_minutes(
                &persisted.job_id,
                vec![CandidateMinute {
                    minute_kind: MinuteKind::Detailed,
                    path: output,
                    turn_id: "turn-recovery".to_owned(),
                    parent_version_id: None,
                }],
                20,
            )
            .unwrap();
        assert_eq!(
            service
                .detail("account-1", &persisted.meeting_id)
                .unwrap()
                .minute_versions
                .len(),
            1
        );
    }
    let service = Arc::new(Mutex::new(MeetingService::open(&persisted.root).unwrap()));
    let supervisor = MeetingJobSupervisor::new(
        service.clone(),
        ConversationWorkspaceStore::new(persisted.workspace_store.clone()),
        Arc::new(CompletedConversation),
        None,
    );

    supervisor.recover().await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if service.lock().await.job(&persisted.job_id).unwrap().state == JobState::Completed {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();

    let service = service.lock().await;
    let detail = service.detail("account-1", &persisted.meeting_id).unwrap();
    assert_eq!(detail.minute_versions.len(), 1);
    assert_eq!(service.job_turns(&persisted.job_id).unwrap().len(), 1);
    assert!(!persisted.workspace.join("meeting-runs/published").exists());
}

#[tokio::test]
async fn recovery_removes_an_abandoned_job_directory_but_keeps_the_meeting_workspace() {
    let temp = TempDir::new().unwrap();
    let persisted = persist_running_job(&temp, "meeting-runs/abandoned");
    std::fs::create_dir_all(persisted.workspace.join("meeting-runs/abandoned")).unwrap();
    std::fs::write(
        persisted
            .workspace
            .join("meeting-runs/abandoned/intermediate.txt"),
        "temporary",
    )
    .unwrap();
    {
        let mut service = MeetingService::open(&persisted.root).unwrap();
        service.abandon_job(&persisted.job_id, 20).unwrap();
    }
    let service = Arc::new(Mutex::new(MeetingService::open(&persisted.root).unwrap()));
    MeetingJobSupervisor::new(
        service,
        ConversationWorkspaceStore::new(persisted.workspace_store.clone()),
        Arc::new(InterruptedConversation),
        None,
    )
    .recover()
    .await
    .unwrap();

    assert!(!persisted.workspace.join("meeting-runs/abandoned").exists());
    assert!(persisted.workspace.exists());
}

#[tokio::test]
async fn runtime_recovery_processes_publications_before_landed_live_recordings() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let source = temp.path().join("source.txt");
    std::fs::write(&source, "会议逐字稿").unwrap();
    let workspace = temp.path().join("workspace");
    let job_workspace = workspace.join("meeting-runs/transcript");
    std::fs::create_dir_all(&job_workspace).unwrap();
    let recording = temp.path().join("recording.m4a");
    std::fs::write(&recording, "recording").unwrap();
    let (transcript_root, live_meeting_id) = {
        let mut service = MeetingService::open(&root).unwrap();
        let imported = service
            .import_sources(
                "account-1",
                MeetingTitle::new("待恢复逐字稿").unwrap(),
                vec![ImportSource {
                    path: source,
                    original_name: None,
                }],
                10,
            )
            .unwrap();
        service
            .bind_thread(
                "account-1",
                &imported.meeting.meeting_id,
                "thread-publication-recovery",
                workspace.to_str().unwrap(),
                11,
            )
            .unwrap();
        let job = service
            .begin_job_with_id(
                JobId::generate().unwrap(),
                &imported.meeting.meeting_id,
                JobKind::InitialMinutes,
                JobStage::HighQualityTranscript,
                JobGoal::new(
                    vec![MinuteKind::Detailed],
                    "",
                    "gpt-5.4",
                    "high",
                    "meeting-runs/transcript",
                    None,
                )
                .unwrap(),
                12,
            )
            .unwrap();
        service
            .record_turn(
                &job.job_id,
                "turn-transcript-recovery",
                JobTurnPurpose::TranscriptReconciliation,
                0,
            )
            .unwrap();
        let markdown = job_workspace.join("transcript.md");
        let json = job_workspace.join("transcript.json");
        std::fs::write(&markdown, "# 逐字稿\n\n内容").unwrap();
        std::fs::write(&json, r#"{"segments":[]}"#).unwrap();
        let transcript = service
            .publish_transcript(
                &job.job_id,
                CandidateTranscript {
                    markdown_path: markdown,
                    json_path: json,
                    turn_id: Some("turn-transcript-recovery".to_owned()),
                },
                13,
            )
            .unwrap();
        let transcript_root = service
            .root()
            .join(transcript.markdown_relative_path)
            .parent()
            .unwrap()
            .to_owned();

        let live = service
            .create_live(
                "account-1",
                MeetingTitle::new("已落盘现场会议").unwrap(),
                MeetingKind::OfflineLive,
                20,
            )
            .unwrap();
        service
            .record_live_session(
                "account-1",
                LiveSessionRecord {
                    meeting_id: live.meeting.meeting_id.clone(),
                    session_id: "session-landed".to_owned(),
                    mode: MeetingKind::OfflineLive,
                    state: LiveState::Finalizing,
                    started_at_ms: 21,
                    ended_at_ms: None,
                    interruption_reason: None,
                    draft_transcript_state: DraftTranscriptState::Completed,
                    draft_transcript_error: None,
                },
            )
            .unwrap();
        service
            .attach_live_recordings(
                "account-1",
                &live.meeting.meeting_id,
                vec![recording],
                SegmentId::generate().unwrap(),
                22,
            )
            .unwrap();
        (transcript_root, live.meeting.meeting_id)
    };
    let connection = rusqlite::Connection::open(root.join("meeting-v1.sqlite3")).unwrap();
    connection.execute("DELETE FROM transcripts", []).unwrap();
    drop(connection);
    let port = LocalBackendMeetingPort::open_optional(&root, None).unwrap();

    port.recover().await.unwrap();

    assert!(!transcript_root.exists());
    assert_eq!(
        MeetingService::open(&root)
            .unwrap()
            .detail("account-1", &live_meeting_id)
            .unwrap()
            .live_session
            .unwrap()
            .state,
        LiveState::Completed
    );
}

struct PersistedJob {
    job_id: JobId,
    meeting_id: MeetingId,
    root: std::path::PathBuf,
    workspace: std::path::PathBuf,
    workspace_store: std::path::PathBuf,
}

fn persist_running_job(temp: &TempDir, relative_job_path: &str) -> PersistedJob {
    let root = temp.path().join("meetings");
    let workspace_store = temp.path().join("workspaces");
    let workspace = workspace_store.join("existing/w");
    std::fs::create_dir_all(&workspace).unwrap();
    let source = temp.path().join("source.txt");
    std::fs::write(&source, "会议逐字稿").unwrap();
    let mut service = MeetingService::open(&root).unwrap();
    let detail = service
        .import_sources(
            "account-1",
            MeetingTitle::new("恢复测试").unwrap(),
            vec![ImportSource {
                path: source,
                original_name: None,
            }],
            10,
        )
        .unwrap();
    service
        .confirm_sources(
            "account-1",
            &detail.meeting.meeting_id,
            vec![SourceAssignment {
                source_id: detail.sources[0].source_id.clone(),
                segment_id: Some(SegmentId::generate().unwrap()),
                role: SourceRole::SegmentMaterial,
                media_type: SourceMediaType::Transcript,
                sort_order: 0,
            }],
            11,
        )
        .unwrap();
    service
        .bind_thread(
            "account-1",
            &detail.meeting.meeting_id,
            "thread-recovery",
            workspace.to_str().unwrap(),
            12,
        )
        .unwrap();
    let job = service
        .begin_job_with_id(
            JobId::generate().unwrap(),
            &detail.meeting.meeting_id,
            JobKind::InitialMinutes,
            JobStage::Minutes,
            JobGoal::new(
                vec![MinuteKind::Detailed],
                String::new(),
                "gpt-5.4",
                "high",
                relative_job_path,
                None,
            )
            .unwrap(),
            13,
        )
        .unwrap();
    service
        .record_turn(&job.job_id, "turn-recovery", JobTurnPurpose::Minutes, 0)
        .unwrap();
    PersistedJob {
        job_id: job.job_id,
        meeting_id: detail.meeting.meeting_id,
        root,
        workspace,
        workspace_store,
    }
}

fn write_docx(path: &std::path::Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let file = std::fs::File::create(path).unwrap();
    let mut archive = zip::ZipWriter::new(file);
    let options = zip::write::SimpleFileOptions::default();
    archive.start_file("[Content_Types].xml", options).unwrap();
    archive.write_all(b"<Types/>").unwrap();
    archive.start_file("word/document.xml", options).unwrap();
    archive.write_all(text.as_bytes()).unwrap();
    archive.finish().unwrap();
}

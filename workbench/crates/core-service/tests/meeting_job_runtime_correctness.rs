use std::future;
use std::io::Write;
use std::sync::Arc;
use std::sync::Mutex as StdMutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use catalyst_core_service::{
    ConversationWorkspaceStore, MeetingConversationError, MeetingConversationFuture,
    MeetingConversationPort, MeetingConversationStart, MeetingJobError, MeetingJobSupervisor,
    MeetingTurnObservation, MeetingTurnRequest, MeetingTurnState, StartInitialMeetingJob,
};
use catalyst_meeting::{
    CandidateMinute, ImportSource, JobGoal, JobId, JobKind, JobStage, JobState, JobTurnPurpose,
    MeetingService, MeetingTitle, MinuteKind, SegmentId, SourceAssignment, SourceMediaType,
    SourceRole,
};
use catalyst_protocol::SkillReferenceSnapshot;
use tempfile::TempDir;
use tokio::sync::Mutex;

#[path = "support/meeting_stop.rs"]
mod meeting_stop;

use meeting_stop::{
    controlled_job_with_blocked_turn_start, controlled_minutes_job,
    recovered_controlled_minutes_job, spawn_controlled_stop, stopped_after_reconciliation_fixture,
};

struct TransientObservationFailure {
    observations: AtomicUsize,
}

struct CapturingConversation {
    inspection: StdMutex<CapturingInspection>,
    turns: StdMutex<Vec<MeetingTurnRequest>>,
}

#[derive(Clone, Copy)]
enum CapturingInspection {
    Error,
    State(MeetingTurnState),
}

impl Default for CapturingConversation {
    fn default() -> Self {
        Self {
            inspection: StdMutex::new(CapturingInspection::State(MeetingTurnState::Interrupted)),
            turns: StdMutex::new(Vec::new()),
        }
    }
}

#[derive(Default)]
struct WordSourceConversation {
    cwd: StdMutex<Option<std::path::PathBuf>>,
    turns: StdMutex<Vec<MeetingTurnRequest>>,
}

impl MeetingConversationPort for WordSourceConversation {
    fn resolve_skill(&self, skill_id: String) -> MeetingConversationFuture<SkillReferenceSnapshot> {
        Box::pin(async move {
            Ok(SkillReferenceSnapshot {
                id: skill_id,
                version: "1.0.0".to_owned(),
            })
        })
    }

    fn start_thread(&self, request: MeetingConversationStart) -> MeetingConversationFuture<String> {
        *self.cwd.lock().unwrap() = Some(request.cwd);
        Box::pin(async { Ok("thread-two-word-sources".to_owned()) })
    }

    fn delete_thread(&self, _thread_id: String) -> MeetingConversationFuture<()> {
        Box::pin(async { Ok(()) })
    }

    fn start_turn(
        &self,
        _thread_id: String,
        request: MeetingTurnRequest,
    ) -> MeetingConversationFuture<String> {
        let cwd = self.cwd.lock().unwrap().clone().unwrap();
        if request.prompt.contains("资料清单：") {
            let manifest_path = cwd.join(prompt_value(&request.prompt, "资料清单："));
            let manifest: serde_json::Value =
                serde_json::from_slice(&std::fs::read(manifest_path).unwrap()).unwrap();
            let entries = manifest["segments"].as_array().unwrap();
            assert_eq!(entries.len(), 2);
            assert_eq!(entries[0]["sortOrder"], 0);
            assert_eq!(entries[1]["sortOrder"], 1);
            assert_eq!(entries[0]["sources"][0]["mediaType"], "transcript");
            assert_eq!(entries[1]["sources"][0]["mediaType"], "transcript");
            let output = cwd.join(prompt_value(&request.prompt, "唯一结果："));
            std::fs::write(output, "# 高质量逐字稿\n\n第一段\n第二段").unwrap();
        } else {
            let delivery = cwd.join(prompt_value(&request.prompt, "交付目录："));
            write_docx(
                &delivery.join("【会议纪要·详细版】meeting-transcript.docx"),
                "正式会议纪要",
            );
        }
        let turn_id = format!("turn-two-word-sources-{}", self.turns.lock().unwrap().len());
        self.turns.lock().unwrap().push(request);
        Box::pin(async move { Ok(turn_id) })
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

impl MeetingConversationPort for CapturingConversation {
    fn resolve_skill(&self, skill_id: String) -> MeetingConversationFuture<SkillReferenceSnapshot> {
        Box::pin(async move {
            Ok(SkillReferenceSnapshot {
                id: skill_id,
                version: "1.0.0".to_owned(),
            })
        })
    }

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
        request: MeetingTurnRequest,
    ) -> MeetingConversationFuture<String> {
        self.turns.lock().unwrap().push(request);
        Box::pin(async { Ok("turn-scoped-continuation".to_owned()) })
    }

    fn observe_turn(
        &self,
        _thread_id: String,
        _turn_id: String,
    ) -> MeetingConversationFuture<MeetingTurnObservation> {
        Box::pin(future::pending())
    }

    fn inspect_turn(
        &self,
        _thread_id: String,
        _turn_id: String,
    ) -> MeetingConversationFuture<MeetingTurnState> {
        let inspection = *self.inspection.lock().unwrap();
        Box::pin(async move {
            match inspection {
                CapturingInspection::Error => Err(MeetingConversationError::Runtime),
                CapturingInspection::State(state) => Ok(state),
            }
        })
    }
}

impl MeetingConversationPort for TransientObservationFailure {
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
        let attempt = self.observations.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            if attempt == 0 {
                Err(MeetingConversationError::Runtime)
            } else {
                Ok(MeetingTurnObservation::Completed)
            }
        })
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
async fn stop_waits_for_runtime_interruption_before_marking_user_stopped() {
    let fixture = controlled_minutes_job(Duration::from_secs(2)).await;
    let stop = spawn_controlled_stop(&fixture);

    fixture.conversation.wait_for_interrupt().await;
    assert!(!stop.is_finished());
    assert_eq!(
        fixture.conversation.interrupted_turn_ids(),
        vec!["turn-controlled-1".to_owned()],
    );
    assert_eq!(
        fixture
            .service
            .lock()
            .await
            .job(&fixture.job_id)
            .unwrap()
            .state,
        JobState::Running,
    );

    fixture
        .conversation
        .set_state(MeetingTurnState::Interrupted);
    let stopped = stop.await.unwrap().unwrap();
    assert_eq!(stopped.state, JobState::Interrupted);
    assert_eq!(stopped.error_code.as_deref(), Some("user_stopped"));
}

#[tokio::test]
async fn unconfirmed_stop_keeps_the_job_running_and_late_interrupt_settles_it() {
    let fixture = controlled_minutes_job(Duration::from_millis(25)).await;

    let error = fixture
        .supervisor
        .stop_job("account-1", &fixture.meeting_id, &fixture.job_id)
        .await
        .unwrap_err();
    assert!(matches!(error, MeetingJobError::StopUnconfirmed));
    assert_eq!(
        fixture
            .service
            .lock()
            .await
            .job(&fixture.job_id)
            .unwrap()
            .state,
        JobState::Running,
    );

    fixture
        .conversation
        .set_state(MeetingTurnState::Interrupted);
    wait_for_job_state(&fixture.service, &fixture.job_id, JobState::Interrupted).await;
    assert_eq!(
        fixture
            .service
            .lock()
            .await
            .job(&fixture.job_id)
            .unwrap()
            .error_code
            .as_deref(),
        Some("user_stopped"),
    );

    let interrupt_count = fixture.conversation.interrupt_count();
    let retry = fixture
        .supervisor
        .stop_job("account-1", &fixture.meeting_id, &fixture.job_id)
        .await
        .unwrap();
    assert_eq!(retry.error_code.as_deref(), Some("user_stopped"));
    assert_eq!(fixture.conversation.interrupt_count(), interrupt_count);
}

#[tokio::test]
async fn stop_requested_before_turn_registration_interrupts_the_turn_after_it_starts() {
    let fixture = controlled_job_with_blocked_turn_start().await;
    let stop = spawn_controlled_stop(&fixture);
    fixture
        .conversation
        .wait_until_turn_start_is_blocked()
        .await;

    fixture.conversation.release_turn_start();
    fixture.conversation.wait_for_interrupt().await;
    fixture
        .conversation
        .set_state(MeetingTurnState::Interrupted);

    assert_eq!(
        stop.await.unwrap().unwrap().error_code.as_deref(),
        Some("user_stopped")
    );
    assert_eq!(fixture.conversation.turns.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn failed_turn_wins_the_stop_race_without_becoming_user_stopped() {
    let fixture = controlled_minutes_job(Duration::from_secs(2)).await;
    let stop = spawn_controlled_stop(&fixture);
    fixture.conversation.wait_for_interrupt().await;
    fixture.conversation.set_state(MeetingTurnState::Failed);

    let failed = stop.await.unwrap().unwrap();
    assert_eq!(failed.state, JobState::Failed);
    assert_eq!(failed.error_code.as_deref(), Some("meeting_turn_failed"));
}

#[tokio::test]
async fn recovered_running_turn_registers_with_the_same_stop_control() {
    let fixture = recovered_controlled_minutes_job().await;
    let stop = spawn_controlled_stop(&fixture);
    fixture.conversation.wait_for_interrupt().await;

    assert_eq!(
        fixture.conversation.interrupted_turn_ids(),
        vec!["turn-transient-observation".to_owned()],
    );
    fixture
        .conversation
        .set_state(MeetingTurnState::Interrupted);
    assert_eq!(
        stop.await.unwrap().unwrap().error_code.as_deref(),
        Some("user_stopped"),
    );
}

#[tokio::test]
async fn completed_final_turn_without_output_honors_stop_intent() {
    let fixture = controlled_minutes_job(Duration::from_secs(2)).await;
    let stop = spawn_controlled_stop(&fixture);
    fixture.conversation.wait_for_interrupt().await;
    fixture.conversation.set_state(MeetingTurnState::Completed);

    let stopped = stop.await.unwrap().unwrap();
    assert_eq!(stopped.state, JobState::Interrupted);
    assert_eq!(stopped.error_code.as_deref(), Some("user_stopped"));
    assert!(
        fixture
            .service
            .lock()
            .await
            .detail("account-1", &fixture.meeting_id)
            .unwrap()
            .minute_versions
            .is_empty()
    );
}

#[tokio::test]
async fn stop_before_final_commit_blocks_publication_even_with_valid_output() {
    let fixture = controlled_minutes_job(Duration::from_secs(2)).await;
    let stop = spawn_controlled_stop(&fixture);
    fixture.conversation.wait_for_interrupt().await;
    fixture.conversation.write_valid_detailed_minutes();
    fixture.conversation.set_state(MeetingTurnState::Completed);

    let stopped = stop.await.unwrap().unwrap();
    assert_eq!(stopped.state, JobState::Interrupted);
    assert_eq!(
        fixture
            .service
            .lock()
            .await
            .detail("account-1", &fixture.meeting_id)
            .unwrap()
            .minute_versions
            .len(),
        0,
    );
    assert_eq!(fixture.conversation.turns.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn stop_before_transcript_stage_commit_publishes_nothing() {
    let fixture = stopped_after_reconciliation_fixture().await;
    let stopped = fixture.service.lock().await.job(&fixture.job_id).unwrap();
    assert_eq!(stopped.state, JobState::Interrupted);
    assert_eq!(stopped.stage, JobStage::HighQualityTranscript);
    assert_eq!(fixture.conversation.turns.lock().unwrap().len(), 1);

    let detail = fixture
        .service
        .lock()
        .await
        .detail("account-1", &fixture.meeting_id)
        .unwrap();
    assert!(detail.transcript.is_none());
    assert!(detail.minute_versions.is_empty());
}

#[tokio::test]
async fn continue_before_transcript_commit_retries_reconciliation_then_minutes() {
    let fixture = stopped_after_reconciliation_fixture().await;
    fixture.conversation.prepare_completed_minutes_turn();

    fixture
        .supervisor
        .continue_job("account-1", &fixture.meeting_id, &fixture.job_id)
        .await
        .unwrap();
    wait_for_job_state(&fixture.service, &fixture.job_id, JobState::Completed).await;

    assert_eq!(fixture.conversation.turns.lock().unwrap().len(), 3);
    assert_eq!(
        fixture
            .service
            .lock()
            .await
            .job_turns(&fixture.job_id)
            .unwrap()
            .iter()
            .map(|turn| turn.purpose)
            .collect::<Vec<_>>(),
        [
            JobTurnPurpose::TranscriptReconciliation,
            JobTurnPurpose::TranscriptReconciliation,
            JobTurnPurpose::Minutes,
        ],
    );
    assert_eq!(
        fixture
            .service
            .lock()
            .await
            .detail("account-1", &fixture.meeting_id)
            .unwrap()
            .minute_versions
            .len(),
        1,
    );
}

#[tokio::test]
async fn recovery_retries_a_transient_observation_failure_without_interrupting_the_job() {
    let temp = TempDir::new().unwrap();
    let persisted = persist_published_running_job(&temp);
    let service = Arc::new(Mutex::new(
        MeetingService::open(&persisted.meeting_root).unwrap(),
    ));
    let conversation = Arc::new(TransientObservationFailure {
        observations: AtomicUsize::new(0),
    });
    let supervisor = MeetingJobSupervisor::new(
        service.clone(),
        ConversationWorkspaceStore::new(persisted.workspace_store),
        conversation.clone(),
        None,
    );

    supervisor.recover().await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if service.lock().await.job(&persisted.job_id).unwrap().state != JobState::Running {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();

    let job = service.lock().await.job(&persisted.job_id).unwrap();
    assert_eq!(conversation.observations.load(Ordering::SeqCst), 2);
    assert_eq!(job.state, JobState::Completed);
    assert_eq!(job.error_code, None);
}

#[tokio::test]
async fn direct_continue_is_scoped_even_without_user_content() {
    let temp = TempDir::new().unwrap();
    let persisted = persist_published_running_job(&temp);
    let mut meeting_service = MeetingService::open(&persisted.meeting_root).unwrap();
    meeting_service
        .interrupt_job(&persisted.job_id, "app_shutdown", 20)
        .unwrap();
    let service = Arc::new(Mutex::new(meeting_service));
    let conversation = Arc::new(CapturingConversation::default());
    let supervisor = MeetingJobSupervisor::new(
        service,
        ConversationWorkspaceStore::new(persisted.workspace_store),
        conversation.clone(),
        None,
    );

    supervisor
        .continue_job("account-1", &persisted.meeting_id, &persisted.job_id)
        .await
        .unwrap();
    wait_for_turn(&conversation).await;

    let turns = conversation.turns.lock().unwrap();
    let prompt = &turns[0].prompt;
    assert!(prompt.contains(&format!("Meeting ID：{}", persisted.meeting_id.as_str())));
    assert!(prompt.contains(&format!("Job ID：{}", persisted.job_id.as_str())));
    assert!(prompt.contains("当前阶段：minutes"));
    assert!(prompt.contains(&format!(
        "唯一任务目录：meeting-runs/{}",
        persisted.job_id.as_str()
    )));
    assert!(prompt.contains("不得读取或继续其他 meeting-runs 子目录"));
    assert!(prompt.contains("用户补充：无"));
    assert_ne!(prompt.trim(), "继续工作");
}

#[tokio::test]
async fn continue_rejects_a_nonterminal_previous_turn_without_starting_another_turn() {
    let temp = TempDir::new().unwrap();
    let persisted = persist_published_running_job(&temp);
    let mut meeting_service = MeetingService::open(&persisted.meeting_root).unwrap();
    meeting_service
        .interrupt_job(&persisted.job_id, "app_shutdown", 20)
        .unwrap();
    let service = Arc::new(Mutex::new(meeting_service));
    let conversation = Arc::new(CapturingConversation::default());
    *conversation.inspection.lock().unwrap() =
        CapturingInspection::State(MeetingTurnState::InProgress);
    let supervisor = MeetingJobSupervisor::new(
        service.clone(),
        ConversationWorkspaceStore::new(persisted.workspace_store),
        conversation.clone(),
        None,
    );

    let result = supervisor
        .continue_job("account-1", &persisted.meeting_id, &persisted.job_id)
        .await;

    assert!(result.is_err());
    assert!(conversation.turns.lock().unwrap().is_empty());
    assert_eq!(
        service.lock().await.job(&persisted.job_id).unwrap().state,
        JobState::Interrupted
    );
}

#[tokio::test]
async fn continue_rejects_an_unreadable_previous_turn_without_changing_the_job() {
    let temp = TempDir::new().unwrap();
    let persisted = persist_published_running_job(&temp);
    let mut meeting_service = MeetingService::open(&persisted.meeting_root).unwrap();
    meeting_service
        .interrupt_job(&persisted.job_id, "app_shutdown", 20)
        .unwrap();
    let service = Arc::new(Mutex::new(meeting_service));
    let conversation = Arc::new(CapturingConversation::default());
    *conversation.inspection.lock().unwrap() = CapturingInspection::Error;
    let supervisor = MeetingJobSupervisor::new(
        service.clone(),
        ConversationWorkspaceStore::new(persisted.workspace_store),
        conversation.clone(),
        None,
    );

    let result = supervisor
        .continue_job("account-1", &persisted.meeting_id, &persisted.job_id)
        .await;

    assert!(result.is_err());
    assert!(conversation.turns.lock().unwrap().is_empty());
    assert_eq!(
        service.lock().await.job(&persisted.job_id).unwrap().state,
        JobState::Interrupted
    );
}

#[tokio::test]
async fn interrupted_reply_scopes_user_content_to_the_current_job() {
    let temp = TempDir::new().unwrap();
    let persisted = persist_published_running_job(&temp);
    let mut meeting_service = MeetingService::open(&persisted.meeting_root).unwrap();
    meeting_service
        .interrupt_job(&persisted.job_id, "app_shutdown", 20)
        .unwrap();
    let service = Arc::new(Mutex::new(meeting_service));
    let conversation = Arc::new(CapturingConversation::default());
    let supervisor = MeetingJobSupervisor::new(
        service,
        ConversationWorkspaceStore::new(persisted.workspace_store),
        conversation.clone(),
        None,
    );

    supervisor
        .reply_job(
            "account-1",
            &persisted.meeting_id,
            &persisted.job_id,
            "突出本次会议的行动项".to_owned(),
        )
        .await
        .unwrap();
    wait_for_turn(&conversation).await;

    let turns = conversation.turns.lock().unwrap();
    let prompt = &turns[0].prompt;
    assert!(prompt.contains(&format!("Job ID：{}", persisted.job_id.as_str())));
    assert!(prompt.contains("当前 Turn 目的：minutes"));
    assert!(prompt.contains("用户补充：突出本次会议的行动项"));
}

#[tokio::test]
async fn recovery_continues_cleanup_after_one_workspace_is_invalid() {
    let temp = TempDir::new().unwrap();
    let meeting_root = temp.path().join("meetings");
    let workspace_store = temp.path().join("workspaces");
    let invalid_workspace = temp.path().join("outside/invalid");
    let valid_workspace = workspace_store.join("valid");
    std::fs::create_dir_all(&workspace_store).unwrap();
    std::fs::create_dir_all(&invalid_workspace).unwrap();
    std::fs::create_dir_all(&valid_workspace).unwrap();
    let mut meeting_service = MeetingService::open(&meeting_root).unwrap();
    let invalid_job = completed_cleanup_job(
        &temp,
        &mut meeting_service,
        "invalid",
        &invalid_workspace,
        10,
    );
    let valid_job =
        completed_cleanup_job(&temp, &mut meeting_service, "valid", &valid_workspace, 20);
    let invalid_job_root = invalid_workspace.join(invalid_job.goal.workspace_relative_path());
    let valid_job_root = valid_workspace.join(valid_job.goal.workspace_relative_path());
    let service = Arc::new(Mutex::new(meeting_service));
    let supervisor = MeetingJobSupervisor::new(
        service,
        ConversationWorkspaceStore::new(workspace_store),
        Arc::new(CapturingConversation::default()),
        None,
    );

    supervisor.recover().await.unwrap();

    assert!(invalid_job_root.is_dir());
    assert!(!valid_job_root.exists());
}

#[tokio::test]
async fn two_ordered_word_sources_publish_a_formal_transcript_and_minutes() {
    let temp = TempDir::new().unwrap();
    let meeting_root = temp.path().join("meetings");
    let first = temp.path().join("segment-one.docx");
    let second = temp.path().join("segment-two.docx");
    write_docx(&first, "第一段会议内容");
    write_docx(&second, "第二段会议内容");
    let mut meeting_service = MeetingService::open(&meeting_root).unwrap();
    let detail = meeting_service
        .import_sources(
            "account-1",
            MeetingTitle::new("两份 Word 来源").unwrap(),
            vec![
                ImportSource {
                    path: first,
                    original_name: None,
                },
                ImportSource {
                    path: second,
                    original_name: None,
                },
            ],
            10,
        )
        .unwrap();
    meeting_service
        .confirm_sources(
            "account-1",
            &detail.meeting.meeting_id,
            detail
                .sources
                .iter()
                .enumerate()
                .map(|(index, source)| SourceAssignment {
                    source_id: source.source_id.clone(),
                    segment_id: Some(SegmentId::generate().unwrap()),
                    role: SourceRole::SegmentMaterial,
                    media_type: SourceMediaType::Transcript,
                    sort_order: u32::try_from(index).unwrap(),
                })
                .collect(),
            11,
        )
        .unwrap();
    let service = Arc::new(Mutex::new(meeting_service));
    let conversation = Arc::new(WordSourceConversation::default());
    let supervisor = MeetingJobSupervisor::new(
        service.clone(),
        ConversationWorkspaceStore::new(temp.path().join("workspaces")),
        conversation,
        None,
    );

    let job = supervisor
        .start_initial(
            "account-1",
            StartInitialMeetingJob {
                meeting_id: detail.meeting.meeting_id.clone(),
                outputs: vec![MinuteKind::Detailed],
                prompt: String::new(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "high".to_owned(),
            },
        )
        .await
        .unwrap();
    wait_for_job_state(&service, &job.job_id, JobState::Completed).await;

    let meeting_service = service.lock().await;
    let detail = meeting_service
        .detail("account-1", &detail.meeting.meeting_id)
        .unwrap();
    assert!(detail.transcript.is_some());
    assert_eq!(detail.minute_versions.len(), 1);
    assert_eq!(meeting_service.job(&job.job_id).unwrap().error_code, None);
    assert_eq!(
        meeting_service
            .job_turns(&job.job_id)
            .unwrap()
            .iter()
            .map(|turn| turn.purpose)
            .collect::<Vec<_>>(),
        [
            JobTurnPurpose::TranscriptReconciliation,
            JobTurnPurpose::Minutes,
        ]
    );
}

struct PersistedJob {
    job_id: JobId,
    meeting_id: catalyst_meeting::MeetingId,
    meeting_root: std::path::PathBuf,
    workspace_store: std::path::PathBuf,
}

fn persist_published_running_job(temp: &TempDir) -> PersistedJob {
    let meeting_root = temp.path().join("meetings");
    let workspace_store = temp.path().join("workspaces");
    let workspace = workspace_store.join("existing/w");
    let source = temp.path().join("source.txt");
    std::fs::create_dir_all(&workspace).unwrap();
    std::fs::write(&source, "会议逐字稿").unwrap();

    let mut service = MeetingService::open(&meeting_root).unwrap();
    let detail = service
        .import_sources(
            "account-1",
            MeetingTitle::new("观察恢复").unwrap(),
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
            "thread-transient-observation",
            workspace.to_str().unwrap(),
            12,
        )
        .unwrap();
    let job_id = JobId::generate().unwrap();
    let relative_job_path = format!("meeting-runs/{}", job_id.as_str());
    let job = service
        .begin_job_with_id(
            job_id,
            &detail.meeting.meeting_id,
            JobKind::InitialMinutes,
            JobStage::Minutes,
            JobGoal::new(
                vec![MinuteKind::Detailed],
                String::new(),
                "gpt-5.4",
                "high",
                &relative_job_path,
                None,
            )
            .unwrap(),
            13,
        )
        .unwrap();
    service
        .record_turn(
            &job.job_id,
            "turn-transient-observation",
            JobTurnPurpose::Minutes,
            0,
        )
        .unwrap();
    let output = workspace
        .join(&relative_job_path)
        .join("output/minutes.docx");
    write_docx(&output, "已发布会议纪要");
    service
        .publish_minutes(
            &job.job_id,
            vec![CandidateMinute {
                minute_kind: MinuteKind::Detailed,
                path: output,
                turn_id: "turn-transient-observation".to_owned(),
                parent_version_id: None,
            }],
            14,
        )
        .unwrap();

    PersistedJob {
        job_id: job.job_id,
        meeting_id: detail.meeting.meeting_id,
        meeting_root,
        workspace_store,
    }
}

fn completed_cleanup_job(
    temp: &TempDir,
    service: &mut MeetingService,
    suffix: &str,
    workspace: &std::path::Path,
    timestamp: i64,
) -> catalyst_meeting::JobRecord {
    let source = temp.path().join(format!("{suffix}.txt"));
    std::fs::write(&source, format!("{suffix} 会议逐字稿")).unwrap();
    let detail = service
        .import_sources(
            "account-1",
            MeetingTitle::new(format!("{suffix} cleanup")).unwrap(),
            vec![ImportSource {
                path: source,
                original_name: None,
            }],
            timestamp,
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
            timestamp + 1,
        )
        .unwrap();
    service
        .bind_thread(
            "account-1",
            &detail.meeting.meeting_id,
            &format!("thread-{suffix}"),
            workspace.to_str().unwrap(),
            timestamp + 2,
        )
        .unwrap();
    let job_id = JobId::generate().unwrap();
    let relative_path = format!("meeting-runs/{}", job_id.as_str());
    let job = service
        .begin_job_with_id(
            job_id,
            &detail.meeting.meeting_id,
            JobKind::InitialMinutes,
            JobStage::Minutes,
            JobGoal::new(
                vec![MinuteKind::Detailed],
                String::new(),
                "gpt-5.4",
                "high",
                &relative_path,
                None,
            )
            .unwrap(),
            timestamp + 3,
        )
        .unwrap();
    std::fs::create_dir_all(workspace.join(&relative_path)).unwrap();
    service
        .finish_job(&job.job_id, JobState::Completed, None, timestamp + 4)
        .unwrap()
}

async fn wait_for_turn(conversation: &CapturingConversation) {
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if !conversation.turns.lock().unwrap().is_empty() {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

async fn wait_for_job_state(service: &Mutex<MeetingService>, job_id: &JobId, expected: JobState) {
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if service.lock().await.job(job_id).unwrap().state == expected {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

fn prompt_value(prompt: &str, label: &str) -> std::path::PathBuf {
    prompt
        .lines()
        .find_map(|line| line.strip_prefix(label))
        .map(std::path::PathBuf::from)
        .unwrap()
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

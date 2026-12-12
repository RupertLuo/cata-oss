use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use catalyst_core_service::{
    ConversationWorkspaceStore, MeetingConversationError, MeetingConversationFuture,
    MeetingConversationPort, MeetingConversationStart, MeetingJobError, MeetingJobSupervisor,
    MeetingTurnObservation, MeetingTurnRequest, MeetingTurnState, StartInitialMeetingJob,
};
use catalyst_meeting::{
    CandidateMinute, ImportSource, JobGoal, JobId, JobKind, JobStage, JobTurnPurpose,
    MeetingService, MeetingTitle, MinuteKind, SegmentId, SourceAssignment, SourceMediaType,
    SourceRole,
};
use catalyst_protocol::SkillReferenceSnapshot;
use tempfile::TempDir;
use tokio::sync::{Mutex, Notify, watch};

pub struct ControlledConversation {
    cwd: StdMutex<Option<std::path::PathBuf>>,
    state: watch::Sender<MeetingTurnState>,
    pub turns: StdMutex<Vec<(String, MeetingTurnRequest)>>,
    interrupted: StdMutex<Vec<String>>,
    interrupt_changed: Arc<Notify>,
    block_turn_start: AtomicBool,
    turn_start_blocked: Arc<Notify>,
    release_turn_start: Arc<Notify>,
    write_minutes_on_start: AtomicBool,
}

impl Default for ControlledConversation {
    fn default() -> Self {
        let (state, _) = watch::channel(MeetingTurnState::InProgress);
        Self {
            cwd: StdMutex::new(None),
            state,
            turns: StdMutex::new(Vec::new()),
            interrupted: StdMutex::new(Vec::new()),
            interrupt_changed: Arc::new(Notify::new()),
            block_turn_start: AtomicBool::new(false),
            turn_start_blocked: Arc::new(Notify::new()),
            release_turn_start: Arc::new(Notify::new()),
            write_minutes_on_start: AtomicBool::new(false),
        }
    }
}

impl ControlledConversation {
    pub async fn wait_for_interrupt(&self) {
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let notified = self.interrupt_changed.notified();
                if !self.interrupted.lock().unwrap().is_empty() {
                    return;
                }
                notified.await;
            }
        })
        .await
        .unwrap();
    }

    pub fn set_state(&self, state: MeetingTurnState) {
        self.state.send_replace(state);
    }

    pub fn interrupt_count(&self) -> usize {
        self.interrupted.lock().unwrap().len()
    }

    pub fn interrupted_turn_ids(&self) -> Vec<String> {
        self.interrupted.lock().unwrap().clone()
    }

    pub async fn wait_until_turn_start_is_blocked(&self) {
        tokio::time::timeout(Duration::from_secs(2), self.turn_start_blocked.notified())
            .await
            .unwrap();
    }

    pub fn release_turn_start(&self) {
        self.release_turn_start.notify_waiters();
    }

    pub fn write_valid_detailed_minutes(&self) {
        let cwd = self.cwd.lock().unwrap().clone().unwrap();
        let turns = self.turns.lock().unwrap();
        let prompt = &turns.last().unwrap().1.prompt;
        let delivery = cwd.join(prompt_value(prompt, "交付目录："));
        write_docx(
            &delivery.join("【会议纪要·详细版】meeting-transcript.docx"),
            "正式会议纪要",
        );
    }

    pub fn prepare_completed_minutes_turn(&self) {
        self.write_minutes_on_start.store(true, Ordering::Release);
        self.set_state(MeetingTurnState::Completed);
    }
}

impl MeetingConversationPort for ControlledConversation {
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
        Box::pin(async { Ok("thread-controlled-stop".to_owned()) })
    }

    fn delete_thread(&self, _thread_id: String) -> MeetingConversationFuture<()> {
        Box::pin(async { Ok(()) })
    }

    fn start_turn(
        &self,
        _thread_id: String,
        request: MeetingTurnRequest,
    ) -> MeetingConversationFuture<String> {
        let mut turns = self.turns.lock().unwrap();
        let turn_id = format!("turn-controlled-{}", turns.len() + 1);
        if request.prompt.contains("唯一结果：") {
            let cwd = self.cwd.lock().unwrap().clone().unwrap();
            let output = cwd.join(prompt_value(&request.prompt, "唯一结果："));
            std::fs::create_dir_all(output.parent().unwrap()).unwrap();
            std::fs::write(output, "# 高质量逐字稿\n\n会议内容").unwrap();
        }
        if self.write_minutes_on_start.load(Ordering::Acquire)
            && request.prompt.contains("交付目录：")
        {
            let cwd = self.cwd.lock().unwrap().clone().unwrap();
            let delivery = cwd.join(prompt_value(&request.prompt, "交付目录："));
            write_docx(
                &delivery.join("【会议纪要·详细版】meeting-transcript.docx"),
                "正式会议纪要",
            );
        }
        turns.push((turn_id.clone(), request));
        let block = self.block_turn_start.load(Ordering::Acquire);
        let turn_start_blocked = Arc::clone(&self.turn_start_blocked);
        let release_turn_start = Arc::clone(&self.release_turn_start);
        Box::pin(async move {
            if block {
                turn_start_blocked.notify_one();
                release_turn_start.notified().await;
            }
            Ok(turn_id)
        })
    }

    fn observe_turn(
        &self,
        _thread_id: String,
        _turn_id: String,
    ) -> MeetingConversationFuture<MeetingTurnObservation> {
        let mut state = self.state.subscribe();
        Box::pin(async move {
            loop {
                let observation = match *state.borrow() {
                    MeetingTurnState::InProgress => None,
                    MeetingTurnState::WaitingForUser => {
                        Some(MeetingTurnObservation::WaitingForUser)
                    }
                    MeetingTurnState::Completed => Some(MeetingTurnObservation::Completed),
                    MeetingTurnState::Interrupted => Some(MeetingTurnObservation::Interrupted),
                    MeetingTurnState::Failed => Some(MeetingTurnObservation::Failed),
                };
                if let Some(observation) = observation {
                    return Ok(observation);
                }
                state
                    .changed()
                    .await
                    .map_err(|_| MeetingConversationError::Runtime)?;
            }
        })
    }

    fn inspect_turn(
        &self,
        _thread_id: String,
        _turn_id: String,
    ) -> MeetingConversationFuture<MeetingTurnState> {
        let state = *self.state.borrow();
        Box::pin(async move { Ok(state) })
    }

    fn interrupt_turn(&self, _thread_id: String, turn_id: String) -> MeetingConversationFuture<()> {
        self.interrupted.lock().unwrap().push(turn_id);
        self.interrupt_changed.notify_waiters();
        Box::pin(async { Ok(()) })
    }
}

pub struct ControlledJobFixture {
    _temp: TempDir,
    pub supervisor: MeetingJobSupervisor,
    pub service: Arc<Mutex<MeetingService>>,
    pub conversation: Arc<ControlledConversation>,
    pub meeting_id: catalyst_meeting::MeetingId,
    pub job_id: JobId,
}

impl ControlledJobFixture {
    #[allow(dead_code)]
    pub async fn job_workspace(&self) -> std::path::PathBuf {
        let service = self.service.lock().await;
        let workspace = service
            .detail("account-1", &self.meeting_id)
            .unwrap()
            .meeting
            .workspace_path
            .unwrap();
        let job = service.job(&self.job_id).unwrap();
        workspace.join(job.goal.workspace_relative_path())
    }
}

pub async fn controlled_minutes_job(timeout: Duration) -> ControlledJobFixture {
    controlled_minutes_job_with_options(timeout, false).await
}

pub async fn controlled_job_with_blocked_turn_start() -> ControlledJobFixture {
    controlled_minutes_job_with_options(Duration::from_secs(2), true).await
}

async fn controlled_minutes_job_with_options(
    timeout: Duration,
    block_turn_start: bool,
) -> ControlledJobFixture {
    let temp = TempDir::new().unwrap();
    let source = temp.path().join("source.txt");
    std::fs::write(&source, "会议逐字稿").unwrap();
    let mut meeting_service = MeetingService::open(temp.path().join("meetings")).unwrap();
    let detail = meeting_service
        .import_sources(
            "account-1",
            MeetingTitle::new("受控停止").unwrap(),
            vec![ImportSource {
                path: source,
                original_name: None,
            }],
            10,
        )
        .unwrap();
    meeting_service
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
    let service = Arc::new(Mutex::new(meeting_service));
    let conversation = Arc::new(ControlledConversation::default());
    conversation
        .block_turn_start
        .store(block_turn_start, Ordering::Release);
    let supervisor = MeetingJobSupervisor::new_with_stop_confirmation_timeout(
        service.clone(),
        ConversationWorkspaceStore::new(temp.path().join("workspaces")),
        conversation.clone(),
        None,
        timeout,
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
    wait_for_turn(&conversation).await;
    ControlledJobFixture {
        _temp: temp,
        supervisor,
        service,
        conversation,
        meeting_id: detail.meeting.meeting_id,
        job_id: job.job_id,
    }
}

pub async fn recovered_controlled_minutes_job() -> ControlledJobFixture {
    let temp = TempDir::new().unwrap();
    let persisted = persist_published_running_job(&temp);
    let service = Arc::new(Mutex::new(
        MeetingService::open(&persisted.meeting_root).unwrap(),
    ));
    let conversation = Arc::new(ControlledConversation::default());
    let supervisor = MeetingJobSupervisor::new_with_stop_confirmation_timeout(
        service.clone(),
        ConversationWorkspaceStore::new(persisted.workspace_store),
        conversation.clone(),
        None,
        Duration::from_secs(2),
    );
    supervisor.recover().await.unwrap();
    ControlledJobFixture {
        _temp: temp,
        supervisor,
        service,
        conversation,
        meeting_id: persisted.meeting_id,
        job_id: persisted.job_id,
    }
}

pub fn spawn_controlled_stop(
    fixture: &ControlledJobFixture,
) -> tokio::task::JoinHandle<Result<catalyst_meeting::JobRecord, MeetingJobError>> {
    let supervisor = fixture.supervisor.clone();
    let meeting_id = fixture.meeting_id.clone();
    let job_id = fixture.job_id.clone();
    tokio::spawn(async move { supervisor.stop_job("account-1", &meeting_id, &job_id).await })
}

#[allow(dead_code)]
pub fn spawn_controlled_abandon(
    fixture: &ControlledJobFixture,
) -> tokio::task::JoinHandle<Result<catalyst_meeting::JobRecord, MeetingJobError>> {
    let supervisor = fixture.supervisor.clone();
    let meeting_id = fixture.meeting_id.clone();
    let job_id = fixture.job_id.clone();
    tokio::spawn(async move {
        supervisor
            .abandon_job("account-1", &meeting_id, &job_id)
            .await
    })
}

pub async fn stopped_after_reconciliation_fixture() -> ControlledJobFixture {
    let fixture = staged_reconciliation_job().await;
    let stop = spawn_controlled_stop(&fixture);
    fixture.conversation.wait_for_interrupt().await;
    fixture.conversation.set_state(MeetingTurnState::Completed);
    stop.await.unwrap().unwrap();
    fixture
}

#[allow(dead_code)]
pub async fn controlled_reconciliation_job_with_blocked_turn_start() -> ControlledJobFixture {
    reconciliation_job(true).await
}

async fn staged_reconciliation_job() -> ControlledJobFixture {
    reconciliation_job(false).await
}

async fn reconciliation_job(block_turn_start: bool) -> ControlledJobFixture {
    let temp = TempDir::new().unwrap();
    let source = temp.path().join("source.docx");
    write_docx(&source, "需要整理的会议逐字稿");
    let mut meeting_service = MeetingService::open(temp.path().join("meetings")).unwrap();
    let detail = meeting_service
        .import_sources(
            "account-1",
            MeetingTitle::new("分阶段停止").unwrap(),
            vec![ImportSource {
                path: source,
                original_name: None,
            }],
            10,
        )
        .unwrap();
    meeting_service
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
    let service = Arc::new(Mutex::new(meeting_service));
    let conversation = Arc::new(ControlledConversation::default());
    conversation
        .block_turn_start
        .store(block_turn_start, Ordering::Release);
    let supervisor = MeetingJobSupervisor::new_with_stop_confirmation_timeout(
        service.clone(),
        ConversationWorkspaceStore::new(temp.path().join("workspaces")),
        conversation.clone(),
        None,
        Duration::from_secs(2),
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
    if block_turn_start {
        conversation.wait_until_turn_start_is_blocked().await;
    } else {
        wait_for_turn(&conversation).await;
    }
    ControlledJobFixture {
        _temp: temp,
        supervisor,
        service,
        conversation,
        meeting_id: detail.meeting.meeting_id,
        job_id: job.job_id,
    }
}

async fn wait_for_turn(conversation: &ControlledConversation) {
    tokio::time::timeout(Duration::from_secs(2), async {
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

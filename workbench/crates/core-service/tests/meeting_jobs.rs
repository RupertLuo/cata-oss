// Responsibility (core): admission/thread reuse proves one active job per meeting and isolation
// across meetings; waiting/interaction cases prove persisted WaitingForUser and observed resume;
// abandon/stop cases prove run cleanup while retaining formal recording; transcription cases
// prove error propagation and confirmed source order. Case names identify each result.
// Fixture owner: this file's Fixture/audio_job_supervisor; each case owns TempDir, real Meeting
// store/workspace, fake conversation/transcription ports and optional independent EventJournal.
// Port notifications and journal subscriptions control progress; no external Runtime/model runs.
// Trigger: job supervisor, interaction/state publication, transcript merge or these fixtures.
// Minimum: cargo test --locked -p catalyst-core-service --test meeting_jobs <case> -- --exact
// Use the complete case name per 320; omit the filter only for this shared fixture's changes.
// Does not prove HTTP delivery, real transcription quality or publication-time database atomicity.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

use catalyst_core_service::{
    ConversationWorkspaceStore, MeetingConversationFuture, MeetingConversationPort,
    MeetingConversationStart, MeetingInteractionSnapshot, MeetingJobSupervisor,
    MeetingTurnObservation, MeetingTurnRequest, MeetingTurnState, StartInitialMeetingJob,
};
use catalyst_local_api::{
    AccountSnapshot, ApiState, BootstrapSnapshot, CapabilityToken, EventJournal, EventSubscription,
    MeetingTranscriptSegmentResource, MeetingTranscriptionPort, MeetingTranscriptionPortFuture,
    MeetingTranscriptionResource, MeetingTranscriptionStartRequest, MeetingTranscriptionState,
    ProductSnapshot, ProductState, RequestAuthenticator, RuntimeSnapshot,
};
use catalyst_meeting::{
    ImportSource, JobState, MeetingId, MeetingService, MeetingTitle, MinuteKind, SegmentId,
    SourceAssignment, SourceMediaType, SourceRole,
};
use catalyst_protocol::SkillReferenceSnapshot;
use tempfile::TempDir;
use tokio::sync::{Mutex as AsyncMutex, Notify};

#[derive(Default)]
struct FakeConversation {
    starts: Mutex<Vec<MeetingConversationStart>>,
    turns: Mutex<Vec<(String, MeetingTurnRequest)>>,
    turns_changed: Notify,
    deleted: Mutex<Vec<String>>,
    inspection: Mutex<Option<MeetingTurnState>>,
    observation: Arc<Mutex<Option<MeetingTurnObservation>>>,
    observation_changed: Arc<Notify>,
    pending: Arc<Mutex<Vec<MeetingInteractionSnapshot>>>,
    interaction_changed: Arc<Notify>,
    responses: Mutex<Vec<(String, String)>>,
    interrupted: Mutex<Vec<(String, String)>>,
}

impl FakeConversation {
    fn resolve_runtime_interaction(&self) {
        lock(&self.pending).clear();
        self.interaction_changed.notify_waiters();
    }
}

struct FakeTranscription {
    resource: Mutex<MeetingTranscriptionResource>,
    aborts: Mutex<usize>,
}

struct FixedTranscription {
    resource: MeetingTranscriptionResource,
}

struct SequencedTranscription {
    transcripts: HashMap<PathBuf, PathBuf>,
    starts: Mutex<Vec<PathBuf>>,
}

impl MeetingTranscriptionPort for SequencedTranscription {
    fn status(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async { Ok(MeetingTranscriptionResource::idle()) })
    }

    fn start(
        &self,
        request: MeetingTranscriptionStartRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        let input = request.input_path.unwrap();
        lock(&self.starts).push(input.clone());
        let transcript_path = self.transcripts.get(&input).unwrap().clone();
        let text = std::fs::read_to_string(&transcript_path).unwrap();
        Box::pin(async move {
            Ok(MeetingTranscriptionResource {
                session_id: Some("transcription-completed".to_owned()),
                source: Some(catalyst_local_api::MeetingTranscriptionSource::AudioUpload),
                state: MeetingTranscriptionState::Completed,
                transcript_path: Some(transcript_path),
                segments: vec![MeetingTranscriptSegmentResource {
                    start_ms: 0,
                    end_ms: Some(1_000),
                    speaker: None,
                    text,
                }],
                ..MeetingTranscriptionResource::default()
            })
        })
    }

    fn stop(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async {
            Err(catalyst_local_api::MeetingTranscriptionPortError::invalid_request())
        })
    }

    fn cleanup_live(&self, _session_id: &str) -> MeetingTranscriptionPortFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

impl MeetingTranscriptionPort for FixedTranscription {
    fn status(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        let resource = self.resource.clone();
        Box::pin(async move { Ok(resource) })
    }

    fn start(
        &self,
        _request: MeetingTranscriptionStartRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        let resource = self.resource.clone();
        Box::pin(async move { Ok(resource) })
    }

    fn stop(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async {
            Err(catalyst_local_api::MeetingTranscriptionPortError::invalid_request())
        })
    }

    fn cleanup_live(&self, _session_id: &str) -> MeetingTranscriptionPortFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

impl MeetingTranscriptionPort for FakeTranscription {
    fn status(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        let resource = lock(&self.resource).clone();
        Box::pin(async move { Ok(resource) })
    }

    fn start(
        &self,
        request: MeetingTranscriptionStartRequest,
    ) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        let mut resource =
            MeetingTranscriptionResource::starting("transcription-1", request.source);
        resource.state = MeetingTranscriptionState::Transcribing;
        *lock(&self.resource) = resource.clone();
        Box::pin(async move { Ok(resource) })
    }

    fn stop(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        Box::pin(async {
            Err(catalyst_local_api::MeetingTranscriptionPortError::invalid_request())
        })
    }

    fn cleanup_live(&self, _session_id: &str) -> MeetingTranscriptionPortFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }

    fn abort(&self) -> MeetingTranscriptionPortFuture<'_, MeetingTranscriptionResource> {
        *lock(&self.aborts) += 1;
        let mut resource = lock(&self.resource);
        resource.state = MeetingTranscriptionState::Aborted;
        let resource = resource.clone();
        Box::pin(async move { Ok(resource) })
    }
}

impl MeetingConversationPort for FakeConversation {
    fn resolve_skill(&self, skill_id: String) -> MeetingConversationFuture<SkillReferenceSnapshot> {
        Box::pin(async move {
            Ok(SkillReferenceSnapshot {
                id: skill_id,
                version: "1.0.0".to_owned(),
            })
        })
    }

    fn start_thread(&self, request: MeetingConversationStart) -> MeetingConversationFuture<String> {
        let mut starts = lock(&self.starts);
        starts.push(request);
        let thread_id = format!("thread-{}", starts.len());
        Box::pin(async move { Ok(thread_id) })
    }

    fn delete_thread(&self, thread_id: String) -> MeetingConversationFuture<()> {
        lock(&self.deleted).push(thread_id);
        Box::pin(async { Ok(()) })
    }

    fn start_turn(
        &self,
        thread_id: String,
        request: MeetingTurnRequest,
    ) -> MeetingConversationFuture<String> {
        let mut turns = lock(&self.turns);
        let turn_id = format!("turn-{}", turns.len() + 1);
        turns.push((thread_id, request));
        self.turns_changed.notify_one();
        Box::pin(async move { Ok(turn_id) })
    }

    fn observe_turn(
        &self,
        _thread_id: String,
        _turn_id: String,
    ) -> MeetingConversationFuture<MeetingTurnObservation> {
        let observation = Arc::clone(&self.observation);
        let changed = Arc::clone(&self.observation_changed);
        Box::pin(async move {
            loop {
                let notified = changed.notified();
                if let Some(observation) = lock(&observation).take() {
                    return Ok(observation);
                }
                notified.await;
            }
        })
    }

    fn inspect_turn(
        &self,
        _thread_id: String,
        _turn_id: String,
    ) -> MeetingConversationFuture<MeetingTurnState> {
        let state = lock(&self.inspection).unwrap_or(MeetingTurnState::InProgress);
        Box::pin(async move { Ok(state) })
    }

    fn interrupt_turn(&self, thread_id: String, turn_id: String) -> MeetingConversationFuture<()> {
        lock(&self.interrupted).push((thread_id, turn_id));
        *lock(&self.observation) = Some(MeetingTurnObservation::Interrupted);
        self.observation_changed.notify_waiters();
        Box::pin(async { Ok(()) })
    }

    fn wait_for_interaction_resolution(
        &self,
        _thread_id: String,
        _turn_id: String,
    ) -> MeetingConversationFuture<()> {
        let pending = Arc::clone(&self.pending);
        let changed = Arc::clone(&self.interaction_changed);
        Box::pin(async move {
            loop {
                let notified = changed.notified();
                if lock(&pending).is_empty() {
                    return Ok(());
                }
                notified.await;
            }
        })
    }

    fn pending_interactions(
        &self,
        _thread_id: String,
        _turn_ids: Vec<String>,
    ) -> MeetingConversationFuture<Vec<MeetingInteractionSnapshot>> {
        let pending = lock(&self.pending).clone();
        Box::pin(async move { Ok(pending) })
    }

    fn respond_to_interaction(
        &self,
        _thread_id: String,
        _turn_ids: Vec<String>,
        interaction_id: String,
        response: String,
    ) -> MeetingConversationFuture<()> {
        lock(&self.responses).push((interaction_id, response));
        Box::pin(async { Ok(()) })
    }
}

#[tokio::test]
async fn one_meeting_uses_one_hidden_thread_and_rejects_a_second_active_job() {
    let fixture = fixture();
    let request = initial_request(fixture.meeting_id.clone());

    let first = fixture
        .supervisor
        .start_initial("account-1", request.clone())
        .await
        .unwrap();
    let second = fixture.supervisor.start_initial("account-1", request).await;

    wait_for_turns(&fixture.conversation, 1).await;
    assert!(second.is_err());
    assert_eq!(fixture.supervisor.active_job_count().await.unwrap(), 1);
    assert_eq!(lock(&fixture.conversation.starts).len(), 1);
    let thread = lock(&fixture.conversation.starts)[0].clone();
    assert_eq!(thread.thread_source, "catalyst:meeting:workspace");
    assert!(!thread.activate);
    assert_eq!(lock(&fixture.conversation.turns).len(), 1);
    let service = fixture.service.lock().await;
    let detail = service.detail("account-1", &fixture.meeting_id).unwrap();
    assert_eq!(detail.meeting.thread_id.as_deref(), Some("thread-1"));
    assert_eq!(
        detail.meeting.workspace_path.as_deref(),
        Some(thread.cwd.as_path())
    );
    assert_eq!(detail.active_job.unwrap().job_id, first.job_id);
}

#[tokio::test]
async fn different_meetings_can_run_independent_jobs_concurrently() {
    let fixture = fixture();
    let source = fixture._temp.path().join("second-source.txt");
    std::fs::write(&source, "第二场会议逐字稿").unwrap();
    let second = {
        let mut service = fixture.service.lock().await;
        let detail = service
            .import_sources(
                "account-1",
                MeetingTitle::new("第二场会议").unwrap(),
                vec![ImportSource {
                    path: source,
                    original_name: None,
                }],
                12,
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
                13,
            )
            .unwrap();
        detail.meeting.meeting_id
    };

    let first_job = fixture
        .supervisor
        .start_initial("account-1", initial_request(fixture.meeting_id.clone()))
        .await
        .unwrap();
    let second_job = fixture
        .supervisor
        .start_initial("account-1", initial_request(second.clone()))
        .await
        .unwrap();

    wait_for_turns(&fixture.conversation, 2).await;
    assert_ne!(first_job.job_id, second_job.job_id);
    assert_eq!(lock(&fixture.conversation.starts).len(), 2);
    let service = fixture.service.lock().await;
    assert_eq!(
        service
            .detail("account-1", &fixture.meeting_id)
            .unwrap()
            .active_job
            .unwrap()
            .job_id,
        first_job.job_id
    );
    assert_eq!(
        service
            .detail("account-1", &second)
            .unwrap()
            .active_job
            .unwrap()
            .job_id,
        second_job.job_id
    );
}

#[tokio::test]
async fn trashed_meeting_rejects_new_generation_jobs() {
    let fixture = fixture();
    fixture
        .service
        .lock()
        .await
        .trash("account-1", &fixture.meeting_id, 12)
        .unwrap();

    let result = fixture
        .supervisor
        .start_initial("account-1", initial_request(fixture.meeting_id.clone()))
        .await;

    assert!(result.is_err());
    assert!(
        fixture
            .service
            .lock()
            .await
            .active_jobs()
            .unwrap()
            .is_empty()
    );
    assert!(lock(&fixture.conversation.starts).is_empty());
}

#[tokio::test]
async fn continue_reuses_the_job_thread_and_sends_a_scoped_prompt() {
    let fixture = fixture();
    let first = fixture
        .supervisor
        .start_initial("account-1", initial_request(fixture.meeting_id.clone()))
        .await
        .unwrap();
    wait_for_turns(&fixture.conversation, 1).await;
    {
        let mut service = fixture.service.lock().await;
        service
            .interrupt_job(&first.job_id, "app_shutdown", 20)
            .unwrap();
    }
    *lock(&fixture.conversation.inspection) = Some(MeetingTurnState::Interrupted);

    let continued = fixture
        .supervisor
        .continue_job("account-1", &fixture.meeting_id, &first.job_id)
        .await
        .unwrap();
    wait_for_turns(&fixture.conversation, 2).await;
    assert_eq!(continued.job_id, first.job_id);
    assert_eq!(continued.state, JobState::Running);
    assert_eq!(lock(&fixture.conversation.starts).len(), 1);
    let turns = lock(&fixture.conversation.turns).clone();
    assert_eq!(turns.len(), 2);
    assert_eq!(turns[0].0, turns[1].0);
    assert!(turns[1].1.prompt.contains("当前 Turn 目的：minutes"));
    let service = fixture.service.lock().await;
    let persisted_turns = service.job_turns(&first.job_id).unwrap();
    assert_eq!(persisted_turns.len(), 2);
    assert_eq!(
        [persisted_turns[0].sort_order, persisted_turns[1].sort_order],
        [0, 1]
    );
}

#[tokio::test]
async fn meeting_update_exposes_the_persisted_interaction_state() {
    let (api_state, mut events) = meeting_events();
    let fixture = fixture_with_api_state(Some(api_state));
    *lock(&fixture.conversation.observation) = Some(MeetingTurnObservation::WaitingForUser);
    lock(&fixture.conversation.pending).push(MeetingInteractionSnapshot {
        interaction_id: "interaction-1".to_owned(),
        prompt: "请确认称谓".to_owned(),
        options: vec!["甲方".to_owned(), "客户".to_owned()],
        created_at_ms: 0,
    });
    let job = fixture
        .supervisor
        .start_initial("account-1", initial_request(fixture.meeting_id.clone()))
        .await
        .unwrap();

    wait_for_published_state(&fixture, &mut events, &job.job_id, JobState::WaitingForUser).await;

    assert_eq!(
        fixture.service.lock().await.job(&job.job_id).unwrap().state,
        JobState::WaitingForUser
    );
}

#[tokio::test]
async fn normal_runtime_interaction_response_resumes_the_active_meeting_job() {
    let (api_state, mut events) = meeting_events();
    let fixture = fixture_with_api_state(Some(api_state));
    *lock(&fixture.conversation.observation) = Some(MeetingTurnObservation::WaitingForUser);
    lock(&fixture.conversation.pending).push(MeetingInteractionSnapshot {
        interaction_id: "interaction-1".to_owned(),
        prompt: "请确认称谓".to_owned(),
        options: vec!["甲方".to_owned(), "客户".to_owned()],
        created_at_ms: 0,
    });
    let job = fixture
        .supervisor
        .start_initial("account-1", initial_request(fixture.meeting_id.clone()))
        .await
        .unwrap();
    wait_for_published_state(&fixture, &mut events, &job.job_id, JobState::WaitingForUser).await;

    // Subscribe again before releasing the interaction so only a new publication can prove resume.
    let mut resumed = events_for_fixture(&fixture);
    fixture.conversation.resolve_runtime_interaction();
    wait_for_published_state(&fixture, &mut resumed, &job.job_id, JobState::Running).await;
}

#[tokio::test]
async fn meeting_reply_does_not_replace_a_pending_runtime_interaction() {
    let fixture = fixture();
    *lock(&fixture.conversation.observation) = Some(MeetingTurnObservation::WaitingForUser);
    lock(&fixture.conversation.pending).push(MeetingInteractionSnapshot {
        interaction_id: "interaction-1".to_owned(),
        prompt: "请确认称谓".to_owned(),
        options: vec!["甲方".to_owned(), "客户".to_owned()],
        created_at_ms: 0,
    });
    let job = fixture
        .supervisor
        .start_initial("account-1", initial_request(fixture.meeting_id.clone()))
        .await
        .unwrap();
    wait_for_state(&fixture.service, &job.job_id, JobState::WaitingForUser).await;

    let reply = fixture
        .supervisor
        .reply_job(
            "account-1",
            &fixture.meeting_id,
            &job.job_id,
            "使用客户称谓".to_owned(),
        )
        .await;

    assert!(reply.is_err());
    assert_eq!(
        fixture.service.lock().await.job(&job.job_id).unwrap().state,
        JobState::WaitingForUser
    );
    assert_eq!(lock(&fixture.conversation.turns).len(), 1);
}

#[tokio::test]
async fn waiting_for_user_cannot_be_stopped() {
    let fixture = fixture();
    *lock(&fixture.conversation.observation) = Some(MeetingTurnObservation::WaitingForUser);
    lock(&fixture.conversation.pending).push(MeetingInteractionSnapshot {
        interaction_id: "interaction-1".to_owned(),
        prompt: "请确认称谓".to_owned(),
        options: vec!["甲方".to_owned(), "客户".to_owned()],
        created_at_ms: 0,
    });
    let job = fixture
        .supervisor
        .start_initial("account-1", initial_request(fixture.meeting_id.clone()))
        .await
        .unwrap();
    wait_for_state(&fixture.service, &job.job_id, JobState::WaitingForUser).await;

    let stopped = fixture
        .supervisor
        .stop_job("account-1", &fixture.meeting_id, &job.job_id)
        .await;

    assert!(stopped.is_err());
    assert_eq!(
        fixture.service.lock().await.job(&job.job_id).unwrap().state,
        JobState::WaitingForUser
    );
    assert!(lock(&fixture.conversation.interrupted).is_empty());
}

#[tokio::test]
async fn abandon_marks_the_job_and_removes_only_its_run_directory() {
    let fixture = fixture();
    let job = fixture
        .supervisor
        .start_initial("account-1", initial_request(fixture.meeting_id.clone()))
        .await
        .unwrap();
    wait_for_turns(&fixture.conversation, 1).await;
    let workspace = fixture
        .service
        .lock()
        .await
        .detail("account-1", &fixture.meeting_id)
        .unwrap()
        .meeting
        .workspace_path
        .unwrap();
    let job_root = workspace.join(job.goal.workspace_relative_path());
    assert!(job_root.is_dir());

    fixture
        .supervisor
        .abandon_job("account-1", &fixture.meeting_id, &job.job_id)
        .await
        .unwrap();

    let persisted = fixture.service.lock().await.job(&job.job_id).unwrap();
    assert_eq!(persisted.state, JobState::Failed);
    assert_eq!(persisted.error_code.as_deref(), Some("user_abandoned"));
    assert!(!job_root.exists());
    assert!(workspace.exists());
}

#[tokio::test]
async fn stop_aborts_high_quality_transcription_without_removing_the_formal_recording() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let recording = temp.path().join("recording.wav");
    std::fs::write(&recording, "formal recording").unwrap();
    let mut service = MeetingService::open(&root).unwrap();
    let detail = service
        .import_sources(
            "account-1",
            MeetingTitle::new("录音会议").unwrap(),
            vec![ImportSource {
                path: recording,
                original_name: None,
            }],
            10,
        )
        .unwrap();
    let source_id = detail.sources[0].source_id.clone();
    service
        .confirm_sources(
            "account-1",
            &detail.meeting.meeting_id,
            vec![SourceAssignment {
                source_id: source_id.clone(),
                segment_id: Some(SegmentId::generate().unwrap()),
                role: SourceRole::SegmentMaterial,
                media_type: SourceMediaType::Audio,
                sort_order: 0,
            }],
            11,
        )
        .unwrap();
    let meeting_id = detail.meeting.meeting_id;
    let service = Arc::new(AsyncMutex::new(service));
    let transcription = Arc::new(FakeTranscription {
        resource: Mutex::new(MeetingTranscriptionResource::idle()),
        aborts: Mutex::new(0),
    });
    let conversation = Arc::new(FakeConversation::default());
    let supervisor = MeetingJobSupervisor::new_with_transcription(
        service.clone(),
        ConversationWorkspaceStore::new(temp.path().join("workspaces")),
        conversation.clone(),
        Some(transcription.clone()),
        None,
    );
    let job = supervisor
        .start_initial("account-1", initial_request(meeting_id.clone()))
        .await
        .unwrap();
    wait_for_transcription(&transcription).await;

    supervisor
        .stop_job("account-1", &meeting_id, &job.job_id)
        .await
        .unwrap();

    assert_eq!(*lock(&transcription.aborts), 1);
    assert!(
        service
            .lock()
            .await
            .source_path("account-1", &meeting_id, &source_id)
            .unwrap()
            .is_file()
    );
    let persisted = service.lock().await.job(&job.job_id).unwrap();
    assert_eq!(persisted.state, JobState::Interrupted);
    assert_eq!(persisted.error_code.as_deref(), Some("user_stopped"));
    assert!(
        supervisor
            .reply_job("account-1", &meeting_id, &job.job_id, "补充要求".to_owned(),)
            .await
            .is_err()
    );
    assert!(lock(&conversation.turns).is_empty());
}

#[tokio::test]
async fn empty_completed_audio_transcript_reports_invalid_transcript() {
    let temp = TempDir::new().unwrap();
    let transcript = temp.path().join("agent-transcript.md");
    std::fs::write(&transcript, "").unwrap();
    let (meeting_id, service, supervisor) = audio_job_supervisor(
        &temp,
        MeetingTranscriptionResource {
            session_id: Some("transcription-empty".to_owned()),
            source: Some(catalyst_local_api::MeetingTranscriptionSource::AudioUpload),
            state: MeetingTranscriptionState::Completed,
            transcript_path: Some(transcript),
            ..MeetingTranscriptionResource::default()
        },
    );

    let job = supervisor
        .start_initial("account-1", initial_request(meeting_id))
        .await
        .unwrap();
    wait_for_state(&service, &job.job_id, JobState::Failed).await;

    let persisted = service.lock().await.job(&job.job_id).unwrap();
    assert_eq!(
        persisted.error_code.as_deref(),
        Some("meeting_transcript_invalid")
    );
    let workspace = service
        .lock()
        .await
        .detail("account-1", &persisted.meeting_id)
        .unwrap()
        .meeting
        .workspace_path
        .unwrap();
    assert!(!workspace.join(job.goal.workspace_relative_path()).exists());
}

#[tokio::test]
async fn failed_audio_transcript_preserves_the_specific_invalid_transcript_error() {
    let temp = TempDir::new().unwrap();
    let (meeting_id, service, supervisor) = audio_job_supervisor(
        &temp,
        MeetingTranscriptionResource {
            session_id: Some("transcription-invalid".to_owned()),
            source: Some(catalyst_local_api::MeetingTranscriptionSource::AudioUpload),
            state: MeetingTranscriptionState::Failed,
            error_code: Some("meeting_transcript_invalid".to_owned()),
            ..MeetingTranscriptionResource::default()
        },
    );

    let job = supervisor
        .start_initial("account-1", initial_request(meeting_id))
        .await
        .unwrap();
    wait_for_state(&service, &job.job_id, JobState::Failed).await;

    let persisted = service.lock().await.job(&job.job_id).unwrap();
    assert_eq!(
        persisted.error_code.as_deref(),
        Some("meeting_transcript_invalid")
    );
}

#[tokio::test]
async fn multiple_audio_sources_continue_and_merge_in_confirmed_order() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let first_recording = temp.path().join("first.wav");
    let second_recording = temp.path().join("second.wav");
    let first_transcript = temp.path().join("first-transcript.md");
    let second_transcript = temp.path().join("second-transcript.md");
    std::fs::write(&first_recording, "first recording").unwrap();
    std::fs::write(&second_recording, "second recording").unwrap();
    std::fs::write(&first_transcript, "第一份内容\n").unwrap();
    std::fs::write(&second_transcript, "第二份内容\n").unwrap();
    let mut service = MeetingService::open(&root).unwrap();
    let detail = service
        .import_sources(
            "account-1",
            MeetingTitle::new("分段录音会议").unwrap(),
            vec![
                ImportSource {
                    path: second_recording,
                    original_name: None,
                },
                ImportSource {
                    path: first_recording,
                    original_name: None,
                },
            ],
            10,
        )
        .unwrap();
    let first_source_id = detail.sources[1].source_id.clone();
    let second_source_id = detail.sources[0].source_id.clone();
    service
        .confirm_sources(
            "account-1",
            &detail.meeting.meeting_id,
            vec![
                SourceAssignment {
                    source_id: first_source_id.clone(),
                    segment_id: Some(SegmentId::generate().unwrap()),
                    role: SourceRole::SegmentMaterial,
                    media_type: SourceMediaType::Audio,
                    sort_order: 0,
                },
                SourceAssignment {
                    source_id: second_source_id.clone(),
                    segment_id: Some(SegmentId::generate().unwrap()),
                    role: SourceRole::SegmentMaterial,
                    media_type: SourceMediaType::Audio,
                    sort_order: 1,
                },
            ],
            11,
        )
        .unwrap();
    let meeting_id = detail.meeting.meeting_id;
    let first_source_path = service
        .source_path("account-1", &meeting_id, &first_source_id)
        .unwrap();
    let second_source_path = service
        .source_path("account-1", &meeting_id, &second_source_id)
        .unwrap();
    let service = Arc::new(AsyncMutex::new(service));
    let conversation = Arc::new(FakeConversation::default());
    let transcription = Arc::new(SequencedTranscription {
        transcripts: HashMap::from([
            (first_source_path.clone(), first_transcript),
            (second_source_path.clone(), second_transcript),
        ]),
        starts: Mutex::new(Vec::new()),
    });
    let supervisor = MeetingJobSupervisor::new_with_transcription(
        service.clone(),
        ConversationWorkspaceStore::new(temp.path().join("workspaces")),
        conversation.clone(),
        Some(transcription.clone()),
        None,
    );

    let job = supervisor
        .start_initial("account-1", initial_request(meeting_id.clone()))
        .await
        .unwrap();
    wait_for_turns(&conversation, 1).await;

    assert_eq!(
        *lock(&transcription.starts),
        vec![first_source_path, second_source_path]
    );
    let workspace = service
        .lock()
        .await
        .detail("account-1", &meeting_id)
        .unwrap()
        .meeting
        .workspace_path
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(
            workspace
                .join(job.goal.workspace_relative_path())
                .join("output/high-quality-transcript.md")
        )
        .unwrap(),
        "# 高质量逐字稿\n\n## Segment 1\n\n[00:00.000 - 00:01.000] [first.wav] 第一份内容\n\n## Segment 2\n\n[00:00.000 - 00:01.000] [second.wav] 第二份内容\n"
    );

    supervisor
        .abandon_job("account-1", &meeting_id, &job.job_id)
        .await
        .unwrap();
}

fn audio_job_supervisor(
    temp: &TempDir,
    resource: MeetingTranscriptionResource,
) -> (
    MeetingId,
    Arc<AsyncMutex<MeetingService>>,
    MeetingJobSupervisor,
) {
    let root = temp.path().join("meetings");
    let recording = temp.path().join("recording.wav");
    std::fs::write(&recording, "formal recording").unwrap();
    let mut service = MeetingService::open(&root).unwrap();
    let detail = service
        .import_sources(
            "account-1",
            MeetingTitle::new("录音会议").unwrap(),
            vec![ImportSource {
                path: recording,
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
                media_type: SourceMediaType::Audio,
                sort_order: 0,
            }],
            11,
        )
        .unwrap();
    let meeting_id = detail.meeting.meeting_id;
    let service = Arc::new(AsyncMutex::new(service));
    let supervisor = MeetingJobSupervisor::new_with_transcription(
        service.clone(),
        ConversationWorkspaceStore::new(temp.path().join("workspaces")),
        Arc::new(FakeConversation::default()),
        Some(Arc::new(FixedTranscription { resource })),
        None,
    );
    (meeting_id, service, supervisor)
}

struct Fixture {
    _temp: TempDir,
    meeting_id: MeetingId,
    service: Arc<AsyncMutex<MeetingService>>,
    conversation: Arc<FakeConversation>,
    supervisor: MeetingJobSupervisor,
    api_state: Option<ApiState>,
}

fn fixture() -> Fixture {
    fixture_with_api_state(None)
}

fn fixture_with_api_state(api_state: Option<ApiState>) -> Fixture {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let source = temp.path().join("source.txt");
    std::fs::write(&source, "会议逐字稿").unwrap();
    let mut service = MeetingService::open(&root).unwrap();
    let detail = service
        .import_sources(
            "account-1",
            MeetingTitle::new("产品评审").unwrap(),
            vec![ImportSource {
                path: source,
                original_name: None,
            }],
            10,
        )
        .unwrap();
    let segment_id = SegmentId::generate().unwrap();
    service
        .confirm_sources(
            "account-1",
            &detail.meeting.meeting_id,
            vec![SourceAssignment {
                source_id: detail.sources[0].source_id.clone(),
                segment_id: Some(segment_id),
                role: SourceRole::SegmentMaterial,
                media_type: SourceMediaType::Transcript,
                sort_order: 0,
            }],
            11,
        )
        .unwrap();
    let service = Arc::new(AsyncMutex::new(service));
    let conversation = Arc::new(FakeConversation::default());
    let supervisor = MeetingJobSupervisor::new(
        service.clone(),
        ConversationWorkspaceStore::new(temp.path().join("workspaces")),
        conversation.clone(),
        api_state.clone(),
    );
    Fixture {
        _temp: temp,
        meeting_id: detail.meeting.meeting_id,
        service,
        conversation,
        supervisor,
        api_state,
    }
}

fn initial_request(meeting_id: MeetingId) -> StartInitialMeetingJob {
    StartInitialMeetingJob {
        meeting_id,
        outputs: vec![MinuteKind::Detailed],
        prompt: "突出行动项".to_owned(),
        model_id: "gpt-5.4".to_owned(),
        reasoning_effort: "high".to_owned(),
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

async fn wait_for_turns(conversation: &FakeConversation, expected: usize) {
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let changed = conversation.turns_changed.notified();
            if lock(&conversation.turns).len() >= expected {
                return;
            }
            changed.await;
        }
    })
    .await
    .expect("meeting turn was not started");
}

fn meeting_events() -> (ApiState, EventSubscription) {
    let journal = EventJournal::new("meeting-job-test", 32);
    let events = journal.subscribe();
    let state = ApiState::new(
        RequestAuthenticator::new(
            CapabilityToken::generate().unwrap(),
            ["http://tauri.localhost"],
        ),
        BootstrapSnapshot::new("meeting-job-test", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active(),
            RuntimeSnapshot::ready(36),
        ),
        journal,
    );
    (state, events)
}

fn events_for_fixture(fixture: &Fixture) -> EventSubscription {
    fixture
        .api_state
        .as_ref()
        .unwrap()
        .event_journal()
        .subscribe()
}

async fn wait_for_published_state(
    fixture: &Fixture,
    events: &mut EventSubscription,
    job_id: &catalyst_meeting::JobId,
    expected: JobState,
) {
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let event = events.recv().await.unwrap();
            if event.kind() == "meeting.updated"
                && event.payload()["meetingId"] == fixture.meeting_id.as_str()
                && fixture.service.lock().await.job(job_id).unwrap().state == expected
            {
                return;
            }
        }
    })
    .await
    .expect("meeting update must expose the persisted job state");
}

async fn wait_for_state(
    service: &AsyncMutex<MeetingService>,
    job_id: &catalyst_meeting::JobId,
    expected: JobState,
) {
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

async fn wait_for_transcription(transcription: &FakeTranscription) {
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if lock(&transcription.resource).state == MeetingTranscriptionState::Transcribing {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

use std::fs::{self, File};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

mod support;

use catalyst_core_service::{
    ConversationWorkspaceStore, MeetingConversationError, MeetingConversationFuture,
    MeetingConversationPort, MeetingConversationStart, MeetingJobSupervisor,
    MeetingTurnObservation, MeetingTurnRequest, MeetingTurnState, StartAiEditMeetingJob,
    StartInitialMeetingJob, discover_minute_outputs,
};
use catalyst_meeting::{
    ImportSource, JobState, MeetingId, MeetingService, MeetingTitle, MinuteKind, SegmentId,
    SourceAssignment, SourceMediaType, SourceRole,
};
use catalyst_protocol::SkillReferenceSnapshot;
use support::CompletedAudioTranscription;
use tempfile::TempDir;
use tokio::sync::Mutex as AsyncMutex;
use zip::write::SimpleFileOptions;

#[tokio::test]
async fn same_segment_audio_is_merged_from_funasr_fragments_by_time() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let microphone = temp.path().join("microphone.wav");
    let system = temp.path().join("system.wav");
    fs::write(&microphone, b"microphone").unwrap();
    fs::write(&system, b"system").unwrap();
    let mut meeting = MeetingService::open(&root).unwrap();
    let detail = meeting
        .import_sources(
            "account-1",
            MeetingTitle::new("双轨录音").unwrap(),
            vec![
                ImportSource {
                    path: microphone,
                    original_name: None,
                },
                ImportSource {
                    path: system,
                    original_name: None,
                },
            ],
            1,
        )
        .unwrap();
    let segment_id = SegmentId::generate().unwrap();
    meeting
        .confirm_sources(
            "account-1",
            &detail.meeting.meeting_id,
            detail
                .sources
                .iter()
                .map(|source| SourceAssignment {
                    source_id: source.source_id.clone(),
                    segment_id: Some(segment_id.clone()),
                    role: SourceRole::SegmentMaterial,
                    media_type: SourceMediaType::Audio,
                    sort_order: 0,
                })
                .collect(),
            2,
        )
        .unwrap();
    let meeting_id = detail.meeting.meeting_id;
    let service = Arc::new(AsyncMutex::new(meeting));
    let conversation = Arc::new(CompletingConversation {
        cwd: Mutex::new(None),
        turns: Mutex::new(Vec::new()),
        omit_brief: Mutex::new(false),
        omit_brief_once: Mutex::new(false),
        observation: Mutex::new(MeetingTurnObservation::Completed),
        deleted: Mutex::new(Vec::new()),
        unavailable_skill: Mutex::new(None),
    });
    let transcription = Arc::new(CompletedAudioTranscription::default());
    let supervisor = MeetingJobSupervisor::new_with_transcription(
        service.clone(),
        ConversationWorkspaceStore::new(temp.path().join("workspaces")),
        conversation.clone(),
        Some(transcription.clone()),
        None,
    );

    let job = supervisor
        .start_initial(
            "account-1",
            StartInitialMeetingJob {
                meeting_id: meeting_id.clone(),
                outputs: vec![MinuteKind::Detailed],
                prompt: String::new(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "high".to_owned(),
            },
        )
        .await
        .unwrap();
    wait_for_terminal(&service, &job.job_id).await;

    let detail = service
        .lock()
        .await
        .detail("account-1", &meeting_id)
        .unwrap();
    let transcript = detail.transcript.unwrap();
    let markdown = fs::read_to_string(root.join(transcript.markdown_relative_path)).unwrap();
    assert!(markdown.find("系统先说").unwrap() < markdown.find("麦克风后说").unwrap());
    assert!(markdown.contains("[system.wav] SYS 系统先说"));
    assert!(markdown.contains("[microphone.wav] MIC 麦克风后说"));
    assert_eq!(transcription.start_count(), 2);
    assert_eq!(lock(&conversation.turns).len(), 1);
}

#[test]
fn minute_discovery_requires_exactly_the_selected_valid_docx_files() {
    let temp = TempDir::new().unwrap();
    let detailed = temp
        .path()
        .join("【会议纪要·详细版】meeting-transcript.docx");
    let brief = temp
        .path()
        .join("【会议纪要·精简版】meeting-transcript.docx");
    write_docx(&detailed, "detailed");
    write_docx(&brief, "brief");

    let found =
        discover_minute_outputs(temp.path(), &[MinuteKind::Detailed, MinuteKind::Brief]).unwrap();
    assert_eq!(found.len(), 2);
    assert_eq!(found[0].0, MinuteKind::Detailed);
    assert_eq!(found[1].0, MinuteKind::Brief);

    fs::remove_file(brief).unwrap();
    assert!(
        discover_minute_outputs(temp.path(), &[MinuteKind::Detailed, MinuteKind::Brief]).is_err()
    );
}

#[tokio::test]
async fn initial_generation_selects_only_meeting_skill_and_publishes_all_outputs() {
    let fixture = generation_fixture(false);
    let job = fixture
        .supervisor
        .start_initial(
            "account-1",
            StartInitialMeetingJob {
                meeting_id: fixture.meeting_id.clone(),
                outputs: vec![MinuteKind::Detailed, MinuteKind::Brief],
                prompt: "突出行动项".to_owned(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "high".to_owned(),
            },
        )
        .await
        .unwrap();

    wait_for_terminal(&fixture.service, &job.job_id).await;
    let service = fixture.service.lock().await;
    let persisted = service.job(&job.job_id).unwrap();
    assert_eq!(persisted.state, JobState::Completed);
    let detail = service.detail("account-1", &fixture.meeting_id).unwrap();
    assert!(detail.transcript.is_some());
    assert_eq!(detail.minute_versions.len(), 2);
    let turns = lock(&fixture.conversation.turns);
    assert_eq!(turns.len(), 1);
    assert_eq!(
        turns[0]
            .explicit_skills
            .iter()
            .map(|skill| skill.id.as_str())
            .collect::<Vec<_>>(),
        vec!["meeting-minute"]
    );
    let prompt = &turns[0].prompt;
    assert_no_word_generation_contract(prompt);
    assert!(prompt.contains("--outputs detailed,brief"));
    assert!(prompt.contains("用户要求：突出行动项"));
    let job_root = job.goal.workspace_relative_path();
    assert!(prompt.contains(&format!(
        "主要输入：{job_root}/input/meeting-transcript.txt"
    )));
    assert!(prompt.contains(&format!("背景资料目录：{job_root}/input/references")));
    assert!(prompt.contains(&format!("交付目录：{job_root}/input")));
    let workspace = detail.meeting.workspace_path.as_ref().unwrap();
    assert!(!workspace.join(job.goal.workspace_relative_path()).exists());
    assert!(workspace.exists());
}

#[tokio::test]
async fn reconciliation_prompt_and_manifest_name_the_current_job_paths() {
    let fixture = generation_fixture_with_source(true, true);
    *lock(&fixture.conversation.observation) = MeetingTurnObservation::Interrupted;
    let job = fixture
        .supervisor
        .start_initial(
            "account-1",
            StartInitialMeetingJob {
                meeting_id: fixture.meeting_id.clone(),
                outputs: vec![MinuteKind::Detailed],
                prompt: String::new(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "high".to_owned(),
            },
        )
        .await
        .unwrap();

    wait_for_state(&fixture.service, &job.job_id, JobState::Interrupted).await;
    let prompt = lock(&fixture.conversation.turns)[0].prompt.clone();
    let job_root = job.goal.workspace_relative_path();
    assert!(prompt.contains(&format!("资料清单：{job_root}/input/segments.json")));
    assert!(prompt.contains("audioTranscript 是已完成的录音转写"));
    assert!(prompt.contains("包含 Word 逐字稿：true"));
    assert!(prompt.contains(&format!(
        "唯一结果：{job_root}/output/high-quality-transcript.md"
    )));

    let workspace = fixture
        .service
        .lock()
        .await
        .detail("account-1", &fixture.meeting_id)
        .unwrap()
        .meeting
        .workspace_path
        .unwrap();
    let manifest: serde_json::Value = serde_json::from_slice(
        &fs::read(
            workspace
                .join(job.goal.workspace_relative_path())
                .join("input/segments.json"),
        )
        .unwrap(),
    )
    .unwrap();
    let segment = &manifest["segments"][0];
    let source = &segment["sources"][0];
    let source_id = source["sourceId"].as_str().unwrap();
    let segment_id = segment["segmentId"].as_str().unwrap();
    assert_eq!(
        source["path"].as_str().unwrap(),
        format!("{job_root}/input/segments/0000-{segment_id}/{source_id}.docx")
    );
}

#[tokio::test]
async fn supplement_generation_reuses_the_formal_transcript_and_rejects_existing_kinds() {
    let fixture = generation_fixture(true);
    let initial = fixture
        .supervisor
        .start_initial(
            "account-1",
            StartInitialMeetingJob {
                meeting_id: fixture.meeting_id.clone(),
                outputs: vec![MinuteKind::Detailed],
                prompt: String::new(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "high".to_owned(),
            },
        )
        .await
        .unwrap();
    wait_for_terminal(&fixture.service, &initial.job_id).await;
    let transcript_before = fixture
        .service
        .lock()
        .await
        .detail("account-1", &fixture.meeting_id)
        .unwrap()
        .transcript
        .unwrap();
    *lock(&fixture.conversation.omit_brief) = false;

    let supplement = fixture
        .supervisor
        .start_initial(
            "account-1",
            StartInitialMeetingJob {
                meeting_id: fixture.meeting_id.clone(),
                outputs: vec![MinuteKind::Brief],
                prompt: "只补充精简版".to_owned(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "high".to_owned(),
            },
        )
        .await
        .unwrap();
    assert_eq!(supplement.stage, catalyst_meeting::JobStage::Minutes);
    wait_for_terminal(&fixture.service, &supplement.job_id).await;

    let service = fixture.service.lock().await;
    let current = service.detail("account-1", &fixture.meeting_id).unwrap();
    assert_eq!(current.transcript.as_ref(), Some(&transcript_before));
    assert_eq!(current.minute_versions.len(), 2);
    assert!(
        current
            .minute_versions
            .iter()
            .any(|version| { version.minute_kind == MinuteKind::Brief })
    );
    drop(service);
    assert_eq!(lock(&fixture.conversation.turns).len(), 2);
    assert_eq!(
        lock(&fixture.conversation.turns)[1].explicit_skills[0].id,
        "meeting-minute"
    );

    let duplicate = fixture
        .supervisor
        .start_initial(
            "account-1",
            StartInitialMeetingJob {
                meeting_id: fixture.meeting_id.clone(),
                outputs: vec![MinuteKind::Detailed, MinuteKind::Redacted],
                prompt: String::new(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "high".to_owned(),
            },
        )
        .await;
    assert!(duplicate.is_err());
}

#[tokio::test]
async fn missing_selected_output_fails_and_publishes_no_minute_version() {
    let fixture = generation_fixture(true);
    let job = fixture
        .supervisor
        .start_initial(
            "account-1",
            StartInitialMeetingJob {
                meeting_id: fixture.meeting_id.clone(),
                outputs: vec![MinuteKind::Detailed, MinuteKind::Brief],
                prompt: String::new(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "medium".to_owned(),
            },
        )
        .await
        .unwrap();

    wait_for_terminal(&fixture.service, &job.job_id).await;
    let service = fixture.service.lock().await;
    let persisted = service.job(&job.job_id).unwrap();
    assert_eq!(persisted.state, JobState::Failed);
    assert_eq!(
        persisted.error_code.as_deref(),
        Some("meeting_outputs_invalid")
    );
    assert!(
        service
            .detail("account-1", &fixture.meeting_id)
            .unwrap()
            .minute_versions
            .is_empty()
    );
    let workspace = service
        .detail("account-1", &fixture.meeting_id)
        .unwrap()
        .meeting
        .workspace_path
        .unwrap();
    assert!(!workspace.join(job.goal.workspace_relative_path()).exists());
    assert_eq!(lock(&fixture.conversation.turns).len(), 2);
}

#[tokio::test]
async fn missing_output_gets_one_unattended_repair_turn_and_completes() {
    let fixture = generation_fixture(false);
    *lock(&fixture.conversation.omit_brief_once) = true;
    let job = fixture
        .supervisor
        .start_initial(
            "account-1",
            StartInitialMeetingJob {
                meeting_id: fixture.meeting_id.clone(),
                outputs: vec![MinuteKind::Detailed, MinuteKind::Brief],
                prompt: String::new(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "medium".to_owned(),
            },
        )
        .await
        .unwrap();

    wait_for_terminal(&fixture.service, &job.job_id).await;
    let service = fixture.service.lock().await;
    assert_eq!(service.job(&job.job_id).unwrap().state, JobState::Completed);
    assert_eq!(
        service
            .detail("account-1", &fixture.meeting_id)
            .unwrap()
            .minute_versions
            .len(),
        2
    );
    let turns = lock(&fixture.conversation.turns);
    assert_eq!(turns.len(), 2);
    for turn in turns.iter() {
        assert_no_word_generation_contract(&turn.prompt);
    }
    assert!(turns[1].prompt.contains("上一个 Turn 已结束"));
    assert!(turns[1].prompt.contains("detailed：DOCX 结构检查通过"));
    assert!(turns[1].prompt.contains("brief：缺失"));
}

fn assert_no_word_generation_contract(prompt: &str) {
    for policy in [
        "使用已提供的会议纪要能力生成并验证最终 Word。",
        "不得调用未在能力目录声明的 renderer package 或 script。",
        "不得使用 Pandoc 默认 DOCX、临时渲染脚本、Python DOCX 或纯文本替代最终 Word。",
        "这是无人值守任务；不得询问用户是否继续，不得等待用户确认，必须连续执行到最终 Word 已生成并验证，或明确失败。",
        "文档生成或验证失败时必须如实失败，不得声明交付完成。",
    ] {
        assert!(
            !prompt.contains(policy),
            "unexpected injected policy: {policy}"
        );
    }
}

#[tokio::test]
async fn word_transcript_uses_documents_before_the_meeting_skill() {
    let fixture = generation_fixture_with_source(true, true);
    let job = fixture
        .supervisor
        .start_initial(
            "account-1",
            StartInitialMeetingJob {
                meeting_id: fixture.meeting_id.clone(),
                outputs: vec![MinuteKind::Detailed],
                prompt: String::new(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "high".to_owned(),
            },
        )
        .await
        .unwrap();

    wait_for_terminal(&fixture.service, &job.job_id).await;
    assert_eq!(
        lock(&fixture.conversation.turns)
            .iter()
            .map(|turn| turn.explicit_skills[0].id.as_str())
            .collect::<Vec<_>>(),
        vec!["documents", "meeting-minute"]
    );
}

#[tokio::test]
async fn ai_edit_uses_documents_and_publishes_an_immutable_child_version() {
    let fixture = generation_fixture(true);
    let initial = fixture
        .supervisor
        .start_initial(
            "account-1",
            StartInitialMeetingJob {
                meeting_id: fixture.meeting_id.clone(),
                outputs: vec![MinuteKind::Detailed],
                prompt: String::new(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "high".to_owned(),
            },
        )
        .await
        .unwrap();
    wait_for_terminal(&fixture.service, &initial.job_id).await;
    let source = fixture
        .service
        .lock()
        .await
        .detail("account-1", &fixture.meeting_id)
        .unwrap()
        .minute_versions[0]
        .version_id
        .clone();

    let edit = fixture
        .supervisor
        .start_ai_edit(
            "account-1",
            StartAiEditMeetingJob {
                meeting_id: fixture.meeting_id.clone(),
                source_version_id: source.clone(),
                prompt: "把行动项提前".to_owned(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "high".to_owned(),
            },
        )
        .await
        .unwrap();
    wait_for_terminal(&fixture.service, &edit.job_id).await;

    let service = fixture.service.lock().await;
    let detail = service.detail("account-1", &fixture.meeting_id).unwrap();
    assert_eq!(detail.minute_versions.len(), 2);
    assert_eq!(
        detail.minute_versions[0].parent_version_id.as_ref(),
        Some(&source)
    );
    let turns = lock(&fixture.conversation.turns);
    assert_eq!(turns.last().unwrap().explicit_skills[0].id, "documents");
    let prompt = &turns.last().unwrap().prompt;
    let job_root = edit.goal.workspace_relative_path();
    assert!(prompt.contains("把行动项提前"));
    assert!(prompt.contains(&format!("只读原稿：{job_root}/input/base.docx")));
    assert!(prompt.contains(&format!("待修改副本：{job_root}/output/result.docx")));
}

#[tokio::test]
async fn missing_skill_prevents_a_turn_and_ai_edit_failure_preserves_the_source_version() {
    let fixture = generation_fixture(true);
    let initial = fixture
        .supervisor
        .start_initial(
            "account-1",
            StartInitialMeetingJob {
                meeting_id: fixture.meeting_id.clone(),
                outputs: vec![MinuteKind::Detailed],
                prompt: String::new(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "high".to_owned(),
            },
        )
        .await
        .unwrap();
    wait_for_terminal(&fixture.service, &initial.job_id).await;
    let source = fixture
        .service
        .lock()
        .await
        .detail("account-1", &fixture.meeting_id)
        .unwrap()
        .minute_versions[0]
        .version_id
        .clone();
    let turns_before = lock(&fixture.conversation.turns).len();
    *lock(&fixture.conversation.unavailable_skill) = Some("documents".to_owned());

    let edit = fixture
        .supervisor
        .start_ai_edit(
            "account-1",
            StartAiEditMeetingJob {
                meeting_id: fixture.meeting_id.clone(),
                source_version_id: source.clone(),
                prompt: "把行动项提前".to_owned(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "high".to_owned(),
            },
        )
        .await
        .unwrap();
    wait_for_terminal(&fixture.service, &edit.job_id).await;

    let service = fixture.service.lock().await;
    assert_eq!(service.job(&edit.job_id).unwrap().state, JobState::Failed);
    let versions = service
        .detail("account-1", &fixture.meeting_id)
        .unwrap()
        .minute_versions;
    assert_eq!(versions.len(), 1);
    assert_eq!(versions[0].version_id, source);
    assert_eq!(lock(&fixture.conversation.turns).len(), turns_before);
}

#[tokio::test]
async fn continue_always_starts_a_new_turn_with_a_scoped_prompt() {
    let fixture = generation_fixture(false);
    *lock(&fixture.conversation.observation) = MeetingTurnObservation::Interrupted;
    let initial = fixture
        .supervisor
        .start_initial(
            "account-1",
            StartInitialMeetingJob {
                meeting_id: fixture.meeting_id.clone(),
                outputs: vec![MinuteKind::Detailed, MinuteKind::Brief],
                prompt: String::new(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "high".to_owned(),
            },
        )
        .await
        .unwrap();
    wait_for_state(&fixture.service, &initial.job_id, JobState::Interrupted).await;
    *lock(&fixture.conversation.observation) = MeetingTurnObservation::Completed;

    fixture
        .supervisor
        .continue_job("account-1", &fixture.meeting_id, &initial.job_id)
        .await
        .unwrap();
    wait_for_terminal(&fixture.service, &initial.job_id).await;

    {
        let turns = lock(&fixture.conversation.turns);
        assert_eq!(turns.len(), 2);
        assert!(turns[1].prompt.contains("当前 Turn 目的：minutes"));
    }
    let persisted = fixture.service.lock().await.job(&initial.job_id).unwrap();
    assert_eq!(
        persisted.state,
        JobState::Completed,
        "unexpected continuation failure: {:?}",
        persisted.error_code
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
        2
    );
}

#[tokio::test]
async fn reconciliation_continue_is_scoped_before_advancing_to_minutes() {
    let fixture = generation_fixture_with_source(true, true);
    *lock(&fixture.conversation.observation) = MeetingTurnObservation::Interrupted;
    let job = fixture
        .supervisor
        .start_initial(
            "account-1",
            StartInitialMeetingJob {
                meeting_id: fixture.meeting_id.clone(),
                outputs: vec![MinuteKind::Detailed],
                prompt: String::new(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "high".to_owned(),
            },
        )
        .await
        .unwrap();
    wait_for_state(&fixture.service, &job.job_id, JobState::Interrupted).await;
    *lock(&fixture.conversation.observation) = MeetingTurnObservation::Completed;

    fixture
        .supervisor
        .continue_job("account-1", &fixture.meeting_id, &job.job_id)
        .await
        .unwrap();
    wait_for_terminal(&fixture.service, &job.job_id).await;

    let turns = lock(&fixture.conversation.turns);
    assert_eq!(turns.len(), 3);
    assert!(
        turns[1]
            .prompt
            .contains("当前 Turn 目的：transcriptReconciliation")
    );
    assert_eq!(turns[1].explicit_skills[0].id, "documents");
    assert_eq!(turns[2].explicit_skills[0].id, "meeting-minute");
}

#[tokio::test]
async fn ai_edit_continue_uses_a_scoped_prompt_in_the_same_job() {
    let fixture = generation_fixture(true);
    let initial = fixture
        .supervisor
        .start_initial(
            "account-1",
            StartInitialMeetingJob {
                meeting_id: fixture.meeting_id.clone(),
                outputs: vec![MinuteKind::Detailed],
                prompt: String::new(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "high".to_owned(),
            },
        )
        .await
        .unwrap();
    wait_for_terminal(&fixture.service, &initial.job_id).await;
    let source = fixture
        .service
        .lock()
        .await
        .detail("account-1", &fixture.meeting_id)
        .unwrap()
        .minute_versions[0]
        .version_id
        .clone();
    *lock(&fixture.conversation.observation) = MeetingTurnObservation::Interrupted;
    let edit = fixture
        .supervisor
        .start_ai_edit(
            "account-1",
            StartAiEditMeetingJob {
                meeting_id: fixture.meeting_id.clone(),
                source_version_id: source,
                prompt: "把行动项提前".to_owned(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "high".to_owned(),
            },
        )
        .await
        .unwrap();
    wait_for_state(&fixture.service, &edit.job_id, JobState::Interrupted).await;
    *lock(&fixture.conversation.observation) = MeetingTurnObservation::Completed;

    fixture
        .supervisor
        .continue_job("account-1", &fixture.meeting_id, &edit.job_id)
        .await
        .unwrap();
    wait_for_terminal(&fixture.service, &edit.job_id).await;

    let turns = lock(&fixture.conversation.turns);
    let continued = turns.last().unwrap();
    assert!(continued.prompt.contains("当前 Turn 目的：aiEdit"));
    assert_eq!(continued.explicit_skills.len(), 1);
    assert_eq!(continued.explicit_skills[0].id, "documents");
}

#[tokio::test]
async fn permanent_delete_removes_the_exact_thread_formal_record_and_workspace() {
    let fixture = generation_fixture(true);
    let initial = fixture
        .supervisor
        .start_initial(
            "account-1",
            StartInitialMeetingJob {
                meeting_id: fixture.meeting_id.clone(),
                outputs: vec![MinuteKind::Detailed],
                prompt: String::new(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "high".to_owned(),
            },
        )
        .await
        .unwrap();
    wait_for_terminal(&fixture.service, &initial.job_id).await;
    let (workspace, record) = {
        let mut service = fixture.service.lock().await;
        let detail = service.detail("account-1", &fixture.meeting_id).unwrap();
        let workspace = detail.meeting.workspace_path.unwrap();
        let record = service.record_directory(&fixture.meeting_id);
        service
            .trash("account-1", &fixture.meeting_id, 100)
            .unwrap();
        (workspace, record)
    };

    fixture
        .supervisor
        .permanently_delete("account-1", &fixture.meeting_id)
        .await
        .unwrap();

    assert!(!workspace.exists());
    assert!(!record.exists());
    assert_eq!(
        &*lock(&fixture.conversation.deleted),
        &["thread-generation".to_owned()]
    );
    assert!(
        fixture
            .service
            .lock()
            .await
            .detail("account-1", &fixture.meeting_id)
            .is_err()
    );
}

struct CompletingConversation {
    cwd: Mutex<Option<PathBuf>>,
    turns: Mutex<Vec<MeetingTurnRequest>>,
    omit_brief: Mutex<bool>,
    omit_brief_once: Mutex<bool>,
    observation: Mutex<MeetingTurnObservation>,
    deleted: Mutex<Vec<String>>,
    unavailable_skill: Mutex<Option<String>>,
}

impl MeetingConversationPort for CompletingConversation {
    fn resolve_skill(&self, skill_id: String) -> MeetingConversationFuture<SkillReferenceSnapshot> {
        if lock(&self.unavailable_skill).as_deref() == Some(skill_id.as_str()) {
            return Box::pin(async { Err(MeetingConversationError::SkillUnavailable) });
        }
        Box::pin(async move {
            Ok(SkillReferenceSnapshot {
                id: skill_id,
                version: "1.0.0".to_owned(),
            })
        })
    }

    fn start_thread(&self, request: MeetingConversationStart) -> MeetingConversationFuture<String> {
        *lock(&self.cwd) = Some(request.cwd);
        Box::pin(async { Ok("thread-generation".to_owned()) })
    }

    fn delete_thread(&self, thread_id: String) -> MeetingConversationFuture<()> {
        lock(&self.deleted).push(thread_id);
        Box::pin(async { Ok(()) })
    }

    fn start_turn(
        &self,
        _thread_id: String,
        request: MeetingTurnRequest,
    ) -> MeetingConversationFuture<String> {
        let turn_id = format!("turn-generation-{}", lock(&self.turns).len() + 1);
        let cwd = lock(&self.cwd).clone().unwrap();
        let context_prompt = turn_context_prompt(&request, &lock(&self.turns));
        if context_prompt
            .lines()
            .any(|line| line.starts_with("待修改副本："))
        {
            let base = cwd.join(prompt_path(&context_prompt, "只读原稿："));
            let result = cwd.join(prompt_path(&context_prompt, "待修改副本："));
            assert!(base.is_file());
            assert!(result.is_file());
            lock(&self.turns).push(request);
            return Box::pin(async move { Ok(turn_id) });
        }
        if context_prompt
            .lines()
            .any(|line| line.starts_with("资料清单："))
        {
            let manifest = cwd.join(prompt_path(&context_prompt, "资料清单："));
            let output = cwd.join(prompt_path(&context_prompt, "唯一结果："));
            assert!(manifest.is_file());
            fs::write(output, "# 高质量逐字稿\n\n内容").unwrap();
            lock(&self.turns).push(request);
            return Box::pin(async move { Ok(turn_id) });
        }
        let transcript = cwd.join(prompt_path(&context_prompt, "主要输入："));
        let input = cwd.join(prompt_path(&context_prompt, "交付目录："));
        assert!(transcript.is_file());
        assert!(input.join("references").is_dir());
        let outputs = request
            .prompt
            .split_once("--outputs ")
            .or_else(|| context_prompt.split_once("--outputs "))
            .and_then(|(_, value)| value.split_whitespace().next())
            .unwrap_or_default();
        if outputs.split(',').any(|kind| kind == "detailed") {
            write_docx(
                &input.join("【会议纪要·详细版】meeting-transcript.docx"),
                "detailed",
            );
        }
        let omit_brief_once = {
            let mut omit = lock(&self.omit_brief_once);
            let current = *omit;
            *omit = false;
            current
        };
        if outputs.split(',').any(|kind| kind == "brief")
            && !*lock(&self.omit_brief)
            && !omit_brief_once
        {
            write_docx(
                &input.join("【会议纪要·精简版】meeting-transcript.docx"),
                "brief",
            );
        }
        if outputs.split(',').any(|kind| kind == "redacted") {
            write_docx(
                &input.join("【会议纪要·脱敏版】meeting-transcript.docx"),
                "redacted",
            );
        }
        lock(&self.turns).push(request);
        Box::pin(async move { Ok(turn_id) })
    }

    fn observe_turn(
        &self,
        _thread_id: String,
        _turn_id: String,
    ) -> MeetingConversationFuture<MeetingTurnObservation> {
        let observation = *lock(&self.observation);
        Box::pin(async move { Ok(observation) })
    }

    fn inspect_turn(
        &self,
        _thread_id: String,
        _turn_id: String,
    ) -> MeetingConversationFuture<MeetingTurnState> {
        let state = match *lock(&self.observation) {
            MeetingTurnObservation::Completed => MeetingTurnState::Completed,
            MeetingTurnObservation::WaitingForUser => MeetingTurnState::WaitingForUser,
            MeetingTurnObservation::Interrupted => MeetingTurnState::Interrupted,
            MeetingTurnObservation::Failed => MeetingTurnState::Failed,
        };
        Box::pin(async move { Ok(state) })
    }
}

fn turn_context_prompt(request: &MeetingTurnRequest, turns: &[MeetingTurnRequest]) -> String {
    if request.prompt.lines().any(|line| {
        ["主要输入：", "资料清单：", "待修改副本："]
            .iter()
            .any(|label| line.starts_with(label))
    }) {
        return request.prompt.clone();
    }
    let request_prefix = request
        .client_request_id
        .rsplit_once('-')
        .map(|(prefix, _)| prefix);
    turns
        .iter()
        .rev()
        .find(|turn| {
            turn.client_request_id
                .rsplit_once('-')
                .map(|(prefix, _)| prefix)
                == request_prefix
        })
        .map_or_else(|| request.prompt.clone(), |turn| turn.prompt.clone())
}

fn prompt_path(prompt: &str, label: &str) -> PathBuf {
    PathBuf::from(
        prompt
            .lines()
            .find_map(|line| line.strip_prefix(label))
            .unwrap(),
    )
}

struct GenerationFixture {
    _temp: TempDir,
    meeting_id: MeetingId,
    service: Arc<AsyncMutex<MeetingService>>,
    conversation: Arc<CompletingConversation>,
    supervisor: MeetingJobSupervisor,
}

fn generation_fixture(omit_brief: bool) -> GenerationFixture {
    generation_fixture_with_source(omit_brief, false)
}

fn generation_fixture_with_source(omit_brief: bool, word_source: bool) -> GenerationFixture {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let source = if word_source {
        let source = temp.path().join("source.docx");
        write_docx(&source, "会议逐字稿");
        source
    } else {
        let source = temp.path().join("source.txt");
        fs::write(&source, "会议逐字稿").unwrap();
        source
    };
    let mut service = MeetingService::open(&root).unwrap();
    let detail = service
        .import_sources(
            "account-1",
            MeetingTitle::new("季度复盘").unwrap(),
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
    let service = Arc::new(AsyncMutex::new(service));
    let conversation = Arc::new(CompletingConversation {
        cwd: Mutex::new(None),
        turns: Mutex::new(Vec::new()),
        omit_brief: Mutex::new(omit_brief),
        omit_brief_once: Mutex::new(false),
        observation: Mutex::new(MeetingTurnObservation::Completed),
        deleted: Mutex::new(Vec::new()),
        unavailable_skill: Mutex::new(None),
    });
    let supervisor = MeetingJobSupervisor::new(
        service.clone(),
        ConversationWorkspaceStore::new(temp.path().join("workspaces")),
        conversation.clone(),
        None,
    );
    GenerationFixture {
        _temp: temp,
        meeting_id: detail.meeting.meeting_id,
        service,
        conversation,
        supervisor,
    }
}

async fn wait_for_terminal(service: &AsyncMutex<MeetingService>, job_id: &catalyst_meeting::JobId) {
    let result = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let state = service.lock().await.job(job_id).unwrap().state;
            if matches!(state, JobState::Completed | JobState::Failed) {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await;
    if result.is_err() {
        let job = service.lock().await.job(job_id).unwrap();
        panic!(
            "meeting job did not finish: state={:?} error={:?}",
            job.state, job.error_code
        );
    }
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

fn write_docx(path: &std::path::Path, text: &str) {
    let file = File::create(path).unwrap();
    let mut archive = zip::ZipWriter::new(file);
    let options = SimpleFileOptions::default();
    archive.start_file("[Content_Types].xml", options).unwrap();
    archive.write_all(b"<Types/>").unwrap();
    archive.start_file("word/document.xml", options).unwrap();
    archive.write_all(text.as_bytes()).unwrap();
    archive.finish().unwrap();
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

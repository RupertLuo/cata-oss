// Responsibility: core Meeting action precedence and agreement between projected actions and
// Backend acceptance; the two command-gate cases prove same-meeting exclusion and independent
// meetings making progress. A Pending/Ready poll proves admission without elapsed-time guesses.
// Fixture owner: this file; policy values and gates are case-local, service checks own TempDir.
// Trigger: Meeting policy/action projection or command gate changes; choose the affected case.
// Minimum: cargo test --locked -p catalyst-core-service --test meeting_command_policy <case> -- --exact
// <case> is the full function name; command/collection rules are in docs/300-operations/320-test-commands.md.
// Does not prove job completion, Runtime execution or UI rendering; meeting_jobs owns job flow.

use catalyst_core_service::{
    MeetingCommandGate, MeetingPolicyAction, PolicyFacts, evaluate_policy,
};
use catalyst_local_api::{
    MeetingAllowedActionResource, MeetingCommand, MeetingEditRequest, MeetingImportRequest,
    MeetingImportSourceRequest, MeetingLifecycleAction, MeetingPort, MeetingPrimaryStatusResource,
    MeetingRenameRequest, ReasoningEffortResource,
};
use catalyst_meeting::{
    DraftTranscriptState, JobKind, JobStage, JobState, LiveState, MeetingLifecycle,
};
use tempfile::TempDir;

#[test]
fn trashed_has_priority_over_stale_live_and_job_facts() {
    let facts = PolicyFacts::default()
        .lifecycle(MeetingLifecycle::Trashed)
        .live(LiveState::Interrupted)
        .job(JobState::Interrupted, JobStage::Minutes);

    let policy = evaluate_policy(&facts);

    assert_eq!(
        policy.workflow.primary,
        MeetingPrimaryStatusResource::Trashed
    );
    assert_eq!(
        policy.workflow.allowed_actions,
        vec![
            MeetingAllowedActionResource::Restore,
            MeetingAllowedActionResource::Delete,
        ]
    );
}

#[test]
fn waiting_job_can_only_be_abandoned() {
    let facts = PolicyFacts::default().job(JobState::WaitingForUser, JobStage::Minutes);

    let policy = evaluate_policy(&facts);

    assert!(!policy.allows(MeetingPolicyAction::ReplyJob));
    assert!(policy.allows(MeetingPolicyAction::AbandonJob));
    assert!(!policy.allows(MeetingPolicyAction::StopJob));
    assert!(!policy.allows(MeetingPolicyAction::Trash));
}

#[test]
fn active_finalization_blocks_new_live_but_a_save_failure_does_not() {
    assert!(
        evaluate_policy(&PolicyFacts::default().live(LiveState::Finalizing))
            .workflow
            .blocks_new_live
    );
    assert!(
        !evaluate_policy(
            &PolicyFacts::default()
                .live(LiveState::Finalizing)
                .live_error("live_recording_land_failed"),
        )
        .workflow
        .blocks_new_live
    );
}

#[test]
fn interrupted_reply_requires_an_existing_turn() {
    let with_turn = evaluate_policy(
        &PolicyFacts::default()
            .job(JobState::Interrupted, JobStage::Minutes)
            .job_has_turns(true),
    );
    let without_turn = evaluate_policy(
        &PolicyFacts::default()
            .job(JobState::Interrupted, JobStage::HighQualityTranscript)
            .job_has_turns(false),
    );

    assert!(with_turn.allows(MeetingPolicyAction::ReplyJob));
    assert!(!without_turn.allows(MeetingPolicyAction::ReplyJob));
    assert!(without_turn.allows(MeetingPolicyAction::ContinueJob));
}

#[test]
fn live_draft_never_blocks_formal_generation() {
    let facts = PolicyFacts::default()
        .sources_confirmed(true)
        .legacy_draft(DraftTranscriptState::Running);

    assert!(evaluate_policy(&facts).allows(MeetingPolicyAction::GenerateMinutes));
}

#[test]
fn live_and_job_failures_precede_source_and_output_facts() {
    for error in [
        "live_seal_timeout",
        "live_recording_unavailable",
        "live_recording_archive_failed",
    ] {
        let policy = evaluate_policy(
            &PolicyFacts::default()
                .live(LiveState::Finalizing)
                .live_error(error),
        );
        assert_eq!(
            policy.workflow.primary,
            MeetingPrimaryStatusResource::SaveFailed
        );
        assert!(policy.allows(MeetingPolicyAction::RetryLiveSave));
    }

    let failed_job = evaluate_policy(
        &PolicyFacts::default()
            .job(JobState::Failed, JobStage::Minutes)
            .job_error("generation_failed"),
    );
    assert_eq!(
        failed_job.workflow.primary,
        MeetingPrimaryStatusResource::GenerationFailed
    );
}

#[test]
fn published_minute_actions_follow_only_missing_output_kinds() {
    let partial = evaluate_policy(
        &PolicyFacts::default()
            .sources_confirmed(true)
            .minutes(true, true),
    );
    assert!(partial.allows(MeetingPolicyAction::GenerateMinutes));
    assert!(partial.allows(MeetingPolicyAction::EditMinutes));

    let complete = evaluate_policy(
        &PolicyFacts::default()
            .sources_confirmed(true)
            .minutes(true, false),
    );
    assert!(!complete.allows(MeetingPolicyAction::GenerateMinutes));
    assert!(complete.allows(MeetingPolicyAction::EditMinutes));
}

#[test]
fn ai_edit_failure_returns_to_editing_existing_minutes() {
    let policy = evaluate_policy(
        &PolicyFacts::default()
            .sources_confirmed(true)
            .minutes(true, false)
            .job(JobState::Failed, JobStage::Minutes)
            .job_kind(JobKind::AiEdit)
            .job_error("generation_failed"),
    );

    assert!(policy.allows(MeetingPolicyAction::EditMinutes));
    assert!(!policy.allows(MeetingPolicyAction::GenerateMinutes));
}

#[tokio::test]
async fn backend_accepts_projected_actions_and_rejects_hidden_actions() {
    let temp = TempDir::new().unwrap();
    let source = temp.path().join("meeting.txt");
    std::fs::write(&source, "会议正文").unwrap();
    let port = catalyst_core_service::LocalBackendMeetingPort::open_optional(
        temp.path().join("meetings"),
        None,
    )
    .unwrap();
    let detail = port
        .import(
            "account-1".to_owned(),
            MeetingImportRequest {
                title: Some("待确认来源".to_owned()),
                sources: vec![MeetingImportSourceRequest {
                    path: source.to_string_lossy().into_owned(),
                    original_name: None,
                }],
            },
        )
        .await
        .unwrap();
    assert!(
        detail
            .workflow
            .allowed_actions
            .contains(&MeetingAllowedActionResource::Rename)
    );

    port.command(
        "account-1".to_owned(),
        MeetingCommand::Rename {
            meeting_id: detail.meeting_id.clone(),
            request: MeetingRenameRequest {
                title: "已重命名".to_owned(),
            },
        },
    )
    .await
    .unwrap();
    let hidden_action_error = port
        .command(
            "account-1".to_owned(),
            MeetingCommand::Edit {
                meeting_id: detail.meeting_id.clone(),
                version_id: catalyst_meeting::VersionId::generate()
                    .unwrap()
                    .as_str()
                    .to_owned(),
                request: MeetingEditRequest {
                    prompt: String::new(),
                    model_id: "gpt-5.4".to_owned(),
                    reasoning_effort: ReasoningEffortResource::High,
                },
            },
        )
        .await
        .unwrap_err();
    assert_eq!(hidden_action_error.status, 409);

    port.command(
        "account-1".to_owned(),
        MeetingCommand::Lifecycle {
            meeting_id: detail.meeting_id.clone(),
            action: MeetingLifecycleAction::Trash,
        },
    )
    .await
    .unwrap();
    let rename_error = port
        .command(
            "account-1".to_owned(),
            MeetingCommand::Rename {
                meeting_id: detail.meeting_id.clone(),
                request: MeetingRenameRequest {
                    title: "不应成功".to_owned(),
                },
            },
        )
        .await
        .unwrap_err();
    assert_eq!(rename_error.status, 409);

    port.command(
        "account-1".to_owned(),
        MeetingCommand::Lifecycle {
            meeting_id: detail.meeting_id,
            action: MeetingLifecycleAction::Restore,
        },
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn conflicting_commands_for_one_meeting_are_serialized() {
    let gate = MeetingCommandGate::default();
    let meeting = catalyst_meeting::MeetingId::generate().unwrap();
    let first = gate.enter(&meeting).await;
    let second = gate.enter(&meeting);
    tokio::pin!(second);
    assert!(futures_util::poll!(&mut second).is_pending());

    drop(first);
    let _second = second.await;
}

#[tokio::test]
async fn different_meetings_do_not_block_each_other() {
    let gate = MeetingCommandGate::default();
    let _first = gate
        .enter(&catalyst_meeting::MeetingId::generate().unwrap())
        .await;

    let other_meeting = catalyst_meeting::MeetingId::generate().unwrap();
    let second = gate.enter(&other_meeting);
    tokio::pin!(second);
    assert!(futures_util::poll!(&mut second).is_ready());
}

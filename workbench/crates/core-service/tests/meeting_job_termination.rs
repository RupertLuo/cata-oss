use std::time::Duration;

use catalyst_core_service::{MeetingJobError, MeetingTurnState};
use catalyst_meeting::JobState;

#[allow(dead_code)]
#[path = "support/meeting_stop.rs"]
mod meeting_stop;

use meeting_stop::{
    controlled_minutes_job, controlled_reconciliation_job_with_blocked_turn_start,
    spawn_controlled_abandon, spawn_controlled_stop, stopped_after_reconciliation_fixture,
};

#[tokio::test]
async fn stop_in_high_quality_gap_without_owner_interrupts_the_late_turn() {
    let fixture = controlled_reconciliation_job_with_blocked_turn_start().await;
    let stop = spawn_controlled_stop(&fixture);

    fixture.conversation.release_turn_start();
    fixture.conversation.wait_for_interrupt().await;
    fixture
        .conversation
        .set_state(catalyst_core_service::MeetingTurnState::Interrupted);

    let stopped = stop.await.unwrap().unwrap();
    assert_eq!(stopped.state, JobState::Interrupted);
    assert_eq!(stopped.error_code.as_deref(), Some("user_stopped"));
    assert_eq!(
        fixture.conversation.interrupted_turn_ids(),
        vec!["turn-controlled-1"]
    );
}

#[tokio::test]
async fn abandon_waits_for_the_background_turn_to_really_interrupt() {
    let fixture = controlled_minutes_job(Duration::from_secs(2)).await;
    let abandon = spawn_controlled_abandon(&fixture);

    fixture.conversation.wait_for_interrupt().await;
    assert!(!abandon.is_finished());
    assert_eq!(
        fixture
            .service
            .lock()
            .await
            .job(&fixture.job_id)
            .unwrap()
            .state,
        JobState::Running
    );

    fixture
        .conversation
        .set_state(MeetingTurnState::Interrupted);
    let abandoned = abandon.await.unwrap().unwrap();
    assert_eq!(abandoned.state, JobState::Failed);
    assert_eq!(abandoned.error_code.as_deref(), Some("user_abandoned"));
}

#[tokio::test]
async fn abandon_timeout_keeps_state_and_workspace_until_late_settlement() {
    let fixture = controlled_minutes_job(Duration::from_millis(1)).await;
    let workspace = fixture.job_workspace().await;

    let result = fixture
        .supervisor
        .abandon_job("account-1", &fixture.meeting_id, &fixture.job_id)
        .await;

    assert!(matches!(result, Err(MeetingJobError::AbandonUnconfirmed)));
    assert_eq!(
        fixture
            .service
            .lock()
            .await
            .job(&fixture.job_id)
            .unwrap()
            .state,
        JobState::Running
    );
    assert!(workspace.is_dir());

    fixture
        .conversation
        .set_state(MeetingTurnState::Interrupted);
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if fixture
                .service
                .lock()
                .await
                .job(&fixture.job_id)
                .unwrap()
                .state
                == JobState::Failed
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let abandoned = fixture.service.lock().await.job(&fixture.job_id).unwrap();
    assert_eq!(abandoned.error_code.as_deref(), Some("user_abandoned"));
    assert!(!workspace.exists());
}

#[tokio::test]
async fn abandon_before_turn_registration_interrupts_the_new_exact_turn() {
    let fixture = controlled_reconciliation_job_with_blocked_turn_start().await;
    let abandon = spawn_controlled_abandon(&fixture);

    fixture.conversation.release_turn_start();
    fixture.conversation.wait_for_interrupt().await;
    assert_eq!(
        fixture.conversation.interrupted_turn_ids(),
        vec!["turn-controlled-1"]
    );
    fixture
        .conversation
        .set_state(MeetingTurnState::Interrupted);

    let abandoned = abandon.await.unwrap().unwrap();
    assert_eq!(abandoned.state, JobState::Failed);
    assert_eq!(abandoned.error_code.as_deref(), Some("user_abandoned"));
}

#[tokio::test]
async fn interrupted_job_abandons_without_waiting_for_an_executor() {
    let fixture = stopped_after_reconciliation_fixture().await;
    let workspace = fixture.job_workspace().await;

    let abandoned = fixture
        .supervisor
        .abandon_job("account-1", &fixture.meeting_id, &fixture.job_id)
        .await
        .unwrap();

    assert_eq!(abandoned.state, JobState::Failed);
    assert_eq!(abandoned.error_code.as_deref(), Some("user_abandoned"));
    assert!(!workspace.exists());
}

#[tokio::test]
async fn waiting_for_user_abandon_is_settled_by_the_waiting_executor() {
    let fixture = controlled_minutes_job(Duration::from_secs(2)).await;
    fixture
        .conversation
        .set_state(MeetingTurnState::WaitingForUser);
    wait_for_job_state(&fixture, JobState::WaitingForUser).await;

    let abandon = spawn_controlled_abandon(&fixture);
    fixture.conversation.wait_for_interrupt().await;
    let abandoned = abandon.await.unwrap().unwrap();

    assert_eq!(abandoned.state, JobState::Failed);
    assert_eq!(abandoned.error_code.as_deref(), Some("user_abandoned"));
}

async fn wait_for_job_state(fixture: &meeting_stop::ControlledJobFixture, expected: JobState) {
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if fixture
                .service
                .lock()
                .await
                .job(&fixture.job_id)
                .unwrap()
                .state
                == expected
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

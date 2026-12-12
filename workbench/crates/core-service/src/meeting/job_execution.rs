use std::sync::Arc;

use catalyst_meeting::JobRecord;
use tokio::sync::{Mutex, MutexGuard, watch};
use tokio::time::Instant;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum JobTerminationIntent {
    Stop,
    Abandon,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum JobTerminationRequest {
    Accepted(JobTerminationIntent),
    CompletionWon,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum JobCommitKind {
    Stage,
    Final,
}

#[derive(Debug, Default)]
struct JobExecutionDecision {
    termination: Option<JobTerminationIntent>,
    final_commit_claimed: bool,
}

pub(super) struct JobExecutionControl {
    decision: Mutex<JobExecutionDecision>,
    current_turn: watch::Sender<Option<String>>,
    termination: watch::Sender<Option<JobTerminationIntent>>,
    settled: watch::Sender<Option<JobRecord>>,
}

#[derive(Debug)]
pub(super) struct JobCommitGuard<'a> {
    _decision: MutexGuard<'a, JobExecutionDecision>,
}

impl JobExecutionControl {
    pub(super) fn new() -> Arc<Self> {
        let (current_turn, _) = watch::channel(None);
        let (termination, _) = watch::channel(None);
        let (settled, _) = watch::channel(None);
        Arc::new(Self {
            decision: Mutex::new(JobExecutionDecision::default()),
            current_turn,
            termination,
            settled,
        })
    }

    pub(super) fn set_current_turn(&self, turn_id: Option<String>) {
        self.current_turn.send_replace(turn_id);
    }

    pub(super) fn current_turn(&self) -> Option<String> {
        self.current_turn.borrow().clone()
    }

    pub(super) async fn request_termination(
        &self,
        requested: JobTerminationIntent,
    ) -> JobTerminationRequest {
        let mut decision = self.decision.lock().await;
        if decision.final_commit_claimed {
            return JobTerminationRequest::CompletionWon;
        }
        let accepted = match (decision.termination, requested) {
            (Some(JobTerminationIntent::Abandon), _) | (_, JobTerminationIntent::Abandon) => {
                JobTerminationIntent::Abandon
            }
            _ => JobTerminationIntent::Stop,
        };
        decision.termination = Some(accepted);
        self.termination.send_replace(Some(accepted));
        JobTerminationRequest::Accepted(accepted)
    }

    pub(super) async fn termination(&self) -> Option<JobTerminationIntent> {
        self.decision.lock().await.termination
    }

    pub(super) fn subscribe_termination(&self) -> watch::Receiver<Option<JobTerminationIntent>> {
        self.termination.subscribe()
    }

    pub(super) fn settle(&self, job: JobRecord) {
        self.settled.send_replace(Some(job));
    }

    pub(super) fn subscribe_settlement(&self) -> watch::Receiver<Option<JobRecord>> {
        self.settled.subscribe()
    }

    pub(super) async fn begin_commit(
        &self,
        kind: JobCommitKind,
    ) -> Result<JobCommitGuard<'_>, JobTerminationIntent> {
        let mut decision = self.decision.lock().await;
        if let Some(intent) = decision.termination {
            return Err(intent);
        }
        if kind == JobCommitKind::Final {
            decision.final_commit_claimed = true;
        }
        Ok(JobCommitGuard {
            _decision: decision,
        })
    }
}

pub(super) async fn wait_for_settlement(
    mut settled: watch::Receiver<Option<JobRecord>>,
    deadline: Instant,
) -> Option<JobRecord> {
    loop {
        if let Some(job) = settled.borrow().clone() {
            return Some(job);
        }
        match tokio::time::timeout_at(deadline, settled.changed()).await {
            Ok(Ok(())) => {}
            Ok(Err(_)) | Err(_) => return None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use catalyst_meeting::{
        JobGoal, JobId, JobKind, JobRecord, JobStage, JobState, MeetingId, MinuteKind,
    };

    fn job_record(state: JobState) -> JobRecord {
        JobRecord {
            job_id: JobId::generate().unwrap(),
            meeting_id: MeetingId::generate().unwrap(),
            kind: JobKind::InitialMinutes,
            stage: JobStage::Minutes,
            state,
            goal: JobGoal::new(
                vec![MinuteKind::Detailed],
                "",
                "gpt-5.4",
                "high",
                "meeting-runs/job-execution-test",
                None,
            )
            .unwrap(),
            error_code: None,
            failure: None,
            created_at_ms: 10,
            updated_at_ms: 10,
        }
    }

    #[tokio::test]
    async fn stop_prevents_a_later_final_commit() {
        let control = JobExecutionControl::new();

        assert_eq!(
            control
                .request_termination(JobTerminationIntent::Stop)
                .await,
            JobTerminationRequest::Accepted(JobTerminationIntent::Stop)
        );
        assert_eq!(
            control
                .begin_commit(JobCommitKind::Final)
                .await
                .unwrap_err(),
            JobTerminationIntent::Stop
        );
    }

    #[tokio::test]
    async fn abandon_overrides_an_unsettled_stop() {
        let control = JobExecutionControl::new();
        control
            .request_termination(JobTerminationIntent::Stop)
            .await;

        assert_eq!(
            control
                .request_termination(JobTerminationIntent::Abandon)
                .await,
            JobTerminationRequest::Accepted(JobTerminationIntent::Abandon)
        );
        assert_eq!(
            control.termination().await,
            Some(JobTerminationIntent::Abandon)
        );
        assert_eq!(
            control
                .request_termination(JobTerminationIntent::Stop)
                .await,
            JobTerminationRequest::Accepted(JobTerminationIntent::Abandon)
        );
    }

    #[tokio::test]
    async fn a_final_commit_claim_wins_over_late_termination() {
        let control = JobExecutionControl::new();
        let final_commit = control.begin_commit(JobCommitKind::Final).await.unwrap();
        let waiting = {
            let control = Arc::clone(&control);
            tokio::spawn(async move {
                control
                    .request_termination(JobTerminationIntent::Abandon)
                    .await
            })
        };

        tokio::task::yield_now().await;
        assert!(!waiting.is_finished());
        drop(final_commit);
        assert_eq!(waiting.await.unwrap(), JobTerminationRequest::CompletionWon);
        assert_eq!(control.termination().await, None);
    }

    #[tokio::test]
    async fn termination_waits_for_an_in_progress_stage_commit() {
        let control = JobExecutionControl::new();
        let stage_commit = control.begin_commit(JobCommitKind::Stage).await.unwrap();
        let waiting = {
            let control = Arc::clone(&control);
            tokio::spawn(async move {
                control
                    .request_termination(JobTerminationIntent::Stop)
                    .await
            })
        };

        tokio::task::yield_now().await;
        assert!(!waiting.is_finished());
        drop(stage_commit);
        assert_eq!(
            waiting.await.unwrap(),
            JobTerminationRequest::Accepted(JobTerminationIntent::Stop)
        );
    }

    #[test]
    fn current_turn_is_replayable_to_late_readers() {
        let control = JobExecutionControl::new();
        assert_eq!(control.current_turn(), None);

        control.set_current_turn(Some("turn-current".to_owned()));

        assert_eq!(control.current_turn().as_deref(), Some("turn-current"));
    }

    #[tokio::test]
    async fn termination_is_notified_and_replayed() {
        let control = JobExecutionControl::new();
        let mut termination = control.subscribe_termination();

        control
            .request_termination(JobTerminationIntent::Stop)
            .await;

        termination.changed().await.unwrap();
        assert_eq!(*termination.borrow(), Some(JobTerminationIntent::Stop));
        assert_eq!(
            *control.subscribe_termination().borrow(),
            Some(JobTerminationIntent::Stop)
        );
    }

    #[tokio::test]
    async fn settlement_is_a_single_replayable_job_record() {
        let control = JobExecutionControl::new();
        let mut settled = control.subscribe_settlement();
        let interrupted = job_record(JobState::Interrupted);

        control.settle(interrupted.clone());

        settled.changed().await.unwrap();
        assert_eq!(settled.borrow().as_ref(), Some(&interrupted));
        assert_eq!(
            control.subscribe_settlement().borrow().as_ref(),
            Some(&interrupted)
        );
    }
}

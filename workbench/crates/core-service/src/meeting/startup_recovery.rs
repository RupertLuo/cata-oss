//! Owns startup recovery independently of the desktop handshake and gates meeting requests.
use std::future::Future;
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};

use catalyst_local_api::{
    MeetingAccountScope, MeetingCommand, MeetingDetailResource, MeetingImportRequest,
    MeetingListQuery, MeetingListResource, MeetingLiveTranscriptPageResource,
    MeetingLiveTranscriptQuery, MeetingPort, MeetingPortError, MeetingPortFuture,
};

pub(super) struct StartupRecovery {
    state: Arc<AtomicU8>,
    task: tokio::task::JoinHandle<()>,
}

impl StartupRecovery {
    pub(super) fn start(operation: impl Future<Output = ()> + Send + 'static) -> Self {
        let state = Arc::new(AtomicU8::new(0));
        let completion = RecoveryCompletion(state.clone());
        let task = tokio::spawn(async move {
            // If the future panics or is cancelled, leave meeting operations unavailable.
            let completion = completion;
            operation.await;
            completion.0.store(1, Ordering::Release);
        });
        Self { state, task }
    }

    pub(super) fn gate(&self, port: Arc<dyn MeetingPort>) -> Arc<dyn MeetingPort> {
        Arc::new(RecoveringMeetingPort {
            port,
            state: self.state.clone(),
        })
    }

    pub(super) async fn shutdown(self) {
        self.task.abort();
        let _ = self.task.await;
    }
}

struct RecoveringMeetingPort {
    port: Arc<dyn MeetingPort>,
    state: Arc<AtomicU8>,
}

struct RecoveryCompletion(Arc<AtomicU8>);

impl Drop for RecoveryCompletion {
    fn drop(&mut self) {
        let _ = self
            .0
            .compare_exchange(0, 2, Ordering::AcqRel, Ordering::Acquire);
    }
}

fn dispatch<T: Send + 'static>(
    state: &AtomicU8,
    operation: impl FnOnce() -> MeetingPortFuture<T>,
) -> MeetingPortFuture<T> {
    match state.load(Ordering::Acquire) {
        1 => operation(),
        state => Box::pin(async move {
            Err(MeetingPortError {
                status: 503,
                code: if state == 0 {
                    "meeting_recovering"
                } else {
                    "meeting_unavailable"
                },
                message: "Meeting recovery has not completed.",
                action: Some(
                    "Wait for recovery to finish, then refresh. Other features remain available.",
                ),
            })
        }),
    }
}

impl MeetingPort for RecoveringMeetingPort {
    fn list(
        &self,
        account_id: String,
        query: MeetingListQuery,
    ) -> MeetingPortFuture<MeetingListResource> {
        dispatch(&self.state, || self.port.list(account_id, query))
    }
    fn detail(
        &self,
        account_id: String,
        meeting_id: String,
    ) -> MeetingPortFuture<MeetingDetailResource> {
        dispatch(&self.state, || self.port.detail(account_id, meeting_id))
    }
    fn live_transcript(
        &self,
        scope: MeetingAccountScope,
        meeting_id: String,
        query: MeetingLiveTranscriptQuery,
    ) -> MeetingPortFuture<MeetingLiveTranscriptPageResource> {
        dispatch(&self.state, || {
            self.port.live_transcript(scope, meeting_id, query)
        })
    }
    fn import(
        &self,
        account_id: String,
        request: MeetingImportRequest,
    ) -> MeetingPortFuture<MeetingDetailResource> {
        dispatch(&self.state, || self.port.import(account_id, request))
    }
    fn command(
        &self,
        account_id: String,
        command: MeetingCommand,
    ) -> MeetingPortFuture<MeetingDetailResource> {
        dispatch(&self.state, || self.port.command(account_id, command))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn long_recovery_does_not_block_startup_and_readiness_follows_completion() {
        let (send, receive) = tokio::sync::oneshot::channel();
        let recovery = StartupRecovery::start(async {
            receive.await.unwrap();
        });
        assert_eq!(
            dispatch::<()>(&recovery.state, || panic!(
                "must not reach meeting state during recovery"
            ))
            .await
            .unwrap_err()
            .code,
            "meeting_recovering"
        );
        tokio::task::yield_now().await;
        assert_eq!(
            dispatch::<()>(&recovery.state, || panic!(
                "must not reach meeting state during recovery"
            ))
            .await
            .unwrap_err()
            .code,
            "meeting_recovering"
        );
        send.send(()).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            while recovery.state.load(Ordering::Acquire) == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            dispatch(&recovery.state, || Box::pin(async { Ok(42) }))
                .await
                .unwrap(),
            42
        );
        recovery.shutdown().await;
    }

    #[tokio::test]
    async fn panicked_recovery_never_opens_the_meeting_gate() {
        let recovery = StartupRecovery::start(async { panic!("injected recovery failure") });
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            while recovery.state.load(Ordering::Acquire) == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            dispatch::<()>(&recovery.state, || panic!(
                "must not dispatch after failure"
            ))
            .await
            .unwrap_err()
            .code,
            "meeting_unavailable"
        );
        recovery.shutdown().await;
    }

    #[tokio::test]
    async fn shutdown_cancels_and_joins_pending_recovery() {
        let (send, receive) = tokio::sync::oneshot::channel::<()>();
        let recovery = StartupRecovery::start(async {
            let _ = receive.await;
        });
        tokio::time::timeout(std::time::Duration::from_secs(1), recovery.shutdown())
            .await
            .unwrap();
        assert!(send.is_closed());
    }
}

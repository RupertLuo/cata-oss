use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::time::Duration;

use catalyst_codex_runtime_client::{
    CodexRuntimeSession, ServerNotification, SessionError, decode_windows_sandbox_setup_completed,
};
use catalyst_protocol::{WindowsSandboxReadiness, WindowsSandboxSetupMode};
use tokio::sync::broadcast;

#[cfg(target_os = "windows")]
const WINDOWS_SANDBOX_SETUP_TIMEOUT: Duration = Duration::from_secs(120);

pub(crate) type WindowsSandboxFuture<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, SessionError>> + Send + 'a>>;

pub(crate) trait WindowsSandboxBackend: Send + Sync {
    fn readiness(&self) -> WindowsSandboxFuture<'_, WindowsSandboxReadiness>;
    fn setup_start<'a>(
        &'a self,
        mode: WindowsSandboxSetupMode,
        cwd: Option<&'a Path>,
    ) -> WindowsSandboxFuture<'a, ()>;
}

impl WindowsSandboxBackend for CodexRuntimeSession {
    fn readiness(&self) -> WindowsSandboxFuture<'_, WindowsSandboxReadiness> {
        Box::pin(async move { self.windows_sandbox_readiness().await })
    }

    fn setup_start<'a>(
        &'a self,
        mode: WindowsSandboxSetupMode,
        cwd: Option<&'a Path>,
    ) -> WindowsSandboxFuture<'a, ()> {
        Box::pin(async move { self.windows_sandbox_setup_start(mode, cwd).await })
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum WindowsSandboxBootstrapOutcome {
    Ready,
    Prepared,
    Unavailable(WindowsSandboxUnavailableCode),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum WindowsSandboxUnavailableCode {
    ReadinessFailed,
    UpdateRequired,
    MissingCwd,
    SetupStartFailed,
    SetupTimedOut,
    NotificationsClosed,
    NotificationsLagged,
    InvalidCompletion,
    CompletionModeMismatch,
    SetupFailed,
}

impl WindowsSandboxUnavailableCode {
    #[cfg(target_os = "windows")]
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::ReadinessFailed => "windows_sandbox_readiness_failed",
            Self::UpdateRequired => "windows_sandbox_update_required",
            Self::MissingCwd => "windows_sandbox_cwd_missing",
            Self::SetupStartFailed => "windows_sandbox_setup_start_failed",
            Self::SetupTimedOut => "windows_sandbox_setup_timed_out",
            Self::NotificationsClosed => "windows_sandbox_notifications_closed",
            Self::NotificationsLagged => "windows_sandbox_notifications_lagged",
            Self::InvalidCompletion => "windows_sandbox_completion_invalid",
            Self::CompletionModeMismatch => "windows_sandbox_completion_mode_mismatch",
            Self::SetupFailed => "windows_sandbox_setup_failed",
        }
    }
}

#[cfg(target_os = "windows")]
pub(crate) async fn prepare_windows_sandbox(
    backend: &dyn WindowsSandboxBackend,
    notifications: &broadcast::Receiver<ServerNotification>,
    cwd: Option<&Path>,
) -> WindowsSandboxBootstrapOutcome {
    prepare_windows_sandbox_with_timeout(backend, notifications, cwd, WINDOWS_SANDBOX_SETUP_TIMEOUT)
        .await
}

async fn prepare_windows_sandbox_with_timeout(
    backend: &dyn WindowsSandboxBackend,
    notifications: &broadcast::Receiver<ServerNotification>,
    cwd: Option<&Path>,
    timeout: Duration,
) -> WindowsSandboxBootstrapOutcome {
    match backend.readiness().await {
        Ok(WindowsSandboxReadiness::Ready) => return WindowsSandboxBootstrapOutcome::Ready,
        Ok(WindowsSandboxReadiness::UpdateRequired) => {
            return WindowsSandboxBootstrapOutcome::Unavailable(
                WindowsSandboxUnavailableCode::UpdateRequired,
            );
        }
        Ok(WindowsSandboxReadiness::NotConfigured) => {}
        Err(_) => {
            return WindowsSandboxBootstrapOutcome::Unavailable(
                WindowsSandboxUnavailableCode::ReadinessFailed,
            );
        }
    }

    let Some(cwd) = cwd else {
        return WindowsSandboxBootstrapOutcome::Unavailable(
            WindowsSandboxUnavailableCode::MissingCwd,
        );
    };

    let mut setup_notifications = notifications.resubscribe();
    if backend
        .setup_start(WindowsSandboxSetupMode::Unelevated, Some(cwd))
        .await
        .is_err()
    {
        return WindowsSandboxBootstrapOutcome::Unavailable(
            WindowsSandboxUnavailableCode::SetupStartFailed,
        );
    }

    let completion = tokio::time::timeout(timeout, async {
        loop {
            let notification = match setup_notifications.recv().await {
                Ok(notification) => notification,
                Err(broadcast::error::RecvError::Closed) => {
                    return Err(WindowsSandboxUnavailableCode::NotificationsClosed);
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    return Err(WindowsSandboxUnavailableCode::NotificationsLagged);
                }
            };
            match decode_windows_sandbox_setup_completed(&notification) {
                Ok(Some(completion)) => return Ok(completion),
                Ok(None) => continue,
                Err(_) => return Err(WindowsSandboxUnavailableCode::InvalidCompletion),
            }
        }
    })
    .await;

    let completion = match completion {
        Err(_) => {
            return WindowsSandboxBootstrapOutcome::Unavailable(
                WindowsSandboxUnavailableCode::SetupTimedOut,
            );
        }
        Ok(Err(code)) => return WindowsSandboxBootstrapOutcome::Unavailable(code),
        Ok(Ok(completion)) => completion,
    };
    if completion.mode != WindowsSandboxSetupMode::Unelevated {
        return WindowsSandboxBootstrapOutcome::Unavailable(
            WindowsSandboxUnavailableCode::CompletionModeMismatch,
        );
    }
    if !completion.success {
        return WindowsSandboxBootstrapOutcome::Unavailable(
            WindowsSandboxUnavailableCode::SetupFailed,
        );
    }
    WindowsSandboxBootstrapOutcome::Prepared
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use catalyst_codex_runtime_client::{ServerNotification, SessionError};
    use catalyst_protocol::{WindowsSandboxReadiness, WindowsSandboxSetupMode};
    use serde_json::json;
    use tokio::sync::broadcast;

    use super::*;

    type SetupCalls = Arc<Mutex<Vec<(WindowsSandboxSetupMode, Option<PathBuf>)>>>;

    #[derive(Clone)]
    struct FakeBackend {
        readiness: Result<WindowsSandboxReadiness, SessionError>,
        setup: Result<(), SessionError>,
        setup_calls: SetupCalls,
        setup_notifications: Option<broadcast::Sender<ServerNotification>>,
    }

    impl WindowsSandboxBackend for FakeBackend {
        fn readiness(&self) -> WindowsSandboxFuture<'_, WindowsSandboxReadiness> {
            let result = self.readiness.clone();
            Box::pin(async move { result })
        }

        fn setup_start<'a>(
            &'a self,
            mode: WindowsSandboxSetupMode,
            cwd: Option<&'a Path>,
        ) -> WindowsSandboxFuture<'a, ()> {
            self.setup_calls
                .lock()
                .unwrap()
                .push((mode, cwd.map(Path::to_path_buf)));
            if let Some(sender) = &self.setup_notifications {
                for sequence in 0..3 {
                    sender
                        .send(ServerNotification {
                            method: "test/noise".to_string(),
                            params: json!({"sequence": sequence}),
                        })
                        .unwrap();
                }
            }
            let result = self.setup.clone();
            Box::pin(async move { result })
        }
    }

    fn backend(readiness: WindowsSandboxReadiness) -> FakeBackend {
        FakeBackend {
            readiness: Ok(readiness),
            setup: Ok(()),
            setup_calls: Arc::new(Mutex::new(Vec::new())),
            setup_notifications: None,
        }
    }

    fn notifications() -> (
        broadcast::Sender<ServerNotification>,
        broadcast::Receiver<ServerNotification>,
    ) {
        broadcast::channel(16)
    }

    fn sandbox_cwd() -> &'static Path {
        Path::new(r"C:\catalyst-workspaces")
    }

    #[tokio::test]
    async fn ready_does_not_start_setup() {
        let backend = backend(WindowsSandboxReadiness::Ready);
        let (_sender, receiver) = notifications();
        let outcome = prepare_windows_sandbox_with_timeout(
            &backend,
            &receiver,
            None,
            Duration::from_millis(50),
        )
        .await;
        assert_eq!(outcome, WindowsSandboxBootstrapOutcome::Ready);
        assert!(backend.setup_calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn not_configured_subscribes_then_prepares_unelevated_sandbox() {
        let backend = backend(WindowsSandboxReadiness::NotConfigured);
        let (sender, receiver) = notifications();
        let sandbox_cwd = PathBuf::from(r"C:\catalyst-workspaces");
        let task = tokio::spawn({
            let backend = backend.clone();
            let sandbox_cwd = sandbox_cwd.clone();
            async move {
                prepare_windows_sandbox_with_timeout(
                    &backend,
                    &receiver,
                    Some(sandbox_cwd.as_path()),
                    Duration::from_secs(1),
                )
                .await
            }
        });
        while backend.setup_calls.lock().unwrap().is_empty() {
            tokio::task::yield_now().await;
        }
        sender
            .send(ServerNotification {
                method: "windowsSandbox/setupCompleted".to_string(),
                params: json!({"mode":"unelevated", "success":true, "error":null}),
            })
            .unwrap();
        assert_eq!(
            task.await.unwrap(),
            WindowsSandboxBootstrapOutcome::Prepared
        );
        assert_eq!(
            backend.setup_calls.lock().unwrap().as_slice(),
            &[(WindowsSandboxSetupMode::Unelevated, Some(sandbox_cwd),)],
        );
    }

    #[tokio::test]
    async fn not_configured_without_a_conversation_workspace_fails_closed() {
        let backend = backend(WindowsSandboxReadiness::NotConfigured);
        let (_sender, receiver) = notifications();
        assert_eq!(
            prepare_windows_sandbox_with_timeout(
                &backend,
                &receiver,
                None,
                Duration::from_millis(1),
            )
            .await,
            WindowsSandboxBootstrapOutcome::Unavailable(WindowsSandboxUnavailableCode::MissingCwd,),
        );
        assert!(backend.setup_calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn unrelated_notification_remains_available_to_original_receiver() {
        let backend = backend(WindowsSandboxReadiness::NotConfigured);
        let (sender, mut receiver) = notifications();
        let task_receiver = receiver.resubscribe();
        let task = tokio::spawn({
            let backend = backend.clone();
            async move {
                prepare_windows_sandbox_with_timeout(
                    &backend,
                    &task_receiver,
                    Some(sandbox_cwd()),
                    Duration::from_secs(1),
                )
                .await
            }
        });
        while backend.setup_calls.lock().unwrap().is_empty() {
            tokio::task::yield_now().await;
        }
        sender
            .send(ServerNotification {
                method: "account/updated".to_string(),
                params: json!({"authenticated":true}),
            })
            .unwrap();
        sender
            .send(ServerNotification {
                method: "windowsSandbox/setupCompleted".to_string(),
                params: json!({"mode":"unelevated", "success":true, "error":null}),
            })
            .unwrap();
        assert_eq!(
            task.await.unwrap(),
            WindowsSandboxBootstrapOutcome::Prepared
        );
        assert_eq!(receiver.recv().await.unwrap().method, "account/updated");
    }

    #[tokio::test]
    async fn update_required_does_not_downgrade_or_start_setup() {
        let backend = backend(WindowsSandboxReadiness::UpdateRequired);
        let (_sender, receiver) = notifications();
        assert_eq!(
            prepare_windows_sandbox_with_timeout(
                &backend,
                &receiver,
                None,
                Duration::from_millis(50),
            )
            .await,
            WindowsSandboxBootstrapOutcome::Unavailable(
                WindowsSandboxUnavailableCode::UpdateRequired,
            ),
        );
        assert!(backend.setup_calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn readiness_and_setup_start_errors_fail_closed() {
        let (_sender, receiver) = notifications();
        let readiness_error = FakeBackend {
            readiness: Err(SessionError::InvalidResponse),
            setup: Ok(()),
            setup_calls: Arc::new(Mutex::new(Vec::new())),
            setup_notifications: None,
        };
        assert_eq!(
            prepare_windows_sandbox_with_timeout(
                &readiness_error,
                &receiver,
                None,
                Duration::from_millis(50),
            )
            .await,
            WindowsSandboxBootstrapOutcome::Unavailable(
                WindowsSandboxUnavailableCode::ReadinessFailed,
            ),
        );

        let (_sender, receiver) = notifications();
        let setup_error = FakeBackend {
            readiness: Ok(WindowsSandboxReadiness::NotConfigured),
            setup: Err(SessionError::InvalidResponse),
            setup_calls: Arc::new(Mutex::new(Vec::new())),
            setup_notifications: None,
        };
        assert_eq!(
            prepare_windows_sandbox_with_timeout(
                &setup_error,
                &receiver,
                Some(sandbox_cwd()),
                Duration::from_millis(50),
            )
            .await,
            WindowsSandboxBootstrapOutcome::Unavailable(
                WindowsSandboxUnavailableCode::SetupStartFailed,
            ),
        );
    }

    async fn outcome_for_completion(params: serde_json::Value) -> WindowsSandboxBootstrapOutcome {
        let backend = backend(WindowsSandboxReadiness::NotConfigured);
        let (sender, receiver) = notifications();
        let setup_calls = Arc::clone(&backend.setup_calls);
        let task = tokio::spawn(async move {
            prepare_windows_sandbox_with_timeout(
                &backend,
                &receiver,
                Some(sandbox_cwd()),
                Duration::from_secs(1),
            )
            .await
        });
        while setup_calls.lock().unwrap().is_empty() {
            tokio::task::yield_now().await;
        }
        sender
            .send(ServerNotification {
                method: "windowsSandbox/setupCompleted".to_string(),
                params,
            })
            .unwrap();
        task.await.unwrap()
    }

    #[tokio::test]
    async fn invalid_mismatched_and_failed_completions_fail_closed() {
        assert_eq!(
            outcome_for_completion(json!({
                "mode":"unelevated", "success":true, "error":null, "extra":1,
            }))
            .await,
            WindowsSandboxBootstrapOutcome::Unavailable(
                WindowsSandboxUnavailableCode::InvalidCompletion,
            ),
        );
        assert_eq!(
            outcome_for_completion(json!({
                "mode":"elevated", "success":true, "error":null,
            }))
            .await,
            WindowsSandboxBootstrapOutcome::Unavailable(
                WindowsSandboxUnavailableCode::CompletionModeMismatch,
            ),
        );
        assert_eq!(
            outcome_for_completion(json!({
                "mode":"unelevated", "success":false, "error":"setup failed",
            }))
            .await,
            WindowsSandboxBootstrapOutcome::Unavailable(WindowsSandboxUnavailableCode::SetupFailed,),
        );
    }

    #[tokio::test]
    async fn missing_completion_times_out() {
        let backend = backend(WindowsSandboxReadiness::NotConfigured);
        let (_sender, receiver) = notifications();
        assert_eq!(
            prepare_windows_sandbox_with_timeout(
                &backend,
                &receiver,
                Some(sandbox_cwd()),
                Duration::from_millis(1),
            )
            .await,
            WindowsSandboxBootstrapOutcome::Unavailable(
                WindowsSandboxUnavailableCode::SetupTimedOut,
            ),
        );
    }

    #[tokio::test]
    async fn closed_and_lagged_notification_streams_fail_closed() {
        let backend = backend(WindowsSandboxReadiness::NotConfigured);
        let (sender, receiver) = notifications();
        drop(sender);
        assert_eq!(
            prepare_windows_sandbox_with_timeout(
                &backend,
                &receiver,
                Some(sandbox_cwd()),
                Duration::from_millis(50),
            )
            .await,
            WindowsSandboxBootstrapOutcome::Unavailable(
                WindowsSandboxUnavailableCode::NotificationsClosed,
            ),
        );

        let (sender, receiver) = broadcast::channel(1);
        let lagging_backend = FakeBackend {
            readiness: Ok(WindowsSandboxReadiness::NotConfigured),
            setup: Ok(()),
            setup_calls: Arc::new(Mutex::new(Vec::new())),
            setup_notifications: Some(sender),
        };
        assert_eq!(
            prepare_windows_sandbox_with_timeout(
                &lagging_backend,
                &receiver,
                Some(sandbox_cwd()),
                Duration::from_millis(50),
            )
            .await,
            WindowsSandboxBootstrapOutcome::Unavailable(
                WindowsSandboxUnavailableCode::NotificationsLagged,
            ),
        );
    }
}

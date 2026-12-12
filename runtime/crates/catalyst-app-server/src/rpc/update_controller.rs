use std::sync::Arc;

use catalyst_app_server_protocol::*;
use catalyst_auth_protocol::DesktopRelease;
use codex_app_server_protocol::JSONRPCErrorError;

use super::router::{CatalystRpcFuture, CatalystRpcHandler};
use super::support::{ensure_no_params, parse_params, serialize};
use crate::application::updates::types::{UpdateError, UpdateLifecycle, UpdateStatus};
use crate::application::updates::update_service::UpdateService;

const METHODS: &[&str] = &[
    UPDATE_CHECK_METHOD,
    UPDATE_STATUS_METHOD,
    UPDATE_DOWNLOAD_CREDENTIAL_METHOD,
    UPDATE_DOWNLOADED_METHOD,
    UPDATE_PREPARE_INSTALL_METHOD,
];

#[derive(Debug)]
pub(crate) struct UpdateController {
    service: Arc<UpdateService>,
}

impl UpdateController {
    pub(crate) fn new(service: Arc<UpdateService>) -> Self {
        Self { service }
    }
}

impl CatalystRpcHandler for UpdateController {
    fn methods(&self) -> &'static [&'static str] {
        METHODS
    }

    fn handle<'a>(
        &'a self,
        _context: &'a codex_app_server::AppServerRpcContext,
        method: &'a str,
        params: Option<serde_json::Value>,
    ) -> CatalystRpcFuture<'a> {
        Box::pin(async move {
            match method {
                UPDATE_STATUS_METHOD => {
                    ensure_no_params(params)?;
                    serialize(status_response(
                        self.service.status().map_err(service_error)?,
                    ))
                }
                UPDATE_CHECK_METHOD => {
                    let _request: UpdateCheckParams = parse_params(params)?;
                    serialize(status_response(
                        self.service.status().map_err(service_error)?,
                    ))
                }
                UPDATE_DOWNLOAD_CREDENTIAL_METHOD
                | UPDATE_DOWNLOADED_METHOD
                | UPDATE_PREPARE_INSTALL_METHOD => {
                    Err(update_error("updates_disabled_in_oss_edition"))
                }
                _ => Err(update_error("update_method_unavailable")),
            }
        })
    }
}

fn status_response(status: UpdateStatus) -> UpdateStatusResponse {
    UpdateStatusResponse {
        current_version: status.current_version,
        state: match status.lifecycle {
            UpdateLifecycle::Idle => UpdateLifecycleStateSnapshot::Idle,
            UpdateLifecycle::Checking => UpdateLifecycleStateSnapshot::Checking,
            UpdateLifecycle::Available => UpdateLifecycleStateSnapshot::Available,
            UpdateLifecycle::Downloading => UpdateLifecycleStateSnapshot::Downloading,
            UpdateLifecycle::Downloaded => UpdateLifecycleStateSnapshot::Downloaded,
            UpdateLifecycle::WaitingForIdle => UpdateLifecycleStateSnapshot::WaitingForIdle,
            UpdateLifecycle::ReadyToInstall => UpdateLifecycleStateSnapshot::ReadyToInstall,
            UpdateLifecycle::Failed => UpdateLifecycleStateSnapshot::Failed,
        },
        release: status.release.as_ref().map(release_snapshot),
        error_code: status.error.map(|error| error_code(error).to_string()),
        recovery: status.recovery.map(|recovery| UpdateRecoverySnapshot {
            release_id: recovery.release_id,
            version: recovery.version,
            outcome: match recovery.outcome {
                crate::application::updates::types::UpdateRecoveryOutcome::Committed => {
                    UpdateRecoveryOutcome::Committed
                }
                crate::application::updates::types::UpdateRecoveryOutcome::RolledBack => {
                    UpdateRecoveryOutcome::RolledBack
                }
            },
            occurred_at: recovery.occurred_at,
        }),
    }
}

fn service_error(error: UpdateError) -> JSONRPCErrorError {
    update_error(error_code(error))
}

fn error_code(error: UpdateError) -> &'static str {
    match error {
        UpdateError::StateUnavailable => "update_state_unavailable",
        UpdateError::RecoveryUnavailable => "update_recovery_unavailable",
        UpdateError::ServiceUnavailable => "update_service_unavailable",
        UpdateError::ReleaseInvalid => "update_release_invalid",
        UpdateError::ReleaseUnavailable => "update_release_unavailable",
        UpdateError::CredentialExpired => "update_credential_expired",
        UpdateError::JournalFailed => "update_journal_failed",
        UpdateError::PrepareFailed => "update_prepare_failed",
    }
}

fn release_snapshot(release: &DesktopRelease) -> UpdateReleaseSnapshot {
    let release_status = match release.release_status {
        catalyst_auth_protocol::WindowsReleaseStatus::WindowsComplete => "windows-complete",
        catalyst_auth_protocol::WindowsReleaseStatus::CrossPlatformComplete => {
            "cross-platform-complete"
        }
    };
    let signing_policy = match &release.signing_policy {
        catalyst_auth_protocol::WindowsSigningPolicy::UnsignedInternal => "unsigned-internal",
        catalyst_auth_protocol::WindowsSigningPolicy::Authenticode { .. } => "authenticode",
    };
    UpdateReleaseSnapshot {
        release_id: release.release_id.clone(),
        version: release.version.clone(),
        mandatory: release.mandatory,
        minimum_supported_version: release.minimum_supported_version.clone(),
        release_notes: release.release_notes.clone(),
        asset_length: release.asset_length,
        asset_sha512: release.asset_sha512.clone(),
        asset_sha256: release.asset_sha256.clone(),
        signing_subject: release.signing_subject.clone(),
        release_status: release_status.to_string(),
        source_commit: release.source_commit.clone(),
        manifest_length: release.manifest_length,
        manifest_sha256: release.manifest_sha256.clone(),
        manifest_key_id: release.manifest_key_id.clone(),
        manifest_signature: release.manifest_signature.clone(),
        signing_policy: signing_policy.to_string(),
    }
}

fn update_error(code: &'static str) -> JSONRPCErrorError {
    JSONRPCErrorError {
        code: -32080,
        message: "Desktop update operation failed.".to_string(),
        data: Some(serde_json::json!({ "code": code })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application::updates::ports::{
        UpdateAccountApi, UpdateAccountError, UpdateCheckFuture, UpdateInstallApi,
        UpdateRecoveryApi, UpdateRecoveryReadError,
    };
    use crate::application::updates::types::UpdateRecovery;
    use catalyst_auth_protocol::{
        UpdateArchitecture, UpdateChannel, UpdateCheckRequest, UpdateCheckResponse, UpdatePlatform,
        WindowsReleaseStatus, WindowsSigningPolicy,
    };
    use catalyst_desktop_core::application::update_service::{
        PrepareInstallOutcome, UpdatePreparationError,
    };
    use catalyst_desktop_core::domain::updates::PendingDesktopRelease;
    use codex_app_server::{AppServerRpcContext, AppServerRpcTransportContext};

    struct FailingUpdateAccount;

    impl UpdateAccountApi for FailingUpdateAccount {
        fn check_update(&self, _request: UpdateCheckRequest) -> UpdateCheckFuture<'_> {
            Box::pin(async { Err(UpdateAccountError) })
        }
    }

    struct UnusedInstallApi;

    struct StaticUpdateAccount(UpdateCheckResponse);

    struct StaticRecovery(Option<UpdateRecovery>);

    impl UpdateRecoveryApi for StaticRecovery {
        fn latest(&self) -> Result<Option<UpdateRecovery>, UpdateRecoveryReadError> {
            Ok(self.0.clone())
        }
    }

    impl UpdateAccountApi for StaticUpdateAccount {
        fn check_update(&self, _request: UpdateCheckRequest) -> UpdateCheckFuture<'_> {
            let response = self.0.clone();
            Box::pin(async move { Ok(response) })
        }
    }

    impl UpdateInstallApi for UnusedInstallApi {
        fn downloaded(
            &self,
            _release: PendingDesktopRelease,
        ) -> Result<(), UpdatePreparationError> {
            unreachable!("download is not part of this test")
        }

        fn prepare_install(&self) -> Result<PrepareInstallOutcome, UpdatePreparationError> {
            unreachable!("prepare is not part of this test")
        }
    }

    fn controller(
        account: Arc<dyn UpdateAccountApi>,
        install: Arc<dyn UpdateInstallApi>,
        recovery: Arc<dyn UpdateRecoveryApi>,
    ) -> UpdateController {
        UpdateController::new(Arc::new(UpdateService::new(account, install, recovery)))
    }

    fn unix_time() -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64
    }

    fn context() -> AppServerRpcContext {
        AppServerRpcContext::new(AppServerRpcTransportContext::Stdio)
    }

    fn check_params() -> serde_json::Value {
        serde_json::json!({
            "currentVersion": "1.0.0",
            "platform": "win32",
            "arch": "x64",
            "appId": "com.ruipul.catalyst",
            "anonymousDeviceId": "device-bucket-1"
        })
    }

    fn release() -> DesktopRelease {
        DesktopRelease {
            release_id: "release-1".to_string(),
            version: "1.1.0".to_string(),
            channel: UpdateChannel::Internal,
            app_id: "com.ruipul.catalyst".to_string(),
            platform: UpdatePlatform::Win32,
            arch: UpdateArchitecture::X64,
            mandatory: false,
            minimum_supported_version: "1.0.0".to_string(),
            rollout_percentage: 100,
            release_notes: "Safe update".to_string(),
            feed_url: catalyst_auth_protocol::ScopedFeedUrl::new(
                "https://updates.example.test/feed?token=secret-marker",
            ),
            token_expires_at: unix_time() + 3_600,
            asset_length: 4_096,
            asset_sha512: "a".repeat(128),
            asset_sha256: "b".repeat(64),
            signing_subject: "unsigned-internal".to_string(),
            release_status: WindowsReleaseStatus::WindowsComplete,
            source_commit: "c".repeat(40),
            manifest_length: 1024,
            manifest_sha256: "d".repeat(64),
            manifest_key_id: "desktop-release-root-2026-01".to_string(),
            manifest_signature: "signed-manifest-fixture".to_string(),
            signing_policy: WindowsSigningPolicy::UnsignedInternal,
        }
    }

    fn no_recovery() -> Arc<dyn UpdateRecoveryApi> {
        Arc::new(StaticRecovery(None))
    }

    #[tokio::test]
    async fn status_projects_the_latest_automatic_recovery_without_private_journal_fields() {
        let handler = controller(
            Arc::new(StaticUpdateAccount(UpdateCheckResponse { release: None })),
            Arc::new(UnusedInstallApi),
            Arc::new(StaticRecovery(Some(UpdateRecovery {
                release_id: "release-1".to_string(),
                version: "1.2.0".to_string(),
                outcome: crate::application::updates::types::UpdateRecoveryOutcome::RolledBack,
                occurred_at: 42,
            }))),
        );

        let status = handler
            .handle(&context(), UPDATE_STATUS_METHOD, None)
            .await
            .unwrap();

        assert_eq!(status["recovery"]["outcome"], "rolledBack");
        assert_eq!(status["recovery"]["version"], "1.2.0");
        assert!(status["recovery"].get("databaseBackupPath").is_none());
        assert!(status["recovery"].get("previousInstallerSha512").is_none());
    }

    #[tokio::test]
    async fn failed_check_clears_stale_release_and_exposes_only_a_stable_error_code() {
        let handler = controller(
            Arc::new(FailingUpdateAccount),
            Arc::new(UnusedInstallApi),
            no_recovery(),
        );

        let error = handler
            .handle(&context(), UPDATE_CHECK_METHOD, Some(check_params()))
            .await
            .unwrap_err();
        assert_eq!(error.data.unwrap()["code"], "update_service_unavailable");

        let status = handler
            .handle(&context(), UPDATE_STATUS_METHOD, None)
            .await
            .unwrap();
        assert_eq!(status["state"], "failed");
        assert_eq!(status["release"], serde_json::Value::Null);
        assert_eq!(status["errorCode"], "update_service_unavailable");
        assert!(!status.to_string().contains("service unavailable"));
    }

    #[tokio::test]
    async fn issuing_a_scoped_download_credential_moves_status_without_exposing_the_feed() {
        let handler = controller(
            Arc::new(StaticUpdateAccount(UpdateCheckResponse {
                release: Some(release()),
            })),
            Arc::new(UnusedInstallApi),
            no_recovery(),
        );

        let available = handler
            .handle(&context(), UPDATE_CHECK_METHOD, Some(check_params()))
            .await
            .unwrap();
        assert_eq!(available["state"], "available");
        assert_eq!(available["release"]["assetSha256"], "b".repeat(64));
        assert_eq!(available["release"]["releaseStatus"], "windows-complete");
        assert_eq!(available["release"]["signingPolicy"], "unsigned-internal");
        assert_eq!(
            available["release"]["manifestKeyId"],
            "desktop-release-root-2026-01"
        );
        assert!(!available.to_string().contains("secret-marker"));

        let credential = handler
            .handle(
                &context(),
                UPDATE_DOWNLOAD_CREDENTIAL_METHOD,
                Some(serde_json::json!({"releaseId": "release-1"})),
            )
            .await
            .unwrap();
        assert!(
            credential["feedUrl"]
                .as_str()
                .unwrap()
                .contains("secret-marker")
        );

        let status = handler
            .handle(&context(), UPDATE_STATUS_METHOD, None)
            .await
            .unwrap();
        assert_eq!(status["state"], "downloading");
        assert!(!status.to_string().contains("secret-marker"));
    }
}

use std::sync::Weak;
use std::sync::atomic::{AtomicBool, Ordering};

use catalyst_auth_protocol::{
    UpdateArchitecture, UpdateChannel, UpdateCheckResponse, UpdatePlatform, WindowsReleaseStatus,
    WindowsSigningPolicy,
};
use catalyst_desktop_core::application::update_service::UpdatePreparationError;

use super::*;
use crate::application::updates::ports::{
    UpdateAccountError, UpdateCheckFuture, UpdateRecoveryReadError,
};
use crate::application::updates::types::UpdateRecovery;

struct ProbePorts {
    service: Mutex<Weak<UpdateService>>,
    calls: Mutex<Vec<&'static str>>,
    downloaded: Mutex<Option<PendingDesktopRelease>>,
    fail_download: AtomicBool,
    prepare: Mutex<Result<PrepareInstallOutcome, UpdatePreparationError>>,
}

impl ProbePorts {
    fn record_without_state_lock(&self, call: &'static str) {
        let service = self.service.lock().unwrap().upgrade().unwrap();
        assert!(service.state.try_lock().is_ok(), "state held during {call}");
        self.calls.lock().unwrap().push(call);
    }
}

impl UpdateAccountApi for ProbePorts {
    fn check_update(&self, _request: UpdateCheckRequest) -> UpdateCheckFuture<'_> {
        Box::pin(async move {
            self.record_without_state_lock("check");
            let service = self.service.lock().unwrap().upgrade().unwrap();
            assert_eq!(
                service.status().unwrap().lifecycle,
                UpdateLifecycle::Checking
            );
            tokio::task::yield_now().await;
            self.record_without_state_lock("check_complete");
            Ok::<_, UpdateAccountError>(UpdateCheckResponse { release: None })
        })
    }
}

impl UpdateInstallApi for ProbePorts {
    fn downloaded(&self, release: PendingDesktopRelease) -> Result<(), UpdatePreparationError> {
        self.record_without_state_lock("downloaded");
        *self.downloaded.lock().unwrap() = Some(release);
        if self.fail_download.load(Ordering::SeqCst) {
            Err(UpdatePreparationError::ConflictingRelease)
        } else {
            Ok(())
        }
    }

    fn prepare_install(&self) -> Result<PrepareInstallOutcome, UpdatePreparationError> {
        self.calls.lock().unwrap().push("prepare");
        self.prepare.lock().unwrap().clone()
    }
}

impl UpdateRecoveryApi for ProbePorts {
    fn latest(&self) -> Result<Option<UpdateRecovery>, UpdateRecoveryReadError> {
        self.record_without_state_lock("recovery");
        Ok(None)
    }
}

fn service() -> (Arc<UpdateService>, Arc<ProbePorts>) {
    let ports = Arc::new(ProbePorts {
        service: Mutex::new(Weak::new()),
        calls: Mutex::new(Vec::new()),
        downloaded: Mutex::new(None),
        fail_download: AtomicBool::new(false),
        prepare: Mutex::new(Ok(PrepareInstallOutcome::WaitingForIdle)),
    });
    let service = Arc::new(UpdateService::new(
        ports.clone(),
        ports.clone(),
        ports.clone(),
    ));
    *ports.service.lock().unwrap() = Arc::downgrade(&service);
    (service, ports)
}

#[tokio::test]
async fn check_releases_state_during_account_access_and_before_recovery() {
    let (service, ports) = service();
    let status = service
        .check(UpdateCheckRequest {
            current_version: "1.0.0".into(),
            channel: UpdateChannel::Internal,
            platform: UpdatePlatform::Win32,
            arch: UpdateArchitecture::X64,
            app_id: "com.ruipul.catalyst".into(),
            anonymous_device_id: "device-bucket-1".into(),
        })
        .await
        .unwrap();
    assert_eq!(status.current_version, "1.0.0");
    assert_eq!(status.lifecycle, UpdateLifecycle::Idle);
    assert_eq!(
        *ports.calls.lock().unwrap(),
        ["check", "recovery", "check_complete", "recovery"]
    );
}

#[test]
fn downloaded_and_prepare_preserve_install_results_and_failure_state() {
    let (service, ports) = service();
    {
        let mut state = service.state.lock().unwrap();
        state.lifecycle = UpdateLifecycle::Downloading;
        state.release = Some(release());
    }
    assert!(matches!(
        service.downloaded("other-release", "a".repeat(128)),
        Err(UpdateError::ReleaseUnavailable)
    ));
    assert!(ports.calls.lock().unwrap().is_empty());

    ports.fail_download.store(true, Ordering::SeqCst);
    assert!(matches!(
        service.downloaded("release-1", "a".repeat(128)),
        Err(UpdateError::JournalFailed)
    ));
    assert_eq!(
        service.state.lock().unwrap().lifecycle,
        UpdateLifecycle::Downloading
    );
    assert_eq!(*ports.calls.lock().unwrap(), ["downloaded"]);

    ports.fail_download.store(false, Ordering::SeqCst);
    assert_eq!(
        service
            .downloaded("release-1", "a".repeat(128))
            .unwrap()
            .lifecycle,
        UpdateLifecycle::Downloaded
    );
    assert_eq!(
        *ports.downloaded.lock().unwrap(),
        Some(PendingDesktopRelease {
            release_id: "release-1".into(),
            version: "1.1.0".into(),
            mandatory: false,
            previous_installer_sha512: "a".repeat(128),
        })
    );
    assert!(!service.prepare_install().unwrap());
    assert_eq!(
        service.state.lock().unwrap().lifecycle,
        UpdateLifecycle::WaitingForIdle
    );

    *ports.prepare.lock().unwrap() = Err(UpdatePreparationError::StepFailed("backup_database"));
    assert_eq!(service.prepare_install(), Err(UpdateError::PrepareFailed));
    assert_eq!(
        service.state.lock().unwrap().lifecycle,
        UpdateLifecycle::WaitingForIdle
    );
    *ports.prepare.lock().unwrap() = Ok(PrepareInstallOutcome::ReadyToInstall);
    assert!(service.prepare_install().unwrap());
    assert_eq!(
        service.state.lock().unwrap().lifecycle,
        UpdateLifecycle::ReadyToInstall
    );
}

#[test]
fn poisoned_state_precedes_recovery_but_install_failure_precedes_state() {
    let (service, ports) = service();
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _state = service.state.lock().unwrap();
        panic!("poison update state fixture");
    }));
    assert!(matches!(
        service.status(),
        Err(UpdateError::StateUnavailable)
    ));
    assert!(ports.calls.lock().unwrap().is_empty());
    *ports.prepare.lock().unwrap() = Err(UpdatePreparationError::NoDownloadedRelease);
    assert_eq!(service.prepare_install(), Err(UpdateError::PrepareFailed));
    assert_eq!(*ports.calls.lock().unwrap(), ["prepare"]);
    *ports.prepare.lock().unwrap() = Ok(PrepareInstallOutcome::ReadyToInstall);
    assert_eq!(
        service.prepare_install(),
        Err(UpdateError::StateUnavailable)
    );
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

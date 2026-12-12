#![allow(dead_code)]
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use catalyst_auth_protocol::{DesktopRelease, UpdateCheckRequest};
use catalyst_desktop_core::application::update_service::PrepareInstallOutcome;
use catalyst_desktop_core::domain::updates::PendingDesktopRelease;

use super::ports::{UpdateAccountApi, UpdateInstallApi, UpdateRecoveryApi};
use super::types::{UpdateDownloadCredential, UpdateError, UpdateLifecycle, UpdateStatus};

struct RuntimeUpdateState {
    current_version: String,
    lifecycle: UpdateLifecycle,
    release: Option<DesktopRelease>,
    error: Option<UpdateError>,
}

/// Coordinates the existing desktop update operations and their runtime status.
/// AtomicUpdateService remains the owner of installation preparation and its gate.
pub(crate) struct UpdateService {
    account: Arc<dyn UpdateAccountApi>,
    install: Arc<dyn UpdateInstallApi>,
    recovery: Arc<dyn UpdateRecoveryApi>,
    state: Mutex<RuntimeUpdateState>,
}

impl std::fmt::Debug for UpdateService {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("UpdateService")
            .finish_non_exhaustive()
    }
}

impl UpdateService {
    pub(crate) fn new(
        account: Arc<dyn UpdateAccountApi>,
        install: Arc<dyn UpdateInstallApi>,
        recovery: Arc<dyn UpdateRecoveryApi>,
    ) -> Self {
        Self {
            account,
            install,
            recovery,
            state: Mutex::new(RuntimeUpdateState {
                current_version: env!("CARGO_PKG_VERSION").to_string(),
                lifecycle: UpdateLifecycle::Idle,
                release: None,
                error: None,
            }),
        }
    }

    pub(crate) fn status(&self) -> Result<UpdateStatus, UpdateError> {
        let state = self
            .state
            .lock()
            .map_err(|_| UpdateError::StateUnavailable)?;
        let response = UpdateStatus {
            current_version: state.current_version.clone(),
            lifecycle: state.lifecycle,
            release: state.release.clone(),
            error: state.error,
            recovery: None,
        };
        // Recovery acquires its own storage lock after the runtime state is released.
        drop(state);
        Ok(UpdateStatus {
            recovery: self
                .recovery
                .latest()
                .map_err(|_| UpdateError::RecoveryUnavailable)?,
            ..response
        })
    }

    fn fail(&self, error: UpdateError) -> Result<(), UpdateError> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| UpdateError::StateUnavailable)?;
        state.lifecycle = UpdateLifecycle::Failed;
        state.release = None;
        state.error = Some(error);
        Ok(())
    }

    pub(crate) async fn check(
        &self,
        request: UpdateCheckRequest,
    ) -> Result<UpdateStatus, UpdateError> {
        {
            let mut state = self
                .state
                .lock()
                .map_err(|_| UpdateError::StateUnavailable)?;
            state.current_version = request.current_version.clone();
            state.lifecycle = UpdateLifecycle::Checking;
            state.release = None;
            state.error = None;
        }
        let response = match self.account.check_update(request.clone()).await {
            Ok(response) => response,
            Err(_) => {
                self.fail(UpdateError::ServiceUnavailable)?;
                return Err(UpdateError::ServiceUnavailable);
            }
        };
        let mut state = self
            .state
            .lock()
            .map_err(|_| UpdateError::StateUnavailable)?;
        if let Some(release) = response.release {
            if release.validate_for(&request, unix_time()).is_err() {
                drop(state);
                self.fail(UpdateError::ReleaseInvalid)?;
                return Err(UpdateError::ReleaseInvalid);
            }
            state.lifecycle = UpdateLifecycle::Available;
            state.release = Some(release);
        } else {
            state.lifecycle = UpdateLifecycle::Idle;
            state.release = None;
        }
        drop(state);
        self.status()
    }

    pub(crate) fn download_credential(
        &self,
        release_id: &str,
    ) -> Result<UpdateDownloadCredential, UpdateError> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| UpdateError::StateUnavailable)?;
        let credential = {
            let release = state
                .release
                .as_ref()
                .filter(|release| release.release_id == release_id)
                .ok_or(UpdateError::ReleaseUnavailable)?;
            if release.token_expires_at <= unix_time() {
                return Err(UpdateError::CredentialExpired);
            }
            UpdateDownloadCredential {
                release_id: release.release_id.clone(),
                feed_url: release.feed_url.clone(),
                token_expires_at: release.token_expires_at,
            }
        };
        state.lifecycle = UpdateLifecycle::Downloading;
        drop(state);
        Ok(credential)
    }

    pub(crate) fn downloaded(
        &self,
        release_id: &str,
        previous_installer_sha512: String,
    ) -> Result<UpdateStatus, UpdateError> {
        let release = {
            let state = self
                .state
                .lock()
                .map_err(|_| UpdateError::StateUnavailable)?;
            state
                .release
                .as_ref()
                .filter(|release| release.release_id == release_id)
                .cloned()
                .ok_or(UpdateError::ReleaseUnavailable)?
        };
        self.install
            .downloaded(PendingDesktopRelease {
                release_id: release.release_id,
                version: release.version,
                mandatory: release.mandatory,
                previous_installer_sha512,
            })
            .map_err(|_| UpdateError::JournalFailed)?;
        let mut state = self
            .state
            .lock()
            .map_err(|_| UpdateError::StateUnavailable)?;
        state.lifecycle = UpdateLifecycle::Downloaded;
        drop(state);
        self.status()
    }

    pub(crate) fn prepare_install(&self) -> Result<bool, UpdateError> {
        let outcome = self
            .install
            .prepare_install()
            .map_err(|_| UpdateError::PrepareFailed)?;
        let ready = outcome == PrepareInstallOutcome::ReadyToInstall;
        let mut state = self
            .state
            .lock()
            .map_err(|_| UpdateError::StateUnavailable)?;
        state.lifecycle = if ready {
            UpdateLifecycle::ReadyToInstall
        } else {
            UpdateLifecycle::WaitingForIdle
        };
        drop(state);
        Ok(ready)
    }
}

fn unix_time() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
#[path = "update_service_tests.rs"]
mod tests;

use std::sync::Mutex;

use catalyst_auth_client::CatalystAuthClient;
use catalyst_auth_protocol::UpdateCheckRequest;
use catalyst_desktop_core::application::update_service::{
    AtomicUpdateService, PrepareInstallOutcome, UpdatePreparationError,
};
use catalyst_desktop_core::domain::updates::PendingDesktopRelease;

use crate::application::updates::ports::{
    UpdateAccountApi, UpdateAccountError, UpdateCheckFuture, UpdateInstallApi,
};

impl UpdateAccountApi for CatalystAuthClient {
    fn check_update(&self, request: UpdateCheckRequest) -> UpdateCheckFuture<'_> {
        Box::pin(async move {
            CatalystAuthClient::check_update(self, request)
                .await
                .map_err(|_| UpdateAccountError)
        })
    }
}

impl UpdateInstallApi for Mutex<AtomicUpdateService> {
    fn downloaded(&self, release: PendingDesktopRelease) -> Result<(), UpdatePreparationError> {
        self.lock()
            .map_err(|_| UpdatePreparationError::StepFailed("update_lock"))?
            .downloaded(release)
    }

    fn prepare_install(&self) -> Result<PrepareInstallOutcome, UpdatePreparationError> {
        self.lock()
            .map_err(|_| UpdatePreparationError::StepFailed("update_lock"))?
            .prepare_install()
    }
}

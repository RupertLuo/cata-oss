#![allow(dead_code)]
use std::future::Future;
use std::pin::Pin;

use catalyst_auth_protocol::{UpdateCheckRequest, UpdateCheckResponse};
use catalyst_desktop_core::application::update_service::{
    PrepareInstallOutcome, UpdatePreparationError,
};
use catalyst_desktop_core::domain::updates::PendingDesktopRelease;

use super::types::UpdateRecovery;

#[derive(Debug)]
pub(crate) struct UpdateAccountError;

pub(crate) type UpdateCheckFuture<'a> =
    Pin<Box<dyn Future<Output = Result<UpdateCheckResponse, UpdateAccountError>> + Send + 'a>>;

pub(crate) trait UpdateAccountApi: Send + Sync {
    fn check_update(&self, request: UpdateCheckRequest) -> UpdateCheckFuture<'_>;
}

pub(crate) trait UpdateInstallApi: Send + Sync {
    fn downloaded(&self, release: PendingDesktopRelease) -> Result<(), UpdatePreparationError>;
    fn prepare_install(&self) -> Result<PrepareInstallOutcome, UpdatePreparationError>;
}

#[derive(Debug)]
pub(crate) enum UpdateRecoveryReadError {
    DatabaseUnavailable,
    RecordUnavailable,
}

pub(crate) trait UpdateRecoveryApi: Send + Sync {
    fn latest(&self) -> Result<Option<UpdateRecovery>, UpdateRecoveryReadError>;
}

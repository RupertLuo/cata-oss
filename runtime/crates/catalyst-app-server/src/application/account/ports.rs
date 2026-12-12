//! Application contracts shared by account controllers and product coordination.
#![allow(dead_code)]
use catalyst_auth_client::{ClientError, VerifiedAccountStatus, VerifiedSession};
use catalyst_auth_protocol::{AuthErrorCode, QuotaResponse};
use secrecy::SecretString;
use std::future::Future;
use std::pin::Pin;

pub(crate) type AccountFuture<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, ClientError>> + Send + 'a>>;
pub(crate) type AccountStatusFuture<'a> = AccountFuture<'a, VerifiedSession>;
pub(crate) type AccountSnapshotFuture<'a> = AccountFuture<'a, VerifiedAccountStatus>;

pub(crate) trait AccountStatusApi: Send + Sync {
    fn verify(&self) -> AccountStatusFuture<'_>;
    fn account_status(&self) -> AccountSnapshotFuture<'_> {
        Box::pin(async { self.verify().await.map(VerifiedAccountStatus::from) })
    }

    fn quota(&self) -> AccountFuture<'_, QuotaResponse> {
        Box::pin(async {
            Err(ClientError::new(
                AuthErrorCode::AuthServerUnavailable,
                "Account quota is unavailable.",
            ))
        })
    }
}

pub(crate) struct AccountRegistration {
    pub(crate) attempt_id: String,
    pub(crate) invite_code: SecretString,
    pub(crate) email: String,
    pub(crate) password: SecretString,
    pub(crate) name: String,
    pub(crate) device_label: String,
}

pub(crate) trait AccountApi: AccountStatusApi {
    fn login(
        &self,
        email: String,
        password: SecretString,
        device_label: String,
    ) -> AccountFuture<'_, VerifiedSession>;
    fn register(&self, input: AccountRegistration) -> AccountFuture<'_, VerifiedSession>;
    fn redeem(&self, invite_code: SecretString) -> AccountFuture<'_, VerifiedSession>;
    fn logout(&self) -> AccountFuture<'_, ()>;
    fn register_start(
        &self,
        name: String,
        email: String,
        password: SecretString,
    ) -> AccountFuture<'_, ()>;
    fn register_verify(&self, email: String, otp: SecretString) -> AccountFuture<'_, ()>;
    fn password_reset_start(&self, email: String) -> AccountFuture<'_, ()>;
    fn password_reset_complete(
        &self,
        email: String,
        otp: SecretString,
        password: SecretString,
    ) -> AccountFuture<'_, ()>;
    fn login_v2(&self, email: String, password: SecretString) -> AccountFuture<'_, ()>;
    /// Refills managed model credentials when the post-sign-in sync did not
    /// land; backends without managed configuration keep the no-op default.
    fn ensure_managed_credentials(&self) -> AccountFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum AccountEpochChange {
    AccountChange,
    Logout,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum AccountCleanupError {
    Unavailable,
    Failed,
}

pub(crate) trait PrivateSkillSessionOps: Send + Sync {
    fn arm_from_session(&self, capabilities: &std::collections::BTreeSet<String>);
    fn clear_epoch(
        &self,
        reason: AccountEpochChange,
    ) -> Pin<Box<dyn Future<Output = Result<(), AccountCleanupError>> + Send + '_>>;
    fn retry_latched_cleanup(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<(), AccountCleanupError>> + Send + '_>>;
}

/// Account transitions coordinate managed credentials without owning the cache or transport.
pub(crate) type ManagedCredentialFuture<'a> =
    Pin<Box<dyn Future<Output = catalyst_runtime::error::CatalystResult<()>> + Send + 'a>>;

pub(crate) trait ManagedAccountCredentials: Send + Sync {
    fn is_enabled(&self) -> bool;
    fn sync(&self) -> ManagedCredentialFuture<'_>;
    fn ensure(&self) -> ManagedCredentialFuture<'_>;
    fn clear_authoritatively(&self) -> AccountFuture<'_, ()>;
}

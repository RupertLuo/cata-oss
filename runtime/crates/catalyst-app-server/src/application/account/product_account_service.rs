//! Product account transitions: authority epochs, post-sign-in sync and cleanup precedence.
#![allow(dead_code)]
use super::ports::*;
use catalyst_auth_client::{ClientError, VerifiedSession};
use catalyst_auth_protocol::{AccessState, AuthErrorCode, QuotaResponse};
use secrecy::SecretString;
use std::sync::Arc;

pub(crate) struct ProductAccountService {
    client: Arc<dyn AccountApi>,
    credentials: Arc<dyn ManagedAccountCredentials>,
    session_ops: Arc<dyn PrivateSkillSessionOps>,
}

impl ProductAccountService {
    pub(crate) fn new(
        client: Arc<dyn AccountApi>,
        credentials: Arc<dyn ManagedAccountCredentials>,
        session_ops: Arc<dyn PrivateSkillSessionOps>,
    ) -> Self {
        Self {
            client,
            credentials,
            session_ops,
        }
    }

    fn arm_private_skills(
        &self,
        access: &AccessState,
        capabilities: &std::collections::BTreeSet<String>,
    ) {
        if *access != AccessState::Active {
            return;
        }
        self.session_ops.arm_from_session(capabilities);
    }

    async fn sync_if_active(&self, access: &AccessState) {
        if !self.credentials.is_enabled() || *access != AccessState::Active {
            return;
        }
        // Managed model credentials are what every turn runs on. A silent
        // failure here left a freshly registered account unable to send
        // anything until its next sign-in, so failures are retried with a
        // short backoff and logged instead of being discarded.
        for attempt in 1_u32..=3 {
            match self.credentials.sync().await {
                Ok(_) => return,
                Err(error) => {
                    tracing::warn!(
                        attempt,
                        error = %error.message(),
                        "managed credential sync failed after sign-in"
                    );
                    if attempt < 3 {
                        tokio::time::sleep(std::time::Duration::from_millis(
                            500 * u64::from(attempt),
                        ))
                        .await;
                    }
                }
            }
        }
    }

    async fn clear_account_epoch(&self, reason: AccountEpochChange) -> Result<(), ClientError> {
        self.session_ops
            .clear_epoch(reason)
            .await
            .map_err(skill_cleanup_to_client_error)
    }

    async fn retry_latched_cleanup(&self) -> Result<(), ClientError> {
        self.session_ops
            .retry_latched_cleanup()
            .await
            .map_err(skill_cleanup_to_client_error)
    }
}

impl AccountStatusApi for ProductAccountService {
    fn verify(&self) -> AccountStatusFuture<'_> {
        Box::pin(async move {
            self.retry_latched_cleanup().await?;
            match self.client.verify().await {
                Ok(session) => Ok(session),
                Err(error) => {
                    if invalidates_private_skill_epoch(&error) {
                        self.clear_account_epoch(AccountEpochChange::AccountChange)
                            .await?;
                    }
                    Err(error)
                }
            }
        })
    }

    fn account_status(&self) -> AccountSnapshotFuture<'_> {
        Box::pin(async move {
            self.retry_latched_cleanup().await?;
            match self.client.account_status().await {
                Ok(status) => Ok(status),
                Err(error) => {
                    if invalidates_private_skill_epoch(&error) {
                        self.clear_account_epoch(AccountEpochChange::AccountChange)
                            .await?;
                    }
                    Err(error)
                }
            }
        })
    }

    fn quota(&self) -> AccountFuture<'_, QuotaResponse> {
        self.client.quota()
    }
}

impl AccountApi for ProductAccountService {
    fn ensure_managed_credentials(&self) -> AccountFuture<'_, ()> {
        Box::pin(async move {
            if let Err(error) = self.credentials.ensure().await {
                tracing::warn!(
                    error = %error.message(),
                    "on-demand managed credential sync failed"
                );
            }
            Ok(())
        })
    }

    fn login(
        &self,
        email: String,
        password: SecretString,
        device_label: String,
    ) -> AccountFuture<'_, VerifiedSession> {
        Box::pin(async move {
            self.clear_account_epoch(AccountEpochChange::AccountChange)
                .await?;
            let session = self.client.login(email, password, device_label).await?;
            self.sync_if_active(&session.access).await;
            self.arm_private_skills(&session.access, &session.capabilities);
            Ok(session)
        })
    }

    fn register(&self, input: AccountRegistration) -> AccountFuture<'_, VerifiedSession> {
        Box::pin(async move {
            self.clear_account_epoch(AccountEpochChange::AccountChange)
                .await?;
            let session = self.client.register(input).await?;
            self.sync_if_active(&session.access).await;
            self.arm_private_skills(&session.access, &session.capabilities);
            Ok(session)
        })
    }

    fn redeem(&self, invite_code: SecretString) -> AccountFuture<'_, VerifiedSession> {
        Box::pin(async move {
            self.clear_account_epoch(AccountEpochChange::AccountChange)
                .await?;
            let session = self.client.redeem(invite_code).await?;
            self.sync_if_active(&session.access).await;
            self.arm_private_skills(&session.access, &session.capabilities);
            Ok(session)
        })
    }

    fn logout(&self) -> AccountFuture<'_, ()> {
        Box::pin(async move {
            let remote_result = self.client.logout().await;
            let managed_result = self.credentials.clear_authoritatively().await;
            let private_skill_result = self.clear_account_epoch(AccountEpochChange::Logout).await;
            managed_result?;
            private_skill_result?;
            remote_result
        })
    }

    fn register_start(
        &self,
        name: String,
        email: String,
        password: SecretString,
    ) -> AccountFuture<'_, ()> {
        self.client.register_start(name, email, password)
    }

    fn register_verify(&self, email: String, otp: SecretString) -> AccountFuture<'_, ()> {
        self.client.register_verify(email, otp)
    }

    fn password_reset_start(&self, email: String) -> AccountFuture<'_, ()> {
        self.client.password_reset_start(email)
    }

    fn password_reset_complete(
        &self,
        email: String,
        otp: SecretString,
        password: SecretString,
    ) -> AccountFuture<'_, ()> {
        self.client.password_reset_complete(email, otp, password)
    }

    fn login_v2(&self, email: String, password: SecretString) -> AccountFuture<'_, ()> {
        Box::pin(async move {
            self.clear_account_epoch(AccountEpochChange::AccountChange)
                .await?;
            self.credentials.clear_authoritatively().await?;
            self.client.login_v2(email, password).await?;
            let status = self.client.account_status().await?;
            self.sync_if_active(&status.access).await;
            self.arm_private_skills(&status.access, &status.capabilities);
            Ok(())
        })
    }
}

fn invalidates_private_skill_epoch(error: &ClientError) -> bool {
    matches!(
        error.code(),
        AuthErrorCode::AuthRequired
            | AuthErrorCode::InvalidCredentials
            | AuthErrorCode::AccountRevoked
            | AuthErrorCode::DeviceRevoked
            | AuthErrorCode::DeviceNotBound
    )
}

fn skill_cleanup_to_client_error(error: AccountCleanupError) -> ClientError {
    let message = match error {
        AccountCleanupError::Unavailable => "Private Skill session cleanup is unavailable.",
        AccountCleanupError::Failed => "Private Skill plaintext cleanup failed.",
    };
    ClientError::new(AuthErrorCode::AuthServerUnavailable, message)
}

#[cfg(test)]
#[path = "product_account_service_tests.rs"]
mod tests;

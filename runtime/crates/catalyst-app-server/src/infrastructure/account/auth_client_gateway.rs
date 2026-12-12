//! HTTP/account client adapter. Product transition policy lives in ProductAccountService.
use crate::application::account::ports::*;
use catalyst_auth_client::{CatalystAuthClient, VerifiedSession};
use catalyst_auth_protocol::QuotaResponse;
use secrecy::SecretString;

impl AccountStatusApi for CatalystAuthClient {
    fn verify(&self) -> AccountStatusFuture<'_> {
        Box::pin(CatalystAuthClient::verify(self))
    }

    fn account_status(&self) -> AccountSnapshotFuture<'_> {
        Box::pin(CatalystAuthClient::account_status(self))
    }

    fn quota(&self) -> AccountFuture<'_, QuotaResponse> {
        Box::pin(CatalystAuthClient::quota(self))
    }
}

impl AccountApi for CatalystAuthClient {
    fn login(
        &self,
        email: String,
        password: SecretString,
        device_label: String,
    ) -> AccountFuture<'_, VerifiedSession> {
        Box::pin(
            async move { CatalystAuthClient::login(self, &email, password, &device_label).await },
        )
    }

    fn register(&self, input: AccountRegistration) -> AccountFuture<'_, VerifiedSession> {
        Box::pin(async move {
            CatalystAuthClient::register(
                self,
                &input.attempt_id,
                input.invite_code,
                &input.email,
                input.password,
                &input.name,
                &input.device_label,
            )
            .await
        })
    }

    fn redeem(&self, invite_code: SecretString) -> AccountFuture<'_, VerifiedSession> {
        Box::pin(async move {
            CatalystAuthClient::redeem(self, invite_code).await?;
            CatalystAuthClient::verify(self).await
        })
    }

    fn logout(&self) -> AccountFuture<'_, ()> {
        Box::pin(CatalystAuthClient::logout(self))
    }

    fn register_start(
        &self,
        name: String,
        email: String,
        password: SecretString,
    ) -> AccountFuture<'_, ()> {
        Box::pin(async move {
            CatalystAuthClient::registration_start(self, &name, &email, password).await
        })
    }

    fn register_verify(&self, email: String, otp: SecretString) -> AccountFuture<'_, ()> {
        Box::pin(async move { CatalystAuthClient::registration_verify(self, &email, otp).await })
    }

    fn password_reset_start(&self, email: String) -> AccountFuture<'_, ()> {
        Box::pin(async move { CatalystAuthClient::password_reset_start(self, &email).await })
    }

    fn password_reset_complete(
        &self,
        email: String,
        otp: SecretString,
        password: SecretString,
    ) -> AccountFuture<'_, ()> {
        Box::pin(async move {
            CatalystAuthClient::password_reset_complete(self, &email, otp, password).await
        })
    }

    fn login_v2(&self, email: String, password: SecretString) -> AccountFuture<'_, ()> {
        Box::pin(async move {
            CatalystAuthClient::login_v2(self, &email, password)
                .await
                .map(|_| ())
        })
    }
}

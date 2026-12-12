use crate::application::account::ports::{
    AccountFuture, ManagedAccountCredentials, ManagedCredentialFuture,
};
use catalyst_auth_client::ClientError;
use catalyst_auth_protocol::AuthErrorCode;
use catalyst_runtime::credential_coordination::ManagedCredentialCoordinator;

pub(crate) struct ManagedAccountCredentialGateway {
    coordinator: ManagedCredentialCoordinator,
}
impl ManagedAccountCredentialGateway {
    pub(crate) fn new(coordinator: ManagedCredentialCoordinator) -> Self {
        Self { coordinator }
    }
}
impl ManagedAccountCredentials for ManagedAccountCredentialGateway {
    fn is_enabled(&self) -> bool {
        self.coordinator.is_enabled()
    }
    fn sync(&self) -> ManagedCredentialFuture<'_> {
        Box::pin(async { self.coordinator.sync().await.map(|_| ()) })
    }
    fn ensure(&self) -> ManagedCredentialFuture<'_> {
        Box::pin(self.coordinator.ensure())
    }
    fn clear_authoritatively(&self) -> AccountFuture<'_, ()> {
        Box::pin(async {
            self.coordinator
                .cache()
                .clear_authoritatively()
                .await
                .map_err(|_| {
                    ClientError::new(
                        AuthErrorCode::AuthServerUnavailable,
                        "Managed credential state is unavailable.",
                    )
                })
        })
    }
}

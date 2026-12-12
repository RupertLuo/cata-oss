use super::ports::*;
use catalyst_auth_client::{ClientError, VerifiedSession};
use catalyst_auth_protocol::AuthErrorCode;
use secrecy::SecretString;
use std::sync::Arc;

pub(crate) struct StatusOnlyAccountApi {
    inner: Arc<dyn AccountStatusApi>,
}

impl StatusOnlyAccountApi {
    pub(crate) fn new(inner: Arc<dyn AccountStatusApi>) -> Self {
        Self { inner }
    }
}

impl AccountStatusApi for StatusOnlyAccountApi {
    fn verify(&self) -> AccountStatusFuture<'_> {
        self.inner.verify()
    }

    fn account_status(&self) -> AccountSnapshotFuture<'_> {
        self.inner.account_status()
    }
}

impl AccountApi for StatusOnlyAccountApi {
    fn login(
        &self,
        _email: String,
        _password: SecretString,
        _device_label: String,
    ) -> AccountFuture<'_, VerifiedSession> {
        Box::pin(async { Err(unsupported_test_account_operation()) })
    }

    fn register(&self, _input: AccountRegistration) -> AccountFuture<'_, VerifiedSession> {
        Box::pin(async { Err(unsupported_test_account_operation()) })
    }

    fn redeem(&self, _invite_code: SecretString) -> AccountFuture<'_, VerifiedSession> {
        Box::pin(async { Err(unsupported_test_account_operation()) })
    }

    fn logout(&self) -> AccountFuture<'_, ()> {
        Box::pin(async { Err(unsupported_test_account_operation()) })
    }

    fn register_start(
        &self,
        _name: String,
        _email: String,
        _password: SecretString,
    ) -> AccountFuture<'_, ()> {
        Box::pin(async { Err(unsupported_test_account_operation()) })
    }

    fn register_verify(&self, _email: String, _otp: SecretString) -> AccountFuture<'_, ()> {
        Box::pin(async { Err(unsupported_test_account_operation()) })
    }

    fn password_reset_start(&self, _email: String) -> AccountFuture<'_, ()> {
        Box::pin(async { Err(unsupported_test_account_operation()) })
    }

    fn password_reset_complete(
        &self,
        _email: String,
        _otp: SecretString,
        _password: SecretString,
    ) -> AccountFuture<'_, ()> {
        Box::pin(async { Err(unsupported_test_account_operation()) })
    }

    fn login_v2(&self, _email: String, _password: SecretString) -> AccountFuture<'_, ()> {
        Box::pin(async { Err(unsupported_test_account_operation()) })
    }
}

fn unsupported_test_account_operation() -> ClientError {
    ClientError::new(AuthErrorCode::InvalidRequest, "test operation unavailable")
}

// Shared only by account lifecycle and RPC tests; every caller owns its state.
use super::product_account_service::ProductAccountService;
use crate::infrastructure::account::managed_credentials_gateway::ManagedAccountCredentialGateway;
use catalyst_auth_protocol::{AccessState, AccountRole, UserSummary};
use catalyst_runtime::credential_coordination::ManagedCredentialCoordinator;
use std::collections::BTreeSet;
use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;

macro_rules! unsupported_better_auth_operations {
    () => {
        fn register_start(
            &self,
            _name: String,
            _email: String,
            _password: secrecy::SecretString,
        ) -> AccountFuture<'_, ()> {
            Box::pin(async { unreachable!() })
        }

        fn register_verify(
            &self,
            _email: String,
            _otp: secrecy::SecretString,
        ) -> AccountFuture<'_, ()> {
            Box::pin(async { unreachable!() })
        }

        fn password_reset_start(&self, _email: String) -> AccountFuture<'_, ()> {
            Box::pin(async { unreachable!() })
        }

        fn password_reset_complete(
            &self,
            _email: String,
            _otp: secrecy::SecretString,
            _password: secrecy::SecretString,
        ) -> AccountFuture<'_, ()> {
            Box::pin(async { unreachable!() })
        }

        fn login_v2(
            &self,
            _email: String,
            _password: secrecy::SecretString,
        ) -> AccountFuture<'_, ()> {
            Box::pin(async { unreachable!() })
        }
    };
}

pub(crate) use unsupported_better_auth_operations;

pub(crate) fn product_service_for_test(
    client: Arc<dyn AccountApi>,
    session_ops: Arc<dyn PrivateSkillSessionOps>,
) -> ProductAccountService {
    ProductAccountService::new(
        client,
        Arc::new(ManagedAccountCredentialGateway::new(
            ManagedCredentialCoordinator::disabled(),
        )),
        session_ops,
    )
}

pub(crate) fn session(access: AccessState) -> VerifiedSession {
    VerifiedSession {
        user: UserSummary {
            id: "user-1".to_string(),
            email: "user@example.com".to_string(),
            name: "Research User".to_string(),
            role: AccountRole::User,
            status: "active".to_string(),
        },
        device_id: "device-1".to_string(),
        access,
        capabilities: BTreeSet::from(["catalyst.access".to_string()]),
    }
}

pub(crate) fn recording_product_account(
    account: Arc<dyn AccountApi>,
    events: Arc<Mutex<Vec<&'static str>>>,
) -> ProductAccountService {
    product_service_for_test(
        account,
        Arc::new(RecordingPrivateSkillCache { events }) as Arc<dyn PrivateSkillSessionOps>,
    )
}

pub(crate) struct RecordingPrivateSkillCache {
    pub(crate) events: Arc<Mutex<Vec<&'static str>>>,
}

impl PrivateSkillSessionOps for RecordingPrivateSkillCache {
    fn arm_from_session(&self, _capabilities: &std::collections::BTreeSet<String>) {}

    fn clear_epoch(
        &self,
        reason: AccountEpochChange,
    ) -> Pin<Box<dyn Future<Output = Result<(), AccountCleanupError>> + Send + '_>> {
        let event = match reason {
            AccountEpochChange::AccountChange => "clear:account_change",
            AccountEpochChange::Logout => "clear:logout",
        };
        self.events.lock().unwrap().push(event);
        Box::pin(async { Ok(()) })
    }

    fn retry_latched_cleanup(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<(), AccountCleanupError>> + Send + '_>> {
        // No-op when nothing is latched (matching real PrivateSkillSessionManager behavior)
        Box::pin(async { Ok(()) })
    }
}

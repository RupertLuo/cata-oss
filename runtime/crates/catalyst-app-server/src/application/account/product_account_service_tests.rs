//! Product account lifecycle proofs; RPC projection/locking remains with the controller.
use super::ProductAccountService;
use crate::application::account::ports::*;
use crate::application::account::test_support::{
    RecordingPrivateSkillCache, product_service_for_test, recording_product_account, session,
    unsupported_better_auth_operations,
};
use crate::infrastructure::account::managed_credentials_gateway::ManagedAccountCredentialGateway;
use catalyst_auth_client::{ClientError, VerifiedAccountStatus, VerifiedSession};
use catalyst_auth_protocol::{AccessState, AccountRole, AuthErrorCode, UserSummary};
use catalyst_runtime::credential_coordination::ManagedCredentialCoordinator;
use catalyst_runtime::error::AUTH_SERVER_UNAVAILABLE;
use catalyst_runtime::managed_credentials::ManagedCredentialCache;
use std::collections::{BTreeSet, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

struct LoginV2CleanupAccountApi {
    managed_credentials: Mutex<Option<Arc<ManagedCredentialCache>>>,
    private_epoch_cleared: Arc<AtomicBool>,
    login_calls: AtomicUsize,
}

impl AccountStatusApi for LoginV2CleanupAccountApi {
    fn verify(&self) -> AccountStatusFuture<'_> {
        Box::pin(async { unreachable!() })
    }

    fn account_status(&self) -> AccountSnapshotFuture<'_> {
        Box::pin(async {
            Ok(VerifiedAccountStatus {
                user: UserSummary {
                    id: "user-1".to_string(),
                    email: "user@example.com".to_string(),
                    name: "Research User".to_string(),
                    role: AccountRole::User,
                    status: "active".to_string(),
                },
                device_id: None,
                access: AccessState::Active,
                capabilities: BTreeSet::from(["skill.documents".to_string()]),
            })
        })
    }
}

impl AccountApi for LoginV2CleanupAccountApi {
    fn login(
        &self,
        _email: String,
        _password: secrecy::SecretString,
        _device_label: String,
    ) -> AccountFuture<'_, VerifiedSession> {
        Box::pin(async { unreachable!() })
    }

    fn register(&self, _input: AccountRegistration) -> AccountFuture<'_, VerifiedSession> {
        Box::pin(async { unreachable!() })
    }

    fn redeem(&self, _invite_code: secrecy::SecretString) -> AccountFuture<'_, VerifiedSession> {
        Box::pin(async { unreachable!() })
    }

    fn logout(&self) -> AccountFuture<'_, ()> {
        Box::pin(async { unreachable!() })
    }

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

    fn login_v2(&self, _email: String, _password: secrecy::SecretString) -> AccountFuture<'_, ()> {
        self.login_calls.fetch_add(1, Ordering::SeqCst);
        assert!(self.private_epoch_cleared.load(Ordering::SeqCst));
        assert!(
            self.managed_credentials
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .get("legacy-provider")
                .unwrap()
                .is_none()
        );
        Box::pin(async { Ok(()) })
    }
}

struct LoginV2CleanupPrivateSkills {
    private_epoch_cleared: Arc<AtomicBool>,
    arm_calls: Arc<AtomicUsize>,
}

impl PrivateSkillSessionOps for LoginV2CleanupPrivateSkills {
    fn arm_from_session(&self, _capabilities: &std::collections::BTreeSet<String>) {
        self.arm_calls.fetch_add(1, Ordering::SeqCst);
    }

    fn clear_epoch(
        &self,
        reason: AccountEpochChange,
    ) -> Pin<Box<dyn Future<Output = Result<(), AccountCleanupError>> + Send + '_>> {
        assert_eq!(reason, AccountEpochChange::AccountChange);
        self.private_epoch_cleared.store(true, Ordering::SeqCst);
        Box::pin(async { Ok(()) })
    }

    fn retry_latched_cleanup(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<(), AccountCleanupError>> + Send + '_>> {
        Box::pin(async { Ok(()) })
    }
}

struct RecordingAccountApi {
    events: Arc<Mutex<Vec<&'static str>>>,
    session: Mutex<Option<Result<VerifiedSession, ClientError>>>,
    logout: Mutex<Option<Result<(), ClientError>>>,
}

impl RecordingAccountApi {
    fn session(events: Arc<Mutex<Vec<&'static str>>>) -> Self {
        Self {
            events,
            session: Mutex::new(Some(Ok(session(AccessState::Active)))),
            logout: Mutex::new(Some(Ok(()))),
        }
    }

    fn logout(events: Arc<Mutex<Vec<&'static str>>>, result: Result<(), ClientError>) -> Self {
        Self {
            events,
            session: Mutex::new(None),
            logout: Mutex::new(Some(result)),
        }
    }

    fn take_session(&self, event: &'static str) -> AccountFuture<'_, VerifiedSession> {
        self.events.lock().unwrap().push(event);
        Box::pin(async { self.session.lock().unwrap().take().unwrap() })
    }
}

impl AccountStatusApi for RecordingAccountApi {
    fn verify(&self) -> AccountStatusFuture<'_> {
        self.take_session("remote:verify")
    }
}

impl AccountApi for RecordingAccountApi {
    fn login(
        &self,
        _email: String,
        _password: secrecy::SecretString,
        _device_label: String,
    ) -> AccountFuture<'_, VerifiedSession> {
        self.take_session("remote:login")
    }

    fn register(&self, _input: AccountRegistration) -> AccountFuture<'_, VerifiedSession> {
        self.take_session("remote:register")
    }

    fn redeem(&self, _invite_code: secrecy::SecretString) -> AccountFuture<'_, VerifiedSession> {
        self.take_session("remote:redeem")
    }

    fn logout(&self) -> AccountFuture<'_, ()> {
        self.events.lock().unwrap().push("remote:logout");
        Box::pin(async { self.logout.lock().unwrap().take().unwrap() })
    }

    unsupported_better_auth_operations!();
}

struct RuntimeProgressPrivateSkillCache;

impl PrivateSkillSessionOps for RuntimeProgressPrivateSkillCache {
    fn arm_from_session(&self, _capabilities: &std::collections::BTreeSet<String>) {}

    fn clear_epoch(
        &self,
        _reason: AccountEpochChange,
    ) -> Pin<Box<dyn Future<Output = Result<(), AccountCleanupError>> + Send + '_>> {
        Box::pin(async {
            tokio::task::yield_now().await;
            Ok(())
        })
    }

    fn retry_latched_cleanup(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<(), AccountCleanupError>> + Send + '_>> {
        Box::pin(async {
            tokio::task::yield_now().await;
            Ok(())
        })
    }
}

struct ScriptedPrivateSkillCache {
    retry_failures: Mutex<VecDeque<bool>>,
    failed: Mutex<bool>,
    calls: Mutex<Vec<AccountEpochChange>>,
    retries: Mutex<usize>,
}

impl ScriptedPrivateSkillCache {
    fn new(retry_failures: impl IntoIterator<Item = bool>) -> Self {
        Self {
            retry_failures: Mutex::new(retry_failures.into_iter().collect()),
            failed: Mutex::new(false),
            calls: Mutex::new(Vec::new()),
            retries: Mutex::new(0),
        }
    }
}

impl PrivateSkillSessionOps for ScriptedPrivateSkillCache {
    fn arm_from_session(&self, _capabilities: &std::collections::BTreeSet<String>) {}

    fn clear_epoch(
        &self,
        reason: AccountEpochChange,
    ) -> Pin<Box<dyn Future<Output = Result<(), AccountCleanupError>> + Send + '_>> {
        self.calls.lock().unwrap().push(reason);
        *self.failed.lock().unwrap() = true;
        Box::pin(async { Err(AccountCleanupError::Failed) })
    }

    fn retry_latched_cleanup(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<(), AccountCleanupError>> + Send + '_>> {
        Box::pin(async {
            if !*self.failed.lock().unwrap() {
                return Ok(());
            }
            *self.retries.lock().unwrap() += 1;
            if self
                .retry_failures
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or(false)
            {
                Err(AccountCleanupError::Failed)
            } else {
                *self.failed.lock().unwrap() = false;
                Ok(())
            }
        })
    }
}

struct FailingPrivateSkillCache;

impl PrivateSkillSessionOps for FailingPrivateSkillCache {
    fn arm_from_session(&self, _capabilities: &std::collections::BTreeSet<String>) {}

    fn clear_epoch(
        &self,
        _reason: AccountEpochChange,
    ) -> Pin<Box<dyn Future<Output = Result<(), AccountCleanupError>> + Send + '_>> {
        Box::pin(async { Err(AccountCleanupError::Failed) })
    }

    fn retry_latched_cleanup(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<(), AccountCleanupError>> + Send + '_>> {
        Box::pin(async { Err(AccountCleanupError::Failed) })
    }
}

struct RepeatingAccountApi {
    events: Arc<Mutex<Vec<&'static str>>>,
    session: VerifiedSession,
}

impl AccountStatusApi for RepeatingAccountApi {
    fn verify(&self) -> AccountStatusFuture<'_> {
        self.events.lock().unwrap().push("remote:verify");
        Box::pin(async { Ok(self.session.clone()) })
    }
}

impl AccountApi for RepeatingAccountApi {
    fn login(
        &self,
        _email: String,
        _password: secrecy::SecretString,
        _device_label: String,
    ) -> AccountFuture<'_, VerifiedSession> {
        Box::pin(async { unreachable!() })
    }

    fn register(&self, _input: AccountRegistration) -> AccountFuture<'_, VerifiedSession> {
        Box::pin(async { unreachable!() })
    }

    fn redeem(&self, _invite_code: secrecy::SecretString) -> AccountFuture<'_, VerifiedSession> {
        Box::pin(async { unreachable!() })
    }

    fn logout(&self) -> AccountFuture<'_, ()> {
        self.events.lock().unwrap().push("remote:logout");
        Box::pin(async { Ok(()) })
    }

    unsupported_better_auth_operations!();
}

struct SequentialStatusAccountApi {
    sessions: Mutex<VecDeque<VerifiedSession>>,
}

impl AccountStatusApi for SequentialStatusAccountApi {
    fn verify(&self) -> AccountStatusFuture<'_> {
        Box::pin(async { Ok(self.sessions.lock().unwrap().pop_front().unwrap()) })
    }
}

impl AccountApi for SequentialStatusAccountApi {
    fn login(
        &self,
        _email: String,
        _password: secrecy::SecretString,
        _device_label: String,
    ) -> AccountFuture<'_, VerifiedSession> {
        Box::pin(async { unreachable!() })
    }

    fn register(&self, _input: AccountRegistration) -> AccountFuture<'_, VerifiedSession> {
        Box::pin(async { unreachable!() })
    }

    fn redeem(&self, _invite_code: secrecy::SecretString) -> AccountFuture<'_, VerifiedSession> {
        Box::pin(async { unreachable!() })
    }

    fn logout(&self) -> AccountFuture<'_, ()> {
        Box::pin(async { unreachable!() })
    }

    unsupported_better_auth_operations!();
}

struct FailingManagedAccountCredentials {
    events: Arc<Mutex<Vec<&'static str>>>,
}

impl ManagedAccountCredentials for FailingManagedAccountCredentials {
    fn is_enabled(&self) -> bool {
        false
    }

    fn sync(&self) -> ManagedCredentialFuture<'_> {
        Box::pin(async { unreachable!("disabled credentials never synchronize after login") })
    }

    fn ensure(&self) -> ManagedCredentialFuture<'_> {
        Box::pin(async {
            self.events.lock().unwrap().push("managed:ensure");
            Err(catalyst_runtime::error::CatalystError::new(
                AUTH_SERVER_UNAVAILABLE,
                "Managed credentials are unavailable.",
                None,
            ))
        })
    }

    fn clear_authoritatively(&self) -> AccountFuture<'_, ()> {
        Box::pin(async {
            self.events.lock().unwrap().push("managed:clear");
            Err(ClientError::new(
                AuthErrorCode::AuthServerUnavailable,
                "Managed credential state is unavailable.",
            ))
        })
    }
}

#[test]
fn account_clear_uses_blocking_pool_on_a_one_worker_runtime() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let events = Arc::new(Mutex::new(Vec::new()));
        let service = product_service_for_test(
            Arc::new(RecordingAccountApi::session(events)),
            Arc::new(RuntimeProgressPrivateSkillCache) as Arc<dyn PrivateSkillSessionOps>,
        );
        service
            .login("user@example.com".into(), "secret".into(), "test".into())
            .await
            .unwrap();
    });
}

#[tokio::test]
async fn account_operations_fail_when_private_plaintext_cleanup_fails() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let service = product_service_for_test(
        Arc::new(RecordingAccountApi::session(Arc::clone(&events))),
        Arc::new(FailingPrivateSkillCache) as Arc<dyn PrivateSkillSessionOps>,
    );

    let error = service
        .login("user@example.com".into(), "secret".into(), "test".into())
        .await
        .unwrap_err();

    assert_eq!(error.code(), AuthErrorCode::AuthServerUnavailable);
    assert!(events.lock().unwrap().is_empty());

    let events = Arc::new(Mutex::new(Vec::new()));
    let service = product_service_for_test(
        Arc::new(RecordingAccountApi::logout(Arc::clone(&events), Ok(()))),
        Arc::new(FailingPrivateSkillCache) as Arc<dyn PrivateSkillSessionOps>,
    );
    let error = service.logout().await.unwrap_err();
    assert_eq!(error.code(), AuthErrorCode::AuthServerUnavailable);
    assert_eq!(*events.lock().unwrap(), ["remote:logout"]);
}

#[tokio::test]
async fn login_v2_rearms_private_skills_from_better_auth_capabilities() {
    let private_epoch_cleared = Arc::new(AtomicBool::new(false));
    let arm_calls = Arc::new(AtomicUsize::new(0));
    let account = Arc::new(LoginV2CleanupAccountApi {
        managed_credentials: Mutex::new(None),
        private_epoch_cleared: private_epoch_cleared.clone(),
        login_calls: AtomicUsize::new(0),
    });
    let coordinator = ManagedCredentialCoordinator::disabled();
    let managed_credentials = Arc::clone(coordinator.cache());
    let service = ProductAccountService::new(
        account.clone(),
        Arc::new(ManagedAccountCredentialGateway::new(coordinator)),
        Arc::new(LoginV2CleanupPrivateSkills {
            private_epoch_cleared,
            arm_calls: arm_calls.clone(),
        }),
    );
    managed_credentials
        .replace_authoritatively(std::collections::BTreeMap::from([(
            "legacy-provider".to_string(),
            secrecy::SecretString::from("legacy-credential-marker"),
        )]))
        .await
        .unwrap();
    account
        .managed_credentials
        .lock()
        .unwrap()
        .replace(managed_credentials);

    service
        .login_v2("user@example.com".into(), "login-password-marker".into())
        .await
        .unwrap();

    assert_eq!(account.login_calls.load(Ordering::SeqCst), 1);
    assert_eq!(arm_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn login_v2_does_not_reach_better_auth_when_private_cleanup_fails() {
    let account = Arc::new(LoginV2CleanupAccountApi {
        managed_credentials: Mutex::new(None),
        private_epoch_cleared: Arc::new(AtomicBool::new(false)),
        login_calls: AtomicUsize::new(0),
    });
    let service = product_service_for_test(
        account.clone(),
        Arc::new(FailingPrivateSkillCache) as Arc<dyn PrivateSkillSessionOps>,
    );

    let error = service
        .login_v2("user@example.com".into(), "login-password-marker".into())
        .await
        .unwrap_err();

    assert_eq!(error.code(), AuthErrorCode::AuthServerUnavailable);
    assert_eq!(account.login_calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn account_status_never_refreshes_or_clears_private_skill_authority() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let first = session(AccessState::Active);
    let mut second = first.clone();
    second.user.id = "user-2".to_string();
    second.capabilities = BTreeSet::from(["skill.new".to_string()]);
    let service = recording_product_account(
        Arc::new(SequentialStatusAccountApi {
            sessions: Mutex::new(VecDeque::from([first, second])),
        }),
        Arc::clone(&events),
    );

    service.verify().await.unwrap();
    service.verify().await.unwrap();

    assert!(events.lock().unwrap().is_empty());
}

#[tokio::test]
async fn failed_logout_latches_until_verify_retries_cleanup_successfully() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let cleanup = Arc::new(ScriptedPrivateSkillCache::new([true, false]));
    let account = Arc::new(RepeatingAccountApi {
        events: Arc::clone(&events),
        session: session(AccessState::Active),
    });
    let service =
        product_service_for_test(account, cleanup.clone() as Arc<dyn PrivateSkillSessionOps>);
    assert!(service.logout().await.is_err());
    assert!(service.verify().await.is_err());
    service.verify().await.unwrap();
    service.verify().await.unwrap();

    assert_eq!(*cleanup.calls.lock().unwrap(), [AccountEpochChange::Logout]);
    assert_eq!(*cleanup.retries.lock().unwrap(), 2);
    assert_eq!(
        *events.lock().unwrap(),
        ["remote:logout", "remote:verify", "remote:verify",]
    );
}

#[tokio::test]
async fn verified_account_operations_control_the_private_skill_cache_epoch() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let service = recording_product_account(
        Arc::new(RecordingAccountApi::session(events.clone())),
        events.clone(),
    );
    service.verify().await.unwrap();
    assert_eq!(*events.lock().unwrap(), ["remote:verify"]);

    for (operation, expected) in [
        ("login", "remote:login"),
        ("register", "remote:register"),
        ("redeem", "remote:redeem"),
    ] {
        let events = Arc::new(Mutex::new(Vec::new()));
        let service = recording_product_account(
            Arc::new(RecordingAccountApi::session(events.clone())),
            events.clone(),
        );
        match operation {
            "login" => {
                service
                    .login("user@example.com".into(), "secret".into(), "test".into())
                    .await
                    .unwrap();
            }
            "register" => {
                service
                    .register(AccountRegistration {
                        attempt_id: "attempt".into(),
                        invite_code: "invite".into(),
                        email: "user@example.com".into(),
                        password: "secret".into(),
                        name: "User".into(),
                        device_label: "test".into(),
                    })
                    .await
                    .unwrap();
            }
            "redeem" => {
                service.redeem("invite".into()).await.unwrap();
            }
            _ => unreachable!(),
        }
        assert_eq!(*events.lock().unwrap(), ["clear:account_change", expected]);
    }
}

#[tokio::test]
async fn logout_clears_private_skill_cache_after_remote_success_or_failure() {
    for remote_result in [
        Ok(()),
        Err(ClientError::new(
            AuthErrorCode::AuthServerUnavailable,
            "offline",
        )),
    ] {
        let events = Arc::new(Mutex::new(Vec::new()));
        let service = recording_product_account(
            Arc::new(RecordingAccountApi::logout(events.clone(), remote_result)),
            events.clone(),
        );

        let _ = service.logout().await;

        assert_eq!(*events.lock().unwrap(), ["remote:logout", "clear:logout"]);
    }
}

#[tokio::test]
async fn logout_attempts_skill_cleanup_after_managed_failure_and_preserves_error_precedence() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let service = ProductAccountService::new(
        Arc::new(RecordingAccountApi::logout(
            Arc::clone(&events),
            Err(ClientError::new(
                AuthErrorCode::AuthRequired,
                "Remote logout failed.",
            )),
        )),
        Arc::new(FailingManagedAccountCredentials {
            events: Arc::clone(&events),
        }),
        Arc::new(RecordingPrivateSkillCache {
            events: Arc::clone(&events),
        }),
    );
    let error = service.logout().await.unwrap_err();
    assert_eq!(error.message(), "Managed credential state is unavailable.");
    assert_eq!(
        *events.lock().unwrap(),
        ["remote:logout", "managed:clear", "clear:logout"]
    );
}

#[tokio::test]
async fn managed_refresh_failure_remains_best_effort_at_the_account_boundary() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let service = ProductAccountService::new(
        Arc::new(RecordingAccountApi::logout(Arc::clone(&events), Ok(()))),
        Arc::new(FailingManagedAccountCredentials {
            events: Arc::clone(&events),
        }),
        Arc::new(RecordingPrivateSkillCache {
            events: Arc::clone(&events),
        }),
    );
    service.ensure_managed_credentials().await.unwrap();
    assert_eq!(*events.lock().unwrap(), ["managed:ensure"]);
}

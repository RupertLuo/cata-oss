//! RPC projection and authority lock proofs; lifecycle rules live beside ProductAccountService.
use crate::application::account::test_support::{
    recording_product_account, session, unsupported_better_auth_operations,
};
use catalyst_auth_protocol::UserSummary;
use std::collections::BTreeSet;
use std::collections::VecDeque;
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;
use std::time::Duration;

use crate::application::account::ports::*;

use catalyst_app_server_protocol::ACCOUNT_LOGIN_METHOD;
use catalyst_app_server_protocol::ACCOUNT_LOGIN_V2_METHOD;
use catalyst_app_server_protocol::ACCOUNT_LOGOUT_METHOD;
use catalyst_app_server_protocol::ACCOUNT_PASSWORD_RESET_COMPLETE_METHOD;
use catalyst_app_server_protocol::ACCOUNT_PASSWORD_RESET_START_METHOD;
use catalyst_app_server_protocol::ACCOUNT_QUOTA_METHOD;
use catalyst_app_server_protocol::ACCOUNT_REDEEM_METHOD;
use catalyst_app_server_protocol::ACCOUNT_REGISTER_METHOD;
use catalyst_app_server_protocol::ACCOUNT_REGISTER_START_METHOD;
use catalyst_app_server_protocol::ACCOUNT_REGISTER_VERIFY_METHOD;
use codex_app_server::AppServerRpcContext;
use codex_app_server::AppServerRpcTransportContext;
use secrecy::ExposeSecret;
use tokio::sync::Notify;

use super::*;

struct CapturedRegistration {
    attempt_id: String,
    invite_code: String,
    email: String,
    password: String,
    name: String,
    device_label: String,
}

struct FakeAccountApi {
    quota_result: Mutex<Option<Result<catalyst_auth_protocol::QuotaResponse, ClientError>>>,
    login_result: Mutex<Option<Result<VerifiedSession, ClientError>>>,
    login_input: Mutex<Option<(String, String, String)>>,
    register_result: Mutex<Option<Result<VerifiedSession, ClientError>>>,
    register_input: Mutex<Option<CapturedRegistration>>,
    redeem_result: Mutex<Option<Result<VerifiedSession, ClientError>>>,
    redeem_input: Mutex<Option<String>>,
    logout_result: Mutex<Option<Result<(), ClientError>>>,
}

impl FakeAccountApi {
    fn with_login(result: Result<VerifiedSession, ClientError>) -> Self {
        Self {
            quota_result: Mutex::new(None),
            login_result: Mutex::new(Some(result)),
            login_input: Mutex::new(None),
            register_result: Mutex::new(None),
            register_input: Mutex::new(None),
            redeem_result: Mutex::new(None),
            redeem_input: Mutex::new(None),
            logout_result: Mutex::new(Some(Ok(()))),
        }
    }

    fn with_register(result: Result<VerifiedSession, ClientError>) -> Self {
        Self {
            quota_result: Mutex::new(None),
            login_result: Mutex::new(None),
            login_input: Mutex::new(None),
            register_result: Mutex::new(Some(result)),
            register_input: Mutex::new(None),
            redeem_result: Mutex::new(None),
            redeem_input: Mutex::new(None),
            logout_result: Mutex::new(Some(Ok(()))),
        }
    }

    fn with_redeem(result: Result<VerifiedSession, ClientError>) -> Self {
        Self {
            quota_result: Mutex::new(None),
            login_result: Mutex::new(None),
            login_input: Mutex::new(None),
            register_result: Mutex::new(None),
            register_input: Mutex::new(None),
            redeem_result: Mutex::new(Some(result)),
            redeem_input: Mutex::new(None),
            logout_result: Mutex::new(Some(Ok(()))),
        }
    }

    fn with_logout(result: Result<(), ClientError>) -> Self {
        Self {
            quota_result: Mutex::new(None),
            login_result: Mutex::new(Some(Err(ClientError::new(
                AuthErrorCode::AuthRequired,
                "not signed in",
            )))),
            login_input: Mutex::new(None),
            register_result: Mutex::new(None),
            register_input: Mutex::new(None),
            redeem_result: Mutex::new(None),
            redeem_input: Mutex::new(None),
            logout_result: Mutex::new(Some(result)),
        }
    }

    fn with_quota(result: Result<catalyst_auth_protocol::QuotaResponse, ClientError>) -> Self {
        Self {
            quota_result: Mutex::new(Some(result)),
            login_result: Mutex::new(None),
            login_input: Mutex::new(None),
            register_result: Mutex::new(None),
            register_input: Mutex::new(None),
            redeem_result: Mutex::new(None),
            redeem_input: Mutex::new(None),
            logout_result: Mutex::new(Some(Ok(()))),
        }
    }
}

impl AccountStatusApi for FakeAccountApi {
    fn verify(&self) -> AccountFuture<'_, VerifiedSession> {
        Box::pin(async {
            Err(ClientError::new(
                AuthErrorCode::AuthRequired,
                "not signed in",
            ))
        })
    }

    fn quota(&self) -> AccountFuture<'_, catalyst_auth_protocol::QuotaResponse> {
        Box::pin(async { self.quota_result.lock().unwrap().take().unwrap() })
    }
}

impl AccountApi for FakeAccountApi {
    fn login(
        &self,
        email: String,
        password: secrecy::SecretString,
        device_label: String,
    ) -> AccountFuture<'_, VerifiedSession> {
        self.login_input.lock().unwrap().replace((
            email,
            password.expose_secret().to_string(),
            device_label,
        ));
        Box::pin(async { self.login_result.lock().unwrap().take().unwrap() })
    }

    fn register(&self, input: AccountRegistration) -> AccountFuture<'_, VerifiedSession> {
        self.register_input
            .lock()
            .unwrap()
            .replace(CapturedRegistration {
                attempt_id: input.attempt_id,
                invite_code: input.invite_code.expose_secret().to_string(),
                email: input.email,
                password: input.password.expose_secret().to_string(),
                name: input.name,
                device_label: input.device_label,
            });
        Box::pin(async { self.register_result.lock().unwrap().take().unwrap() })
    }

    fn redeem(&self, invite_code: secrecy::SecretString) -> AccountFuture<'_, VerifiedSession> {
        self.redeem_input
            .lock()
            .unwrap()
            .replace(invite_code.expose_secret().to_string());
        Box::pin(async { self.redeem_result.lock().unwrap().take().unwrap() })
    }

    fn logout(&self) -> AccountFuture<'_, ()> {
        Box::pin(async { self.logout_result.lock().unwrap().take().unwrap() })
    }

    unsupported_better_auth_operations!();
}

enum CapturedBetterAuthCall {
    RegisterStart {
        name: String,
        email: String,
        password: String,
    },
    RegisterVerify {
        email: String,
        otp: String,
    },
    PasswordResetStart {
        email: String,
    },
    PasswordResetComplete {
        email: String,
        otp: String,
        password: String,
    },
    LoginV2 {
        email: String,
        password: String,
    },
}

struct FakeBetterAuthAccountApi {
    calls: Mutex<Vec<CapturedBetterAuthCall>>,
    results: Mutex<VecDeque<Result<(), ClientError>>>,
}

impl FakeBetterAuthAccountApi {
    fn succeeding() -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            results: Mutex::new((0..5).map(|_| Ok(())).collect()),
        }
    }

    fn failing(error: ClientError) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            results: Mutex::new(VecDeque::from([Err(error)])),
        }
    }

    fn complete(&self, call: CapturedBetterAuthCall) -> AccountFuture<'_, ()> {
        self.calls.lock().unwrap().push(call);
        Box::pin(async { self.results.lock().unwrap().pop_front().unwrap() })
    }
}

impl AccountStatusApi for FakeBetterAuthAccountApi {
    fn verify(&self) -> AccountStatusFuture<'_> {
        Box::pin(async {
            Err(ClientError::new(
                AuthErrorCode::AuthRequired,
                "not signed in",
            ))
        })
    }
}

impl AccountApi for FakeBetterAuthAccountApi {
    fn login(
        &self,
        _email: String,
        _password: secrecy::SecretString,
        _device_label: String,
    ) -> AccountFuture<'_, VerifiedSession> {
        panic!("legacy login authority must not be used")
    }

    fn register(&self, _input: AccountRegistration) -> AccountFuture<'_, VerifiedSession> {
        panic!("legacy registration authority must not be used")
    }

    fn redeem(&self, _invite_code: secrecy::SecretString) -> AccountFuture<'_, VerifiedSession> {
        panic!("legacy invite authority must not be used")
    }

    fn logout(&self) -> AccountFuture<'_, ()> {
        panic!("legacy logout authority must not be used")
    }

    fn register_start(
        &self,
        name: String,
        email: String,
        password: secrecy::SecretString,
    ) -> AccountFuture<'_, ()> {
        self.complete(CapturedBetterAuthCall::RegisterStart {
            name,
            email,
            password: password.expose_secret().to_string(),
        })
    }

    fn register_verify(&self, email: String, otp: secrecy::SecretString) -> AccountFuture<'_, ()> {
        self.complete(CapturedBetterAuthCall::RegisterVerify {
            email,
            otp: otp.expose_secret().to_string(),
        })
    }

    fn password_reset_start(&self, email: String) -> AccountFuture<'_, ()> {
        self.complete(CapturedBetterAuthCall::PasswordResetStart { email })
    }

    fn password_reset_complete(
        &self,
        email: String,
        otp: secrecy::SecretString,
        password: secrecy::SecretString,
    ) -> AccountFuture<'_, ()> {
        self.complete(CapturedBetterAuthCall::PasswordResetComplete {
            email,
            otp: otp.expose_secret().to_string(),
            password: password.expose_secret().to_string(),
        })
    }

    fn login_v2(&self, email: String, password: secrecy::SecretString) -> AccountFuture<'_, ()> {
        self.complete(CapturedBetterAuthCall::LoginV2 {
            email,
            password: password.expose_secret().to_string(),
        })
    }
}

struct CancellationAccountApi {
    started: Notify,
    dropped: Arc<AtomicBool>,
}

impl CancellationAccountApi {
    fn pending(&self) -> AccountFuture<'_, ()> {
        struct DropMarker(Arc<AtomicBool>);
        impl Drop for DropMarker {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }

        let dropped = self.dropped.clone();
        Box::pin(async move {
            let _marker = DropMarker(dropped);
            self.started.notify_one();
            std::future::pending().await
        })
    }
}

impl AccountStatusApi for CancellationAccountApi {
    fn verify(&self) -> AccountStatusFuture<'_> {
        panic!("status authority must not be used")
    }
}

impl AccountApi for CancellationAccountApi {
    fn login(
        &self,
        _email: String,
        _password: secrecy::SecretString,
        _device_label: String,
    ) -> AccountFuture<'_, VerifiedSession> {
        panic!("legacy login authority must not be used")
    }

    fn register(&self, _input: AccountRegistration) -> AccountFuture<'_, VerifiedSession> {
        panic!("legacy registration authority must not be used")
    }

    fn redeem(&self, _invite_code: secrecy::SecretString) -> AccountFuture<'_, VerifiedSession> {
        panic!("legacy invite authority must not be used")
    }

    fn logout(&self) -> AccountFuture<'_, ()> {
        panic!("legacy logout authority must not be used")
    }

    fn register_start(
        &self,
        _name: String,
        _email: String,
        _password: secrecy::SecretString,
    ) -> AccountFuture<'_, ()> {
        self.pending()
    }

    fn register_verify(
        &self,
        _email: String,
        _otp: secrecy::SecretString,
    ) -> AccountFuture<'_, ()> {
        self.pending()
    }

    fn password_reset_start(&self, _email: String) -> AccountFuture<'_, ()> {
        self.pending()
    }

    fn password_reset_complete(
        &self,
        _email: String,
        _otp: secrecy::SecretString,
        _password: secrecy::SecretString,
    ) -> AccountFuture<'_, ()> {
        self.pending()
    }

    fn login_v2(&self, _email: String, _password: secrecy::SecretString) -> AccountFuture<'_, ()> {
        self.pending()
    }
}

fn local_context() -> AppServerRpcContext {
    AppServerRpcContext::new(AppServerRpcTransportContext::Stdio)
}

struct BetterAuthStatusAccountApi;

impl AccountStatusApi for BetterAuthStatusAccountApi {
    fn verify(&self) -> AccountStatusFuture<'_> {
        panic!("Better Auth status must not use legacy verify")
    }

    fn account_status(&self) -> AccountSnapshotFuture<'_> {
        Box::pin(async {
            Ok(VerifiedAccountStatus {
                user: UserSummary {
                    id: "canonical-user".to_string(),
                    email: "verified@example.com".to_string(),
                    name: "Verified User".to_string(),
                    role: AccountRole::User,
                    status: "active".to_string(),
                },
                device_id: None,
                access: AccessState::Active,
                capabilities: BTreeSet::new(),
            })
        })
    }
}

impl AccountApi for BetterAuthStatusAccountApi {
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

#[tokio::test]
async fn product_account_status_forwards_better_auth_projection_without_legacy_verify() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let service = recording_product_account(Arc::new(BetterAuthStatusAccountApi), events.clone());
    let handler = AccountController::new(Arc::new(service));

    let value = handler
        .handle(&local_context(), ACCOUNT_STATUS_METHOD, None)
        .await
        .unwrap();

    assert_eq!(
        value,
        serde_json::json!({
            "authenticated": true,
            "user": {
                "id": "canonical-user",
                "email": "verified@example.com",
                "name": "Verified User",
                "role": "user"
            },
            "access": "active",
            "capabilities": []
        })
    );
    assert!(events.lock().unwrap().is_empty());
}

struct DelayedVerifyAccount {
    events: Arc<Mutex<Vec<&'static str>>>,
    verify_started: Notify,
    release_verify: Notify,
    logout_started: Notify,
}

struct DelayedQuotaAccount {
    quota_started: Notify,
    release_quota: Notify,
    logout_started: Notify,
}

impl AccountStatusApi for DelayedQuotaAccount {
    fn verify(&self) -> AccountStatusFuture<'_> {
        Box::pin(async { unreachable!() })
    }

    fn quota(&self) -> AccountFuture<'_, catalyst_auth_protocol::QuotaResponse> {
        Box::pin(async move {
            self.quota_started.notify_one();
            self.release_quota.notified().await;
            Err(ClientError::new(
                AuthErrorCode::AuthServerUnavailable,
                "quota unavailable",
            ))
        })
    }
}

impl AccountApi for DelayedQuotaAccount {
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
        Box::pin(async move {
            self.logout_started.notify_one();
            Ok(())
        })
    }

    unsupported_better_auth_operations!();
}

impl AccountStatusApi for DelayedVerifyAccount {
    fn verify(&self) -> AccountStatusFuture<'_> {
        Box::pin(async move {
            self.events.lock().unwrap().push("remote:verify");
            self.verify_started.notify_one();
            self.release_verify.notified().await;
            Ok(session(AccessState::Active))
        })
    }
}

impl AccountApi for DelayedVerifyAccount {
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
        Box::pin(async move {
            self.events.lock().unwrap().push("remote:logout");
            self.logout_started.notify_one();
            Ok(())
        })
    }

    unsupported_better_auth_operations!();
}

#[tokio::test]
async fn delayed_status_cannot_reseed_authority_after_logout() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let account = Arc::new(DelayedVerifyAccount {
        events: Arc::clone(&events),
        verify_started: Notify::new(),
        release_verify: Notify::new(),
        logout_started: Notify::new(),
    });
    let service: Arc<dyn AccountApi> = Arc::new(recording_product_account(
        account.clone(),
        Arc::clone(&events),
    ));
    let handler = Arc::new(AccountController::new_with_operation_lock(
        service,
        Arc::new(AccountOperationLock::default()),
    ));

    let status = tokio::spawn({
        let handler = Arc::clone(&handler);
        async move {
            handler
                .handle(&local_context(), ACCOUNT_STATUS_METHOD, None)
                .await
        }
    });
    account.verify_started.notified().await;
    let logout = tokio::spawn({
        let handler = Arc::clone(&handler);
        async move {
            handler
                .handle(&local_context(), ACCOUNT_LOGOUT_METHOD, None)
                .await
        }
    });

    let logout_overtook_status = tokio::time::timeout(
        Duration::from_millis(100),
        account.logout_started.notified(),
    )
    .await
    .is_ok();
    account.release_verify.notify_one();
    assert_eq!(status.await.unwrap().unwrap()["access"], "active");
    assert_eq!(logout.await.unwrap().unwrap()["authenticated"], false);

    assert!(
        !logout_overtook_status,
        "logout must wait for the status authority epoch"
    );
    assert_eq!(
        *events.lock().unwrap(),
        ["remote:verify", "remote:logout", "clear:logout"]
    );
}

#[tokio::test]
async fn delayed_quota_does_not_block_logout() {
    let account = Arc::new(DelayedQuotaAccount {
        quota_started: Notify::new(),
        release_quota: Notify::new(),
        logout_started: Notify::new(),
    });
    let handler = Arc::new(AccountController::new(account.clone()));

    let quota = tokio::spawn({
        let handler = Arc::clone(&handler);
        async move {
            handler
                .handle(&local_context(), ACCOUNT_QUOTA_METHOD, None)
                .await
        }
    });
    account.quota_started.notified().await;
    let logout = tokio::spawn({
        let handler = Arc::clone(&handler);
        async move {
            handler
                .handle(&local_context(), ACCOUNT_LOGOUT_METHOD, None)
                .await
        }
    });

    let logout_started = tokio::time::timeout(
        Duration::from_millis(100),
        account.logout_started.notified(),
    )
    .await
    .is_ok();
    account.release_quota.notify_one();

    assert_eq!(quota.await.unwrap().unwrap()["status"], "unavailable");
    assert_eq!(logout.await.unwrap().unwrap()["authenticated"], false);
    assert!(
        logout_started,
        "quota reads must not hold the account operation lock"
    );
}

#[test]
fn handler_registers_the_complete_account_surface() {
    assert_eq!(
        AccountController::new(Arc::new(FakeAccountApi::with_login(Ok(session(
            AccessState::Active,
        )))))
        .methods(),
        &[
            ACCOUNT_STATUS_METHOD,
            ACCOUNT_QUOTA_METHOD,
            ACCOUNT_LOGIN_METHOD,
            ACCOUNT_REGISTER_METHOD,
            ACCOUNT_REDEEM_METHOD,
            ACCOUNT_LOGOUT_METHOD,
            ACCOUNT_REGISTER_START_METHOD,
            ACCOUNT_REGISTER_VERIFY_METHOD,
            ACCOUNT_PASSWORD_RESET_START_METHOD,
            ACCOUNT_PASSWORD_RESET_COMPLETE_METHOD,
            ACCOUNT_LOGIN_V2_METHOD,
        ]
    );
}

#[tokio::test]
async fn better_auth_account_rpc_forwards_exact_inputs_and_minimal_responses() {
    let account = Arc::new(FakeBetterAuthAccountApi::succeeding());
    let handler = AccountController::new(account.clone());
    let cases = [
        (
            ACCOUNT_REGISTER_START_METHOD,
            serde_json::json!({
                "name": "Research User",
                "email": "user@example.com",
                "password": "register-password-marker"
            }),
            serde_json::Value::Null,
        ),
        (
            ACCOUNT_REGISTER_VERIFY_METHOD,
            serde_json::json!({
                "email": "user@example.com",
                "otp": "register-otp-marker"
            }),
            serde_json::Value::Null,
        ),
        (
            ACCOUNT_PASSWORD_RESET_START_METHOD,
            serde_json::json!({"email": "user@example.com"}),
            serde_json::Value::Null,
        ),
        (
            ACCOUNT_PASSWORD_RESET_COMPLETE_METHOD,
            serde_json::json!({
                "email": "user@example.com",
                "otp": "reset-otp-marker",
                "password": "reset-password-marker"
            }),
            serde_json::Value::Null,
        ),
        (
            ACCOUNT_LOGIN_V2_METHOD,
            serde_json::json!({
                "email": "user@example.com",
                "password": "login-password-marker"
            }),
            serde_json::json!({"authenticated": true}),
        ),
    ];

    for (method, params, expected) in cases {
        let value = handler
            .handle(&local_context(), method, Some(params))
            .await
            .unwrap();
        assert_eq!(value, expected);
    }

    let calls = account.calls.lock().unwrap();
    assert_eq!(calls.len(), 5);
    match &calls[0] {
        CapturedBetterAuthCall::RegisterStart {
            name,
            email,
            password,
        } => assert_eq!(
            (name.as_str(), email.as_str(), password.as_str()),
            (
                "Research User",
                "user@example.com",
                "register-password-marker"
            )
        ),
        _ => panic!("unexpected Better Auth call"),
    }
    match &calls[1] {
        CapturedBetterAuthCall::RegisterVerify { email, otp } => assert_eq!(
            (email.as_str(), otp.as_str()),
            ("user@example.com", "register-otp-marker")
        ),
        _ => panic!("unexpected Better Auth call"),
    }
    match &calls[2] {
        CapturedBetterAuthCall::PasswordResetStart { email } => {
            assert_eq!(email, "user@example.com")
        }
        _ => panic!("unexpected Better Auth call"),
    }
    match &calls[3] {
        CapturedBetterAuthCall::PasswordResetComplete {
            email,
            otp,
            password,
        } => assert_eq!(
            (email.as_str(), otp.as_str(), password.as_str()),
            (
                "user@example.com",
                "reset-otp-marker",
                "reset-password-marker"
            )
        ),
        _ => panic!("unexpected Better Auth call"),
    }
    match &calls[4] {
        CapturedBetterAuthCall::LoginV2 { email, password } => assert_eq!(
            (email.as_str(), password.as_str()),
            ("user@example.com", "login-password-marker")
        ),
        _ => panic!("unexpected Better Auth call"),
    }
}

#[tokio::test]
async fn better_auth_account_rpc_maps_all_errors_without_secret_material() {
    let cases = [
        (
            ACCOUNT_REGISTER_START_METHOD,
            serde_json::json!({
                "name": "Research User",
                "email": "user@example.com",
                "password": "register-password-marker"
            }),
            AuthErrorCode::RateLimited,
            "RATE_LIMITED",
            "register-password-marker",
        ),
        (
            ACCOUNT_REGISTER_VERIFY_METHOD,
            serde_json::json!({"email": "user@example.com", "otp": "register-otp-marker"}),
            AuthErrorCode::InvalidOrExpiredCode,
            "INVALID_OR_EXPIRED_CODE",
            "register-otp-marker",
        ),
        (
            ACCOUNT_PASSWORD_RESET_START_METHOD,
            serde_json::json!({"email": "user@example.com"}),
            AuthErrorCode::RateLimited,
            "RATE_LIMITED",
            "user@example.com",
        ),
        (
            ACCOUNT_PASSWORD_RESET_COMPLETE_METHOD,
            serde_json::json!({
                "email": "user@example.com",
                "otp": "reset-otp-marker",
                "password": "reset-password-marker"
            }),
            AuthErrorCode::InvalidOrExpiredCode,
            "INVALID_OR_EXPIRED_CODE",
            "reset-password-marker",
        ),
        (
            ACCOUNT_LOGIN_V2_METHOD,
            serde_json::json!({
                "email": "user@example.com",
                "password": "login-password-marker"
            }),
            AuthErrorCode::InvalidCredentials,
            "INVALID_CREDENTIALS",
            "login-password-marker",
        ),
        (
            ACCOUNT_LOGIN_V2_METHOD,
            serde_json::json!({
                "email": "user@example.com",
                "password": "activation-password-marker"
            }),
            AuthErrorCode::ActivationIncomplete,
            "ACTIVATION_INCOMPLETE",
            "activation-password-marker",
        ),
    ];

    for (method, params, client_code, rpc_code, marker) in cases {
        let handler = AccountController::new(Arc::new(FakeBetterAuthAccountApi::failing(
            ClientError::new(client_code, "REMOTE-SECRET-MARKER"),
        )));
        let error = handler
            .handle(&local_context(), method, Some(params))
            .await
            .unwrap_err();

        assert_eq!(error.data.as_ref().unwrap()["code"], rpc_code);
        let debug = format!("{error:?}");
        assert!(!debug.contains(marker));
        assert!(!debug.contains("REMOTE-SECRET-MARKER"));
    }
}

#[tokio::test]
async fn cancelling_each_better_auth_account_rpc_drops_the_authority_request() {
    let cases = [
        (
            ACCOUNT_REGISTER_START_METHOD,
            serde_json::json!({
                "name": "Research User",
                "email": "user@example.com",
                "password": "register-password-marker"
            }),
        ),
        (
            ACCOUNT_REGISTER_VERIFY_METHOD,
            serde_json::json!({"email": "user@example.com", "otp": "register-otp-marker"}),
        ),
        (
            ACCOUNT_PASSWORD_RESET_START_METHOD,
            serde_json::json!({"email": "user@example.com"}),
        ),
        (
            ACCOUNT_PASSWORD_RESET_COMPLETE_METHOD,
            serde_json::json!({
                "email": "user@example.com",
                "otp": "reset-otp-marker",
                "password": "reset-password-marker"
            }),
        ),
        (
            ACCOUNT_LOGIN_V2_METHOD,
            serde_json::json!({
                "email": "user@example.com",
                "password": "login-password-marker"
            }),
        ),
    ];

    for (method, params) in cases {
        let dropped = Arc::new(AtomicBool::new(false));
        let account = Arc::new(CancellationAccountApi {
            started: Notify::new(),
            dropped: dropped.clone(),
        });
        let handler = Arc::new(AccountController::new(account.clone()));
        let request =
            tokio::spawn(
                async move { handler.handle(&local_context(), method, Some(params)).await },
            );

        account.started.notified().await;
        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
        assert!(dropped.load(Ordering::SeqCst));
    }
}

#[tokio::test]
async fn stalled_account_request_expires_and_releases_the_shared_lock() {
    let dropped = Arc::new(AtomicBool::new(false));
    let account = Arc::new(CancellationAccountApi {
        started: Notify::new(),
        dropped: dropped.clone(),
    });
    let lock = Arc::new(AccountOperationLock::default());
    let mut handler = AccountController::new_with_operation_lock(account, lock.clone());
    handler.operation_timeout = Duration::from_millis(20);
    let error = tokio::time::timeout(
        Duration::from_millis(500),
        handler.handle(
            &local_context(),
            ACCOUNT_PASSWORD_RESET_START_METHOD,
            Some(serde_json::json!({"email": "timeout@example.com"})),
        ),
    )
    .await
    .expect("the account handler must terminate a stalled upstream request")
    .unwrap_err();
    assert_eq!(
        error.data.as_ref().unwrap()["code"],
        "AUTH_SERVER_UNAVAILABLE"
    );
    assert!(dropped.load(Ordering::SeqCst));
    let recovered = AccountController::new_with_operation_lock(
        Arc::new(FakeAccountApi::with_logout(Ok(()))),
        lock,
    );
    let response = tokio::time::timeout(
        Duration::from_millis(500),
        recovered.handle(&local_context(), ACCOUNT_LOGOUT_METHOD, None),
    )
    .await
    .expect("a following account operation must acquire the released lock")
    .unwrap();
    assert_eq!(response["authenticated"], false);
}

#[test]
fn account_status_preserves_revocation_for_desktop_recovery() {
    for code in [
        AuthErrorCode::AccountRevoked,
        AuthErrorCode::DeviceRevoked,
        AuthErrorCode::DeviceNotBound,
    ] {
        assert_eq!(
            account_status_error_code(ClientError::new(code, "redacted")),
            "ACCOUNT_REVOKED"
        );
    }
}

#[tokio::test]
async fn quota_projects_only_normalized_balance_fields() {
    let handler = AccountController::new(Arc::new(FakeAccountApi::with_quota(Ok(
        catalyst_auth_protocol::QuotaResponse {
            ok: true,
            quota: catalyst_auth_protocol::QuotaBalance {
                remaining_points: 6_820.0,
                granted_points: 10_000.0,
                resets_at: Some(1_787_587_200_000),
            },
        },
    ))));

    let value = handler
        .handle(&local_context(), ACCOUNT_QUOTA_METHOD, None)
        .await
        .unwrap();

    assert_eq!(
        value,
        serde_json::json!({
            "status": "available",
            "remainingPoints": 6820.0,
            "grantedPoints": 10000.0,
            "resetsAt": 1_787_587_200_000_i64,
        })
    );
}

#[tokio::test]
async fn quota_failure_logs_only_fixed_code_and_operation() {
    use tracing::instrument::WithSubscriber;

    #[derive(Clone, Default)]
    struct Capture(Arc<Mutex<Vec<String>>>);

    impl tracing::field::Visit for Capture {
        fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
            self.0
                .lock()
                .unwrap()
                .push(format!("{}={value:?}", field.name()));
        }
    }

    impl tracing::Subscriber for Capture {
        fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
            true
        }
        fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
            tracing::span::Id::from_u64(1)
        }
        fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
        fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
        fn event(&self, event: &tracing::Event<'_>) {
            self.0
                .lock()
                .unwrap()
                .push(format!("level={}", event.metadata().level()));
            event.record(&mut self.clone());
        }
        fn enter(&self, _: &tracing::span::Id) {}
        fn exit(&self, _: &tracing::span::Id) {}
    }

    for code in [
        AuthErrorCode::AuthRequired,
        AuthErrorCode::AuthServerUnavailable,
        AuthErrorCode::RateLimited,
    ] {
        let capture = Capture::default();
        let handler =
            AccountController::new(Arc::new(FakeAccountApi::with_quota(Err(ClientError::new(
                code,
                "PRIVATE_QUOTA_DETAIL token=SECRET email=private@example.com",
            )))));
        let value = handler
            .handle(&local_context(), ACCOUNT_QUOTA_METHOD, None)
            .with_subscriber(capture.clone())
            .await
            .unwrap();

        assert_eq!(value, serde_json::json!({"status": "unavailable"}));
        assert_eq!(
            *capture.0.lock().unwrap(),
            vec![
                "level=WARN".to_string(),
                "message=Account points query failed".to_string(),
                format!("operation={ACCOUNT_QUOTA_METHOD:?}"),
                format!("code={code:?}"),
            ],
        );
    }
}

#[tokio::test]
async fn quota_maps_signed_out_or_upstream_failure_to_unavailable() {
    for code in [
        AuthErrorCode::AuthRequired,
        AuthErrorCode::AuthServerUnavailable,
    ] {
        let handler = AccountController::new(Arc::new(FakeAccountApi::with_quota(Err(
            ClientError::new(code, "PRIVATE_QUOTA_DETAIL"),
        ))));
        let value = handler
            .handle(&local_context(), ACCOUNT_QUOTA_METHOD, None)
            .await
            .unwrap();
        assert_eq!(value, serde_json::json!({"status": "unavailable"}));
        assert!(!value.to_string().contains("PRIVATE_QUOTA_DETAIL"));
    }
}

#[tokio::test]
async fn login_projects_invite_required_without_returning_session_material() {
    let account = Arc::new(FakeAccountApi::with_login(Ok(session(
        AccessState::InviteRequired,
    ))));
    let handler = AccountController::new(account.clone());

    let value = handler
        .handle(
            &local_context(),
            ACCOUNT_LOGIN_METHOD,
            Some(serde_json::json!({
                "email": "user@example.com",
                "password": "password-marker"
            })),
        )
        .await
        .unwrap();

    assert_eq!(value["authenticated"], true);
    assert_eq!(value["access"], "inviteRequired");
    assert!(!value.to_string().contains("password-marker"));
    let input = account.login_input.lock().unwrap().take().unwrap();
    assert_eq!(input.0, "user@example.com");
    assert_eq!(input.1, "password-marker");
    assert!(!input.2.trim().is_empty());
}

#[tokio::test]
async fn explicit_debug_e2e_bypass_projects_a_synthetic_active_account() {
    let handler =
        AccountController::new_with_e2e_bypass(Arc::new(FakeAccountApi::with_logout(Ok(()))));

    let value = handler
        .handle(&local_context(), ACCOUNT_STATUS_METHOD, None)
        .await
        .unwrap();

    assert_eq!(value["authenticated"], true);
    assert_eq!(value["access"], "active");
    assert_eq!(value["user"]["role"], "user");
}

#[tokio::test]
async fn login_maps_remote_errors_to_stable_secret_free_rpc_data() {
    let handler = AccountController::new(Arc::new(FakeAccountApi::with_login(Err(
        ClientError::new(AuthErrorCode::InvalidCredentials, "password-marker"),
    ))));

    let error = handler
        .handle(
            &local_context(),
            ACCOUNT_LOGIN_METHOD,
            Some(serde_json::json!({
                "email": "user@example.com",
                "password": "password-marker"
            })),
        )
        .await
        .unwrap_err();

    assert_eq!(error.data.as_ref().unwrap()["code"], "INVALID_CREDENTIALS");
    assert!(!format!("{error:?}").contains("password-marker"));
}

#[tokio::test]
async fn register_generates_attempt_id_and_keeps_secrets_out_of_response() {
    let account = Arc::new(FakeAccountApi::with_register(Ok(session(
        AccessState::Active,
    ))));
    let handler = AccountController::new(account.clone());

    let value = handler
        .handle(
            &local_context(),
            ACCOUNT_REGISTER_METHOD,
            Some(serde_json::json!({
                "name": "Research User",
                "email": "user@example.com",
                "password": "password-marker",
                "inviteCode": "invite-marker"
            })),
        )
        .await
        .unwrap();

    assert_eq!(value["access"], "active");
    assert!(!value.to_string().contains("password-marker"));
    assert!(!value.to_string().contains("invite-marker"));
    let input = account.register_input.lock().unwrap().take().unwrap();
    assert_eq!(input.attempt_id.len(), 32);
    assert_eq!(input.invite_code, "invite-marker");
    assert_eq!(input.email, "user@example.com");
    assert_eq!(input.password, "password-marker");
    assert_eq!(input.name, "Research User");
    assert!(!input.device_label.trim().is_empty());
}

#[tokio::test]
async fn redeem_returns_the_refreshed_active_session() {
    let account = Arc::new(FakeAccountApi::with_redeem(Ok(session(
        AccessState::Active,
    ))));
    let handler = AccountController::new(account.clone());

    let value = handler
        .handle(
            &local_context(),
            ACCOUNT_REDEEM_METHOD,
            Some(serde_json::json!({"inviteCode": "invite-marker"})),
        )
        .await
        .unwrap();

    assert_eq!(value["access"], "active");
    assert_eq!(
        account.redeem_input.lock().unwrap().take().unwrap(),
        "invite-marker"
    );
    assert!(!value.to_string().contains("invite-marker"));
}

#[tokio::test]
async fn logout_returns_signed_out_even_when_remote_logout_fails() {
    let handler = AccountController::new(Arc::new(FakeAccountApi::with_logout(Err(
        ClientError::new(AuthErrorCode::AuthServerUnavailable, "offline"),
    ))));

    let value = handler
        .handle(&local_context(), ACCOUNT_LOGOUT_METHOD, None)
        .await
        .unwrap();

    assert_eq!(
        value,
        serde_json::json!({"authenticated": false, "code": "AUTH_REQUIRED"})
    );
}

#[test]
fn resolve_local_oss_account_id_accepts_valid_historical_id_and_rejects_invalid() {
    assert_eq!(resolve_local_oss_account_id(None), "local");
    assert_eq!(resolve_local_oss_account_id(Some("   ")), "local");
    assert_eq!(
        resolve_local_oss_account_id(Some(" user_829b8fb46ad86eeb ")),
        "user_829b8fb46ad86eeb"
    );
    assert_eq!(resolve_local_oss_account_id(Some("bad\nid")), "local");
    assert_eq!(
        resolve_local_oss_account_id(Some(&"a".repeat(513))),
        "local"
    );
}

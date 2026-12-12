use std::collections::BTreeSet;
use std::collections::VecDeque;
use std::sync::Mutex;

use catalyst_auth_client::ClientError;
use catalyst_auth_client::VerifiedSession;
use catalyst_auth_protocol::AccessState;
use catalyst_auth_protocol::AuthErrorCode;
use catalyst_auth_protocol::RedeemResponse;
use catalyst_auth_protocol::UserSummary;
use catalyst_codex::auth_tui::AuthChoice;
use catalyst_codex::auth_tui::AuthPrompter;
use catalyst_codex::auth_tui::ProductAuthApi;
use catalyst_codex::auth_tui::ProductAuthFuture;
use catalyst_codex::auth_tui::ensure_product_session;
use catalyst_codex::error::AUTH_SERVER_UNAVAILABLE;
use catalyst_codex::error::CatalystResult;
use secrecy::SecretString;
use zeroize::Zeroizing;

#[tokio::test]
async fn stored_valid_session_requires_no_prompt() {
    let auth = FakeAuth::with_session(Ok(active()));
    let mut prompt = FakePrompter::default();

    let verified = ensure_product_session(&auth, &mut prompt).await.unwrap();

    assert_eq!(verified.user.id, "user-1");
    assert_eq!(prompt.calls, 0);
}

#[tokio::test]
async fn no_session_login_enters_only_when_access_is_active() {
    let auth = FakeAuth::without_session();
    auth.login.lock().unwrap().push_back(Ok(active()));
    let mut prompt = FakePrompter::new(
        [AuthChoice::Login],
        ["user@example.com", "Workstation"],
        ["PASSWORD-MARKER"],
    );

    let verified = ensure_product_session(&auth, &mut prompt).await.unwrap();

    assert_eq!(verified.access, AccessState::Active);
    assert_eq!(auth.login_calls(), 1);
}

#[tokio::test]
async fn login_invite_required_prompts_for_code_and_redeems() {
    let auth = FakeAuth::without_session();
    auth.login.lock().unwrap().push_back(Ok(invite_required()));
    auth.redeem.lock().unwrap().push_back(Ok(RedeemResponse {
        ok: true,
        access: AccessState::Active,
        capabilities: BTreeSet::from(["catalyst.access".to_string()]),
    }));
    let mut prompt = FakePrompter::new(
        [AuthChoice::Login],
        ["user@example.com", "Workstation"],
        ["PASSWORD-MARKER", "INVITE-MARKER"],
    );

    let verified = ensure_product_session(&auth, &mut prompt).await.unwrap();

    assert_eq!(verified.access, AccessState::Active);
    assert_eq!(auth.redeem_calls(), 1);
}

#[tokio::test]
async fn invitation_registration_enters_active_session() {
    let auth = FakeAuth::without_session();
    auth.register.lock().unwrap().push_back(Ok(active()));
    let mut prompt = FakePrompter::new(
        [AuthChoice::Register],
        ["new@example.com", "New User", "Laptop"],
        ["INVITE-MARKER", "PASSWORD-MARKER"],
    );

    let verified = ensure_product_session(&auth, &mut prompt).await.unwrap();

    assert_eq!(verified.access, AccessState::Active);
    assert_eq!(auth.register_calls(), 1);
}

#[tokio::test]
async fn invalid_stored_session_is_deleted_before_login() {
    let auth = FakeAuth::with_session(Err(ClientError::new(
        AuthErrorCode::AuthRequired,
        "expired",
    )));
    auth.login.lock().unwrap().push_back(Ok(active()));
    let mut prompt = FakePrompter::new(
        [AuthChoice::Login],
        ["user@example.com", "Workstation"],
        ["PASSWORD-MARKER"],
    );

    ensure_product_session(&auth, &mut prompt).await.unwrap();

    assert_eq!(*auth.clear_calls.lock().unwrap(), 1);
}

#[tokio::test]
async fn network_unavailable_stops_before_prompt_or_chat_startup() {
    let auth = FakeAuth::with_session(Err(ClientError::new(
        AuthErrorCode::AuthServerUnavailable,
        "unavailable",
    )));
    let mut prompt = FakePrompter::default();

    let error = ensure_product_session(&auth, &mut prompt)
        .await
        .unwrap_err();

    assert_eq!(error.code(), AUTH_SERVER_UNAVAILABLE);
    assert_eq!(prompt.calls, 0);
    let rendered = format!("{error:?} {error}");
    assert!(!rendered.contains("PASSWORD-MARKER"));
    assert!(!rendered.contains("INVITE-MARKER"));
}

#[derive(Default)]
struct FakePrompter {
    choices: VecDeque<AuthChoice>,
    texts: VecDeque<String>,
    secrets: VecDeque<String>,
    calls: usize,
}

impl FakePrompter {
    fn new<const C: usize, const T: usize, const S: usize>(
        choices: [AuthChoice; C],
        texts: [&str; T],
        secrets: [&str; S],
    ) -> Self {
        Self {
            choices: choices.into(),
            texts: texts.into_iter().map(str::to_string).collect(),
            secrets: secrets.into_iter().map(str::to_string).collect(),
            calls: 0,
        }
    }
}

impl AuthPrompter for FakePrompter {
    fn choice(&mut self) -> CatalystResult<AuthChoice> {
        self.calls += 1;
        Ok(self.choices.pop_front().unwrap())
    }

    fn text(&mut self, _label: &str) -> CatalystResult<String> {
        self.calls += 1;
        Ok(self.texts.pop_front().unwrap())
    }

    fn secret(&mut self, _label: &str) -> CatalystResult<Zeroizing<String>> {
        self.calls += 1;
        Ok(Zeroizing::new(self.secrets.pop_front().unwrap()))
    }
}

struct FakeAuth {
    has_session: Mutex<bool>,
    verify: Mutex<VecDeque<Result<VerifiedSession, ClientError>>>,
    login: Mutex<VecDeque<Result<VerifiedSession, ClientError>>>,
    redeem: Mutex<VecDeque<Result<RedeemResponse, ClientError>>>,
    register: Mutex<VecDeque<Result<VerifiedSession, ClientError>>>,
    clear_calls: Mutex<usize>,
    calls: Mutex<Vec<&'static str>>,
}

impl FakeAuth {
    fn with_session(verify: Result<VerifiedSession, ClientError>) -> Self {
        Self {
            has_session: Mutex::new(true),
            verify: Mutex::new(VecDeque::from([verify])),
            login: Mutex::new(VecDeque::new()),
            redeem: Mutex::new(VecDeque::new()),
            register: Mutex::new(VecDeque::new()),
            clear_calls: Mutex::new(0),
            calls: Mutex::new(Vec::new()),
        }
    }

    fn without_session() -> Self {
        Self {
            has_session: Mutex::new(false),
            verify: Mutex::new(VecDeque::new()),
            login: Mutex::new(VecDeque::new()),
            redeem: Mutex::new(VecDeque::new()),
            register: Mutex::new(VecDeque::new()),
            clear_calls: Mutex::new(0),
            calls: Mutex::new(Vec::new()),
        }
    }

    fn login_calls(&self) -> usize {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|call| **call == "login")
            .count()
    }

    fn redeem_calls(&self) -> usize {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|call| **call == "redeem")
            .count()
    }

    fn register_calls(&self) -> usize {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|call| **call == "register")
            .count()
    }
}

impl ProductAuthApi for FakeAuth {
    fn has_session(&self) -> Result<bool, ClientError> {
        Ok(*self.has_session.lock().unwrap())
    }

    fn clear_session(&self) -> Result<(), ClientError> {
        *self.clear_calls.lock().unwrap() += 1;
        *self.has_session.lock().unwrap() = false;
        Ok(())
    }

    fn verify(&self) -> ProductAuthFuture<'_, VerifiedSession> {
        Box::pin(async move { self.verify.lock().unwrap().pop_front().unwrap() })
    }

    fn login<'a>(
        &'a self,
        _email: &'a str,
        _password: SecretString,
        _device_label: &'a str,
    ) -> ProductAuthFuture<'a, VerifiedSession> {
        self.calls.lock().unwrap().push("login");
        Box::pin(async move { self.login.lock().unwrap().pop_front().unwrap() })
    }

    fn redeem(&self, _invite: SecretString) -> ProductAuthFuture<'_, RedeemResponse> {
        self.calls.lock().unwrap().push("redeem");
        Box::pin(async move { self.redeem.lock().unwrap().pop_front().unwrap() })
    }

    fn register<'a>(
        &'a self,
        _attempt_id: &'a str,
        _invite: SecretString,
        _email: &'a str,
        _password: SecretString,
        _name: &'a str,
        _device_label: &'a str,
    ) -> ProductAuthFuture<'a, VerifiedSession> {
        self.calls.lock().unwrap().push("register");
        Box::pin(async move { self.register.lock().unwrap().pop_front().unwrap() })
    }
}

fn active() -> VerifiedSession {
    session(AccessState::Active)
}

fn invite_required() -> VerifiedSession {
    session(AccessState::InviteRequired)
}

fn session(access: AccessState) -> VerifiedSession {
    VerifiedSession {
        user: UserSummary {
            id: "user-1".to_string(),
            email: "user@example.com".to_string(),
            name: "User".to_string(),
            role: catalyst_auth_protocol::AccountRole::User,
            status: "active".to_string(),
        },
        device_id: "device-1".to_string(),
        access,
        capabilities: BTreeSet::from(["catalyst.access".to_string()]),
    }
}

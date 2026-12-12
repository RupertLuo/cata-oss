use std::future::Future;
use std::pin::Pin;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use catalyst_auth_client::CatalystAuthClient;
use catalyst_auth_client::ClientError;
use catalyst_auth_client::VerifiedSession;
use catalyst_auth_protocol::AccessState;
use catalyst_auth_protocol::AuthErrorCode;
use catalyst_auth_protocol::RedeemResponse;
use dialoguer::Input;
use dialoguer::Password;
use dialoguer::Select;
use secrecy::SecretString;
use zeroize::Zeroizing;

use crate::error::AUTH_REQUIRED;
use crate::error::AUTH_SERVER_UNAVAILABLE;
use crate::error::AUTHORIZATION_DENIED;
use crate::error::CatalystError;
use crate::error::CatalystResult;

pub type ProductAuthFuture<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, ClientError>> + Send + 'a>>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AuthChoice {
    Login,
    Register,
    Quit,
}

pub trait AuthPrompter {
    fn choice(&mut self) -> CatalystResult<AuthChoice>;
    fn text(&mut self, label: &str) -> CatalystResult<String>;
    fn secret(&mut self, label: &str) -> CatalystResult<Zeroizing<String>>;
}

pub trait ProductAuthApi: Send + Sync {
    fn has_session(&self) -> Result<bool, ClientError>;
    fn clear_session(&self) -> Result<(), ClientError>;
    fn verify(&self) -> ProductAuthFuture<'_, VerifiedSession>;
    fn login<'a>(
        &'a self,
        email: &'a str,
        password: SecretString,
        device_label: &'a str,
    ) -> ProductAuthFuture<'a, VerifiedSession>;
    fn redeem(&self, invite: SecretString) -> ProductAuthFuture<'_, RedeemResponse>;
    #[allow(clippy::too_many_arguments)]
    fn register<'a>(
        &'a self,
        attempt_id: &'a str,
        invite: SecretString,
        email: &'a str,
        password: SecretString,
        name: &'a str,
        device_label: &'a str,
    ) -> ProductAuthFuture<'a, VerifiedSession>;
}

impl ProductAuthApi for CatalystAuthClient {
    fn has_session(&self) -> Result<bool, ClientError> {
        Ok(self.session_store().load()?.is_some())
    }

    fn clear_session(&self) -> Result<(), ClientError> {
        self.session_store().delete().map(|_| ())
    }

    fn verify(&self) -> ProductAuthFuture<'_, VerifiedSession> {
        Box::pin(CatalystAuthClient::verify(self))
    }

    fn login<'a>(
        &'a self,
        email: &'a str,
        password: SecretString,
        device_label: &'a str,
    ) -> ProductAuthFuture<'a, VerifiedSession> {
        Box::pin(CatalystAuthClient::login(
            self,
            email,
            password,
            device_label,
        ))
    }

    fn redeem(&self, invite: SecretString) -> ProductAuthFuture<'_, RedeemResponse> {
        Box::pin(CatalystAuthClient::redeem(self, invite))
    }

    fn register<'a>(
        &'a self,
        attempt_id: &'a str,
        invite: SecretString,
        email: &'a str,
        password: SecretString,
        name: &'a str,
        device_label: &'a str,
    ) -> ProductAuthFuture<'a, VerifiedSession> {
        Box::pin(CatalystAuthClient::register(
            self,
            attempt_id,
            invite,
            email,
            password,
            name,
            device_label,
        ))
    }
}

pub async fn ensure_product_session(
    auth: &dyn ProductAuthApi,
    prompter: &mut dyn AuthPrompter,
) -> CatalystResult<VerifiedSession> {
    if auth.has_session().map_err(map_auth_error)? {
        match auth.verify().await {
            Ok(verified) => return require_active(verified),
            Err(error) if error.code() == AuthErrorCode::AuthRequired => {
                auth.clear_session().map_err(map_auth_error)?;
            }
            Err(error) => return Err(map_auth_error(error)),
        }
    }

    match prompter.choice()? {
        AuthChoice::Login => login_flow(auth, prompter).await,
        AuthChoice::Register => register_flow(auth, prompter).await,
        AuthChoice::Quit => Err(CatalystError::new(
            AUTH_REQUIRED,
            "Catalyst login was cancelled.",
            None,
        )),
    }
}

async fn login_flow(
    auth: &dyn ProductAuthApi,
    prompter: &mut dyn AuthPrompter,
) -> CatalystResult<VerifiedSession> {
    let email = nonempty(prompter.text("Email")?)?;
    let device_label = nonempty(prompter.text("Device name")?)?;
    let password = prompter.secret("Password")?;
    let mut verified = auth
        .login(
            &email,
            SecretString::from(password.as_str().to_string()),
            &device_label,
        )
        .await
        .map_err(map_auth_error)?;
    if verified.access == AccessState::InviteRequired {
        let invite = prompter.secret("Invitation code")?;
        let redeemed = auth
            .redeem(SecretString::from(invite.as_str().to_string()))
            .await
            .map_err(map_auth_error)?;
        verified.access = redeemed.access;
        verified.capabilities = redeemed.capabilities;
    }
    require_active(verified)
}

async fn register_flow(
    auth: &dyn ProductAuthApi,
    prompter: &mut dyn AuthPrompter,
) -> CatalystResult<VerifiedSession> {
    let email = nonempty(prompter.text("Email")?)?;
    let name = nonempty(prompter.text("Name")?)?;
    let device_label = nonempty(prompter.text("Device name")?)?;
    let invite = prompter.secret("Invitation code")?;
    let password = prompter.secret("Password")?;
    let mut attempt = [0_u8; 16];
    getrandom::fill(&mut attempt).map_err(|_| {
        CatalystError::new(
            AUTH_SERVER_UNAVAILABLE,
            "Could not initialize the registration attempt.",
            None,
        )
    })?;
    let attempt_id = format!("tui_{}", URL_SAFE_NO_PAD.encode(attempt));
    let verified = auth
        .register(
            &attempt_id,
            SecretString::from(invite.as_str().to_string()),
            &email,
            SecretString::from(password.as_str().to_string()),
            &name,
            &device_label,
        )
        .await
        .map_err(map_auth_error)?;
    require_active(verified)
}

fn require_active(verified: VerifiedSession) -> CatalystResult<VerifiedSession> {
    if verified.access != AccessState::Active || !verified.capabilities.contains("catalyst.access")
    {
        return Err(CatalystError::new(
            AUTHORIZATION_DENIED,
            "Catalyst access is not enabled for this account.",
            Some("Redeem a valid invitation and try again.".to_string()),
        ));
    }
    Ok(verified)
}

fn nonempty(value: String) -> CatalystResult<String> {
    if value.trim().is_empty() {
        return Err(CatalystError::new(
            AUTH_REQUIRED,
            "A required login field is empty.",
            None,
        ));
    }
    Ok(value)
}

fn map_auth_error(error: ClientError) -> CatalystError {
    let code = match error.code() {
        AuthErrorCode::AuthRequired | AuthErrorCode::InvalidCredentials => AUTH_REQUIRED,
        AuthErrorCode::AuthServerUnavailable | AuthErrorCode::IbIdentityUnavailable => {
            AUTH_SERVER_UNAVAILABLE
        }
        _ => AUTHORIZATION_DENIED,
    };
    CatalystError::new(code, error.message(), None)
}

#[derive(Debug, Default)]
pub struct DialoguerAuthPrompter;

impl AuthPrompter for DialoguerAuthPrompter {
    fn choice(&mut self) -> CatalystResult<AuthChoice> {
        let selection = Select::new()
            .with_prompt("Catalyst account")
            .items(["Sign in", "Register with invitation", "Quit"])
            .default(0)
            .interact()
            .map_err(prompt_error)?;
        Ok(match selection {
            0 => AuthChoice::Login,
            1 => AuthChoice::Register,
            _ => AuthChoice::Quit,
        })
    }

    fn text(&mut self, label: &str) -> CatalystResult<String> {
        Input::<String>::new()
            .with_prompt(label)
            .interact_text()
            .map_err(prompt_error)
    }

    fn secret(&mut self, label: &str) -> CatalystResult<Zeroizing<String>> {
        Password::new()
            .with_prompt(label)
            .interact()
            .map(Zeroizing::new)
            .map_err(prompt_error)
    }
}

fn prompt_error(_error: dialoguer::Error) -> CatalystError {
    CatalystError::new(
        AUTH_REQUIRED,
        "Catalyst account input could not be read.",
        None,
    )
}

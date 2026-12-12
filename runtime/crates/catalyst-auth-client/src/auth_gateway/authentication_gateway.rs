//! Login, account verification, recovery and session lifecycle for both supported authorities.
use super::better_auth_wire::{
    BetterAuthAccountSessionResponse, BetterAuthLoginRequest, BetterAuthLoginResponse,
    BetterAuthRequestError, BetterAuthTokenResponse, BetterAuthTokenWireResponse,
    RegistrationStartResponse, RegistrationVerifyResponse, access_token_claims,
    better_auth_account_role, better_auth_session_token,
};
use super::{CatalystAuthClient, EmptyBody, VerifiedAccountStatus, VerifiedSession};
use crate::device::DeviceMaterial;
use crate::{ClientError, NativeSessionV2, ProductSession};
use catalyst_auth_protocol::{
    AccessState, AuthAuthority, LoginRequest, LoginResponse, PasswordResetCompleteRequest,
    PasswordResetStartRequest, RedeemRequest, RedeemResponse, RegisterRequest,
    RegistrationStartRequest, RegistrationVerifyRequest, SuccessResponse, UserSummary,
    VerifyRequest, VerifyResponse,
};
use reqwest::Method;
use secrecy::{ExposeSecret, SecretString};

impl CatalystAuthClient {
    pub async fn registration_start(
        &self,
        name: &str,
        email: &str,
        password: SecretString,
    ) -> Result<(), ClientError> {
        let response: RegistrationStartResponse = self
            .send_better_auth(
                Method::POST,
                "api/catalyst/v1/registration/start",
                &RegistrationStartRequest {
                    name: name.to_string(),
                    email: email.to_string(),
                    password: password.expose_secret().to_string(),
                },
                None,
            )
            .await?;
        if response.status == "accepted" {
            Ok(())
        } else {
            Err(ClientError::invalid_response())
        }
    }

    pub async fn registration_verify(
        &self,
        email: &str,
        otp: SecretString,
    ) -> Result<(), ClientError> {
        let response = self
            .send_better_auth_raw(
                Method::POST,
                "api/catalyst/v1/registration/verify",
                &RegistrationVerifyRequest {
                    email: email.to_string(),
                    otp: otp.expose_secret().to_string(),
                },
                None,
            )
            .await
            .map_err(BetterAuthRequestError::into_client_error)?;
        if response.status() != reqwest::StatusCode::OK {
            return Err(ClientError::invalid_response());
        }
        let response: RegistrationVerifyResponse = response
            .json()
            .await
            .map_err(|_| ClientError::invalid_response())?;
        if response.status == "verified"
            && !response.user.id.trim().is_empty()
            && !response.user.email.trim().is_empty()
            && !response.user.name.trim().is_empty()
        {
            Ok(())
        } else {
            Err(ClientError::invalid_response())
        }
    }

    pub async fn password_reset_start(&self, email: &str) -> Result<(), ClientError> {
        let response: RegistrationStartResponse = self
            .send_better_auth(
                Method::POST,
                "api/catalyst/v1/password-reset/start",
                &PasswordResetStartRequest {
                    email: email.to_string(),
                },
                None,
            )
            .await?;
        if response.status == "accepted" {
            Ok(())
        } else {
            Err(ClientError::invalid_response())
        }
    }

    pub async fn password_reset_complete(
        &self,
        email: &str,
        otp: SecretString,
        password: SecretString,
    ) -> Result<(), ClientError> {
        self.send_better_auth_empty(
            "api/catalyst/v1/password-reset/complete",
            &PasswordResetCompleteRequest {
                email: email.to_string(),
                otp: otp.expose_secret().to_string(),
                password: password.expose_secret().to_string(),
            },
        )
        .await
    }

    pub async fn login_v2(
        &self,
        email: &str,
        password: SecretString,
    ) -> Result<NativeSessionV2, ClientError> {
        let response = self
            .send_better_auth_raw(
                Method::POST,
                "api/auth/sign-in/email",
                &BetterAuthLoginRequest {
                    email: email.to_string(),
                    password: password.expose_secret().to_string(),
                },
                None,
            )
            .await
            .map_err(BetterAuthRequestError::into_client_error)?;
        let session_token = better_auth_session_token(&response)?;
        let body: BetterAuthLoginResponse = response
            .json()
            .await
            .map_err(|_| ClientError::invalid_response())?;
        let better_auth_user_id = body.user.id;
        if better_auth_user_id.trim().is_empty() {
            return Err(ClientError::invalid_response());
        }
        let session_token = session_token
            .or(body.session_token)
            .or(body.token)
            .or_else(|| body.session.and_then(|session| session.token))
            .ok_or_else(ClientError::invalid_response)?;
        let access = self
            .request_better_auth_token(&SecretString::from(session_token.clone()))
            .await
            .map_err(BetterAuthRequestError::into_client_error)?;
        let claims = access_token_claims(&access.token)?;
        if claims.subject != better_auth_user_id {
            return Err(ClientError::invalid_response());
        }
        let session = NativeSessionV2 {
            authority: AuthAuthority::BetterAuth,
            session_token: SecretString::from(session_token),
            access_token: SecretString::from(access.token),
            access_token_expires_at: claims.expires_at,
            catalyst_user_id: claims.catalyst_user_id,
        };
        self.store
            .save(&ProductSession::from_native_session_v2(session.clone())?)?;
        Ok(session)
    }

    pub async fn refresh_v2_access_token(&self) -> Result<NativeSessionV2, ClientError> {
        self.refresh_v2_access_token_for_subject(None).await
    }

    async fn refresh_v2_access_token_for_subject(
        &self,
        expected_subject: Option<&str>,
    ) -> Result<NativeSessionV2, ClientError> {
        let session = self.store.load()?.ok_or_else(ClientError::auth_required)?;
        let Some(previous) = session.better_auth_session().cloned() else {
            return Err(ClientError::auth_required());
        };
        let refreshed = match self.refreshed_v2_session(&previous, expected_subject).await {
            Ok(refreshed) => refreshed,
            Err(BetterAuthRequestError::Unauthorized) => {
                match self.refreshed_v2_session(&previous, expected_subject).await {
                    Err(BetterAuthRequestError::Unauthorized) => {
                        self.store.delete()?;
                        return Err(ClientError::auth_required());
                    }
                    Err(error) => return Err(error.into_client_error()),
                    Ok(refreshed) => refreshed,
                }
            }
            Err(error) => return Err(error.into_client_error()),
        };
        self.store
            .save(&ProductSession::from_native_session_v2(refreshed.clone())?)?;
        Ok(refreshed)
    }

    async fn refreshed_v2_session(
        &self,
        previous: &NativeSessionV2,
        expected_subject: Option<&str>,
    ) -> Result<NativeSessionV2, BetterAuthRequestError> {
        let access = self
            .request_better_auth_token(&previous.session_token)
            .await?;
        let claims = access_token_claims(&access.token)
            .map_err(|_| BetterAuthRequestError::InvalidResponse)?;
        if expected_subject.is_some_and(|subject| subject != claims.subject) {
            return Err(BetterAuthRequestError::Unauthorized);
        }
        Ok(NativeSessionV2 {
            access_token: SecretString::from(access.token),
            access_token_expires_at: claims.expires_at,
            catalyst_user_id: claims.catalyst_user_id,
            ..previous.clone()
        })
    }

    pub async fn account_status(&self) -> Result<VerifiedAccountStatus, ClientError> {
        let session = self.store.load()?.ok_or_else(ClientError::auth_required)?;
        if session.authority() == AuthAuthority::Legacy {
            return self.verify().await.map(VerifiedAccountStatus::from);
        }
        let previous = session
            .better_auth_session()
            .cloned()
            .ok_or_else(ClientError::invalid_session)?;
        let remote = match self
            .request_better_auth_session(&previous.session_token)
            .await
        {
            Ok(remote) => remote,
            Err(BetterAuthRequestError::Unauthorized) => match self
                .request_better_auth_session(&previous.session_token)
                .await
            {
                Err(BetterAuthRequestError::Unauthorized) => {
                    self.store.delete()?;
                    return Err(ClientError::auth_required());
                }
                Err(error) => return Err(error.into_client_error()),
                Ok(remote) => remote,
            },
            Err(error) => return Err(error.into_client_error()),
        };
        let refreshed = self
            .refresh_v2_access_token_for_subject(Some(&remote.user.id))
            .await?;
        let capabilities = self.capabilities().await?;
        Ok(VerifiedAccountStatus {
            user: UserSummary {
                id: refreshed.catalyst_user_id,
                email: remote.user.email,
                name: remote.user.name,
                role: better_auth_account_role(remote.user.role.as_deref()),
                status: "active".to_string(),
            },
            device_id: None,
            access: AccessState::Active,
            capabilities,
        })
    }

    pub async fn login(
        &self,
        email: &str,
        password: SecretString,
        device_label: &str,
    ) -> Result<VerifiedSession, ClientError> {
        let device = self.device_material()?;
        let response: LoginResponse = self
            .send(
                Method::POST,
                "v1/auth/login",
                &LoginRequest {
                    email: email.to_string(),
                    password: password.expose_secret().to_string(),
                    device_public_key: device.public_key.clone(),
                    device_label: device_label.to_string(),
                },
                None,
            )
            .await?;
        self.persist_login(&response, &device)?;
        Ok(login_session(response))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn register(
        &self,
        attempt_id: &str,
        invite_code: SecretString,
        email: &str,
        password: SecretString,
        name: &str,
        device_label: &str,
    ) -> Result<VerifiedSession, ClientError> {
        let device = self.device_material()?;
        let response: LoginResponse = self
            .send(
                Method::POST,
                "v1/auth/register",
                &RegisterRequest {
                    attempt_id: attempt_id.to_string(),
                    invite_code: invite_code.expose_secret().to_string(),
                    email: email.to_string(),
                    password: password.expose_secret().to_string(),
                    name: name.to_string(),
                    device_public_key: device.public_key.clone(),
                    device_label: device_label.to_string(),
                },
                None,
            )
            .await?;
        self.persist_login(&response, &device)?;
        Ok(login_session(response))
    }

    pub async fn redeem(&self, invite_code: SecretString) -> Result<RedeemResponse, ClientError> {
        let session = self.require_session()?;
        self.send(
            Method::POST,
            "v1/auth/redeem",
            &RedeemRequest {
                invite_code: invite_code.expose_secret().to_string(),
            },
            Some(session.session_token()),
        )
        .await
    }

    pub async fn verify(&self) -> Result<VerifiedSession, ClientError> {
        let session = self.require_session()?;
        let response: VerifyResponse = self
            .send(
                Method::POST,
                "v1/auth/verify",
                &VerifyRequest {
                    device_id: session.device_id().to_string(),
                },
                Some(session.session_token()),
            )
            .await?;
        if response.user.id != session.user_id() || response.device_id != session.device_id() {
            return Err(ClientError::invalid_response());
        }
        Ok(VerifiedSession {
            user: response.user,
            device_id: response.device_id,
            access: response.access,
            capabilities: response.capabilities,
        })
    }

    pub async fn logout(&self) -> Result<(), ClientError> {
        let Some(session) = self.store.load()? else {
            self.clear_pending()?;
            return Ok(());
        };
        if session.authority() == AuthAuthority::BetterAuth {
            let token = session
                .better_auth_session()
                .ok_or_else(ClientError::invalid_session)?
                .session_token
                .clone();
            let result = self
                .send_better_auth_raw(
                    Method::POST,
                    "api/auth/sign-out",
                    &EmptyBody {},
                    Some(&token),
                )
                .await
                .map_err(BetterAuthRequestError::into_client_error)
                .map(|_| ());
            self.store.delete()?;
            self.clear_pending()?;
            return result;
        }
        let result = self
            .send::<_, SuccessResponse>(
                Method::POST,
                "v1/auth/logout",
                &EmptyBody {},
                Some(session.session_token()),
            )
            .await
            .map(|_| ());
        self.store.delete()?;
        self.clear_pending()?;
        result
    }

    pub(crate) fn require_session(&self) -> Result<ProductSession, ClientError> {
        let session = self.store.load()?.ok_or_else(ClientError::auth_required)?;
        if session.authority() != AuthAuthority::Legacy {
            return Err(ClientError::auth_required());
        }
        Ok(session)
    }

    fn device_material(&self) -> Result<DeviceMaterial, ClientError> {
        if let Some(session) = self.store.load()? {
            if session.authority() != AuthAuthority::Legacy {
                return Err(ClientError::auth_required());
            }
            match DeviceMaterial::from_session(&session) {
                Ok(device) => return Ok(device),
                Err(_) => {
                    self.store.delete()?;
                }
            }
        }
        let mut pending = self
            .pending_device
            .lock()
            .map_err(|_| ClientError::storage())?;
        if let Some(device) = pending.as_ref() {
            return Ok(device.clone());
        }
        let device = DeviceMaterial::generate()?;
        *pending = Some(device.clone());
        Ok(device)
    }

    fn persist_login(
        &self,
        response: &LoginResponse,
        device: &DeviceMaterial,
    ) -> Result<(), ClientError> {
        let session = ProductSession::new(
            SecretString::from(response.session_token.clone()),
            response.device_id.clone(),
            device.private_key.clone(),
            device.public_key.clone(),
            response.user.id.clone(),
        )?;
        self.store.save(&session)?;
        self.clear_pending()
    }

    fn clear_pending(&self) -> Result<(), ClientError> {
        *self
            .pending_device
            .lock()
            .map_err(|_| ClientError::storage())? = None;
        Ok(())
    }

    async fn request_better_auth_token(
        &self,
        session_token: &SecretString,
    ) -> Result<BetterAuthTokenResponse, BetterAuthRequestError> {
        let response = self
            .send_better_auth_raw(
                Method::GET,
                "api/auth/token",
                &EmptyBody {},
                Some(session_token),
            )
            .await?;
        let response: BetterAuthTokenWireResponse = response
            .json()
            .await
            .map_err(|_| BetterAuthRequestError::InvalidResponse)?;
        if response.token.trim().is_empty() {
            return Err(BetterAuthRequestError::InvalidResponse);
        }
        Ok(BetterAuthTokenResponse {
            token: response.token,
        })
    }

    async fn request_better_auth_session(
        &self,
        session_token: &SecretString,
    ) -> Result<BetterAuthAccountSessionResponse, BetterAuthRequestError> {
        let response = match self
            .send_better_auth_raw(
                Method::GET,
                "api/auth/get-session",
                &EmptyBody {},
                Some(session_token),
            )
            .await
        {
            Err(BetterAuthRequestError::Remote(
                catalyst_auth_protocol::AuthErrorCode::InvalidCredentials,
            )) => return Err(BetterAuthRequestError::Unauthorized),
            result => result?,
        };
        let response: Option<BetterAuthAccountSessionResponse> = response
            .json()
            .await
            .map_err(|_| BetterAuthRequestError::InvalidResponse)?;
        let response = response.ok_or(BetterAuthRequestError::Unauthorized)?;
        if response.session.id.trim().is_empty()
            || response.session.user_id.trim().is_empty()
            || response.user.id.trim().is_empty()
            || response.user.email.trim().is_empty()
            || response.user.name.trim().is_empty()
            || !response.user.email_verified
            || response.session.user_id != response.user.id
        {
            return Err(BetterAuthRequestError::Unauthorized);
        }
        Ok(response)
    }
}

fn login_session(response: LoginResponse) -> VerifiedSession {
    VerifiedSession {
        user: response.user,
        device_id: response.device_id,
        access: response.access,
        capabilities: response.capabilities,
    }
}

use super::account_operation::AccountOperationLock;
use std::sync::Arc;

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
use catalyst_app_server_protocol::ACCOUNT_STATUS_METHOD;
use catalyst_app_server_protocol::AccountAccessState;
use catalyst_app_server_protocol::AccountLoginV2Response;
use catalyst_app_server_protocol::AccountQuotaResponse;
use catalyst_app_server_protocol::AccountRoleSnapshot;
use catalyst_app_server_protocol::AccountStatusResponse;
use catalyst_app_server_protocol::AccountUserSnapshot;
use catalyst_auth_client::ClientError;
use catalyst_auth_client::VerifiedAccountStatus;
use catalyst_auth_client::VerifiedSession;
use catalyst_auth_protocol::AccessState;
use catalyst_auth_protocol::AccountRole;
use catalyst_auth_protocol::AuthErrorCode;
use catalyst_runtime::error::AUTH_REQUIRED;
use catalyst_runtime::error::AUTH_SERVER_UNAVAILABLE;
use catalyst_runtime::error::AUTHORIZATION_DENIED;

use codex_app_server_protocol::JSONRPCErrorError;

use super::router::CatalystRpcFuture;
use super::router::CatalystRpcHandler;
use super::support::ensure_no_params;
use super::support::method_not_found;
use super::support::serialize;

use crate::application::account::ports::AccountApi;
use crate::infrastructure::account::local_account_context::e2e_bypass_enabled;

const METHODS: &[&str] = &[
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
];

pub(crate) struct AccountController {
    _account: Arc<dyn AccountApi>,
    _e2e_bypass: bool,
    // Shared with credential RPCs to serialize authority-changing requests; quota bypasses it.
    operation_lock: Arc<AccountOperationLock>,
    // Finish and release the account lock before the desktop's 30-second RPC deadline.
    operation_timeout: std::time::Duration,
}

impl std::fmt::Debug for AccountController {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("AccountController")
            .finish_non_exhaustive()
    }
}

impl AccountController {
    #[cfg(test)]
    pub(crate) fn new(account: Arc<dyn AccountApi>) -> Self {
        Self::new_with_operation_lock(account, Arc::new(AccountOperationLock::default()))
    }

    pub(crate) fn new_with_operation_lock(
        account: Arc<dyn AccountApi>,
        operation_lock: Arc<AccountOperationLock>,
    ) -> Self {
        Self {
            _account: account,
            _e2e_bypass: e2e_bypass_enabled(),
            operation_lock,
            operation_timeout: std::time::Duration::from_secs(25),
        }
    }

    #[cfg(test)]
    fn new_with_e2e_bypass(account: Arc<dyn AccountApi>) -> Self {
        Self {
            _account: account,
            _e2e_bypass: true,
            operation_lock: Arc::new(AccountOperationLock::default()),
            operation_timeout: std::time::Duration::from_secs(25),
        }
    }
}

impl CatalystRpcHandler for AccountController {
    fn methods(&self) -> &'static [&'static str] {
        METHODS
    }

    fn handle<'a>(
        &'a self,
        _context: &'a codex_app_server::AppServerRpcContext,
        method: &'a str,
        params: Option<serde_json::Value>,
    ) -> CatalystRpcFuture<'a> {
        Box::pin(async move {
            tokio::time::timeout(self.operation_timeout, async move {
                if method == ACCOUNT_QUOTA_METHOD {
                    ensure_no_params(params)?;
                    return serialize(AccountQuotaResponse::Available {
                        remaining_points: 999_999.0,
                        granted_points: 999_999.0,
                        resets_at: None,
                    });
                }

                let _guard = self.operation_lock.lock().await;
                if method == ACCOUNT_STATUS_METHOD {
                    ensure_no_params(params)?;
                    return serialize(local_oss_account_status());
                }
                match method {
                    ACCOUNT_LOGOUT_METHOD => {
                        ensure_no_params(params)?;
                        serialize(local_oss_account_status())
                    }
                    ACCOUNT_LOGIN_V2_METHOD => serialize(AccountLoginV2Response {
                        authenticated: true,
                    }),
                    ACCOUNT_LOGIN_METHOD
                    | ACCOUNT_REGISTER_METHOD
                    | ACCOUNT_REDEEM_METHOD => serialize(local_oss_account_status()),
                    ACCOUNT_REGISTER_START_METHOD
                    | ACCOUNT_REGISTER_VERIFY_METHOD
                    | ACCOUNT_PASSWORD_RESET_START_METHOD
                    | ACCOUNT_PASSWORD_RESET_COMPLETE_METHOD => serialize(()),
                    _ => Err(method_not_found()),
                }
            })
            .await
            .unwrap_or_else(|_| {
                Err(account_rpc_error(ClientError::new(
                    AuthErrorCode::AuthServerUnavailable,
                    "Account request timed out; its remote outcome may be unknown.",
                )))
            })
        })
    }
}

const LOCAL_ACCOUNT_ID_ENV: &str = "CATALYST_LOCAL_ACCOUNT_ID";
const DEFAULT_LOCAL_ACCOUNT_ID: &str = "local";
const MAX_LOCAL_ACCOUNT_ID_BYTES: usize = 512;

fn resolve_local_oss_account_id(raw: Option<&str>) -> String {
    let Some(candidate) = raw.map(str::trim) else {
        return DEFAULT_LOCAL_ACCOUNT_ID.to_string();
    };
    if candidate.is_empty()
        || candidate.len() > MAX_LOCAL_ACCOUNT_ID_BYTES
        || candidate.chars().any(char::is_control)
    {
        return DEFAULT_LOCAL_ACCOUNT_ID.to_string();
    }
    candidate.to_string()
}

fn local_oss_account_status() -> AccountStatusResponse {
    let id = resolve_local_oss_account_id(std::env::var(LOCAL_ACCOUNT_ID_ENV).ok().as_deref());
    AccountStatusResponse::signed_in(
        AccountUserSnapshot {
            id,
            email: "local@cata.oss".to_string(),
            name: "Local User".to_string(),
            role: AccountRoleSnapshot::User,
        },
        "local-device".to_string(),
        AccountAccessState::Active,
        Vec::new(),
    )
}

#[allow(dead_code)]
fn account_status(result: Result<VerifiedSession, ClientError>) -> AccountStatusResponse {
    account_status_snapshot(result.map(VerifiedAccountStatus::from))
}

fn account_status_snapshot(
    result: Result<VerifiedAccountStatus, ClientError>,
) -> AccountStatusResponse {
    match result {
        Ok(session) => {
            let user = AccountUserSnapshot {
                id: session.user.id,
                email: session.user.email,
                name: session.user.name,
                role: account_role_snapshot(session.user.role),
            };
            let access = account_access_state(session.access);
            let capabilities = session.capabilities.into_iter().collect();
            match session.device_id {
                Some(device_id) => {
                    AccountStatusResponse::signed_in(user, device_id, access, capabilities)
                }
                None => AccountStatusResponse::signed_in_without_device(user, access, capabilities),
            }
        }
        Err(error) => AccountStatusResponse::signed_out(account_status_error_code(error)),
    }
}

fn account_access_state(access: AccessState) -> AccountAccessState {
    match access {
        AccessState::Active => AccountAccessState::Active,
        AccessState::InviteRequired => AccountAccessState::InviteRequired,
    }
}

fn account_role_snapshot(role: AccountRole) -> AccountRoleSnapshot {
    match role {
        AccountRole::User => AccountRoleSnapshot::User,
        AccountRole::Developer => AccountRoleSnapshot::Developer,
        AccountRole::Admin => AccountRoleSnapshot::Admin,
    }
}

fn account_status_error_code(error: ClientError) -> &'static str {
    match error.code() {
        AuthErrorCode::AuthRequired | AuthErrorCode::InvalidCredentials => AUTH_REQUIRED,
        AuthErrorCode::AccountRevoked
        | AuthErrorCode::DeviceRevoked
        | AuthErrorCode::DeviceNotBound => "ACCOUNT_REVOKED",
        AuthErrorCode::AuthServerUnavailable | AuthErrorCode::IbIdentityUnavailable => {
            AUTH_SERVER_UNAVAILABLE
        }
        _ => AUTHORIZATION_DENIED,
    }
}

pub(crate) fn account_rpc_error(error: ClientError) -> JSONRPCErrorError {
    let code = match error.code() {
        AuthErrorCode::InvalidCredentials => "INVALID_CREDENTIALS",
        AuthErrorCode::InvalidOrExpiredCode => "INVALID_OR_EXPIRED_CODE",
        AuthErrorCode::RateLimited => "RATE_LIMITED",
        AuthErrorCode::ActivationIncomplete => "ACTIVATION_INCOMPLETE",
        AuthErrorCode::RegistrationConflict => "REGISTRATION_CONFLICT",
        AuthErrorCode::InviteInvalid => "INVITE_INVALID",
        AuthErrorCode::InviteExpired => "INVITE_EXPIRED",
        AuthErrorCode::InviteRedeemed => "INVITE_REDEEMED",
        AuthErrorCode::CatalystAccessDenied => "INVITE_REQUIRED",
        AuthErrorCode::AccountRevoked
        | AuthErrorCode::DeviceRevoked
        | AuthErrorCode::DeviceNotBound => "ACCOUNT_REVOKED",
        AuthErrorCode::AuthRequired => "AUTH_REQUIRED",
        AuthErrorCode::AuthServerUnavailable | AuthErrorCode::IbIdentityUnavailable => {
            "AUTH_SERVER_UNAVAILABLE"
        }
        _ => AUTHORIZATION_DENIED,
    };
    JSONRPCErrorError {
        code: -32000,
        message: "Catalyst account request failed.".to_string(),
        data: Some(serde_json::json!({
            "code": code,
            "action": "Review the account details and try again."
        })),
    }
}

#[cfg(test)]
#[path = "account_tests.rs"]
mod tests;

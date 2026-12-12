//! Private Better Auth wire formats, fixed error codes and access-token claim decoding.
//! Decoding does not replace server authorization; endpoint and subject checks stay in the gateway.
use crate::ClientError;
use catalyst_auth_protocol::AccountRole;
use chrono::TimeZone;
use serde::{Deserialize, Serialize};
use std::fmt;

#[derive(Serialize)]
pub(super) struct BetterAuthLoginRequest {
    pub(super) email: String,
    pub(super) password: String,
}

impl fmt::Debug for BetterAuthLoginRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("BetterAuthLoginRequest")
            .field("email", &"[REDACTED]")
            .field("password", &"[REDACTED]")
            .finish()
    }
}

#[derive(Deserialize)]
pub(super) struct RegistrationStartResponse {
    pub(super) status: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RegistrationVerifyResponse {
    pub(super) status: String,
    pub(super) user: BetterAuthUserResponse,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct BetterAuthUserResponse {
    pub(super) id: String,
    pub(super) email: String,
    pub(super) name: String,
}

#[derive(Deserialize)]
pub(super) struct BetterAuthLoginResponse {
    pub(super) user: BetterAuthLoginUserResponse,
    #[serde(default)]
    pub(super) session_token: Option<String>,
    #[serde(default)]
    pub(super) token: Option<String>,
    #[serde(default)]
    pub(super) session: Option<BetterAuthSessionResponse>,
}

#[derive(Deserialize)]
pub(super) struct BetterAuthLoginUserResponse {
    pub(super) id: String,
}

#[derive(Deserialize)]
pub(super) struct BetterAuthSessionResponse {
    pub(super) token: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct BetterAuthTokenWireResponse {
    pub(super) token: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BetterAuthAccountSessionResponse {
    pub(super) session: BetterAuthAccountSession,
    pub(super) user: BetterAuthAccountUser,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BetterAuthAccountSession {
    pub(super) id: String,
    pub(super) user_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BetterAuthAccountUser {
    pub(super) id: String,
    pub(super) email: String,
    pub(super) name: String,
    pub(super) email_verified: bool,
    #[serde(default)]
    pub(super) role: Option<String>,
}

pub(super) struct BetterAuthTokenResponse {
    pub(super) token: String,
}

pub(super) enum BetterAuthRequestError {
    Unauthorized,
    Remote(catalyst_auth_protocol::AuthErrorCode),
    Unavailable,
    InvalidResponse,
}

impl BetterAuthRequestError {
    pub(super) fn into_client_error(self) -> ClientError {
        match self {
            Self::Unauthorized => ClientError::auth_required(),
            Self::Remote(code) => ClientError::remote(code),
            Self::Unavailable => ClientError::unavailable(),
            Self::InvalidResponse => ClientError::invalid_response(),
        }
    }
}

#[derive(Deserialize)]
pub(super) struct BetterAuthErrorResponse {
    pub(super) code: BetterAuthErrorCode,
}

#[derive(Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub(super) enum BetterAuthErrorCode {
    EmailNotVerified,
    InvalidEmailOrPassword,
    InvalidOrExpiredCode,
    RateLimited,
    ActivationIncomplete,
    RegistrationConflict,
    AccountRevoked,
    DeviceRevoked,
    AuthRequired,
}

impl From<BetterAuthErrorCode> for catalyst_auth_protocol::AuthErrorCode {
    fn from(code: BetterAuthErrorCode) -> Self {
        match code {
            BetterAuthErrorCode::EmailNotVerified => Self::ActivationIncomplete,
            BetterAuthErrorCode::InvalidEmailOrPassword => Self::InvalidCredentials,
            BetterAuthErrorCode::InvalidOrExpiredCode => Self::InvalidOrExpiredCode,
            BetterAuthErrorCode::RateLimited => Self::RateLimited,
            BetterAuthErrorCode::ActivationIncomplete => Self::ActivationIncomplete,
            BetterAuthErrorCode::RegistrationConflict => Self::RegistrationConflict,
            BetterAuthErrorCode::AccountRevoked => Self::AccountRevoked,
            BetterAuthErrorCode::DeviceRevoked => Self::DeviceRevoked,
            BetterAuthErrorCode::AuthRequired => Self::AuthRequired,
        }
    }
}

pub(super) fn better_auth_session_token(
    response: &reqwest::Response,
) -> Result<Option<String>, ClientError> {
    for header in ["set-auth-token", "authorization"] {
        if let Some(value) = response.headers().get(header) {
            let value = value
                .to_str()
                .map_err(|_| ClientError::invalid_response())?;
            let value = value.strip_prefix("Bearer ").unwrap_or(value).trim();
            if !value.is_empty() {
                return Ok(Some(value.to_string()));
            }
        }
    }
    Ok(None)
}

pub(super) struct AccessTokenClaims {
    pub(super) subject: String,
    pub(super) catalyst_user_id: String,
    pub(super) expires_at: chrono::DateTime<chrono::Utc>,
}

pub(super) fn access_token_claims(access_token: &str) -> Result<AccessTokenClaims, ClientError> {
    let mut segments = access_token.split('.');
    let header = segments.next().filter(|segment| !segment.is_empty());
    let payload = segments.next().filter(|segment| !segment.is_empty());
    let signature = segments.next().filter(|segment| !segment.is_empty());
    if header.is_none() || payload.is_none() || signature.is_none() || segments.next().is_some() {
        return Err(ClientError::invalid_response());
    }
    let payload = payload.expect("validated above");
    let payload = decode_base64url(payload).ok_or_else(ClientError::invalid_response)?;
    let claims: serde_json::Value =
        serde_json::from_slice(&payload).map_err(|_| ClientError::invalid_response())?;
    let subject = claims
        .get("sub")
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(str::to_string)
        .ok_or_else(ClientError::invalid_response)?;
    let catalyst_user_id = claims
        .get("catalyst_user_id")
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(str::to_string)
        .ok_or_else(ClientError::invalid_response)?;
    let expires_at = claims
        .get("exp")
        .and_then(serde_json::Value::as_i64)
        .and_then(|seconds| chrono::Utc.timestamp_opt(seconds, 0).single())
        .ok_or_else(ClientError::invalid_response)?;
    if expires_at <= chrono::Utc::now() {
        return Err(ClientError::invalid_response());
    }
    Ok(AccessTokenClaims {
        subject,
        catalyst_user_id,
        expires_at,
    })
}

pub(super) fn better_auth_account_role(role: Option<&str>) -> AccountRole {
    match role.map(str::trim) {
        Some("developer") => AccountRole::Developer,
        Some("admin") => AccountRole::Admin,
        // Better Auth's role extension is optional. Unknown values must never
        // grant elevated Catalyst privileges, so they safely project as user.
        _ => AccountRole::User,
    }
}

fn decode_base64url(input: &str) -> Option<Vec<u8>> {
    if input.is_empty() || input.len() % 4 == 1 {
        return None;
    }
    let mut output = Vec::with_capacity(input.len() * 3 / 4);
    let mut bits = 0_u32;
    let mut count = 0_u8;
    for byte in input.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return None,
        } as u32;
        bits = (bits << 6) | value;
        count += 6;
        while count >= 8 {
            count -= 8;
            output.push((bits >> count) as u8);
            bits &= (1 << count) - 1;
        }
    }
    if count > 0 && bits != 0 {
        return None;
    }
    Some(output)
}

#[cfg(test)]
mod tests {
    use super::super::VerifiedAccountStatus;
    use super::*;
    use catalyst_auth_protocol::{AccessState, UserSummary};
    use std::collections::BTreeSet;

    #[test]
    fn access_token_claims_rejects_invalid_compact_jwt_shapes() {
        for token in [
            "e30.eyJjYXRhbHlzdF91c2VyX2lkIjoidXNlciIsImV4cCI6MX0",
            "e30.eyJjYXRhbHlzdF91c2VyX2lkIjoidXNlciIsImV4cCI6MX0.x.extra",
            "e30.eyJjYXRhbHlzdF91c2VyX2lkIjoidXNlciIsImV4cCI6MX0.",
        ] {
            assert_eq!(
                access_token_claims(token).err().unwrap().code(),
                catalyst_auth_protocol::AuthErrorCode::AuthServerUnavailable
            );
        }
    }

    #[test]
    fn access_token_claims_rejects_invalid_and_noncanonical_base64url_payloads() {
        for token in ["e30.A.x", "e30.AB.x"] {
            assert_eq!(
                access_token_claims(token).err().unwrap().code(),
                catalyst_auth_protocol::AuthErrorCode::AuthServerUnavailable
            );
        }
        assert!(decode_base64url("A").is_none());
        assert!(decode_base64url("AB").is_none());
    }

    #[test]
    fn better_auth_debug_views_redact_credentials_and_identity() {
        let request = BetterAuthLoginRequest {
            email: "debug-email-marker@example.com".to_string(),
            password: "DEBUG-PASSWORD-MARKER".to_string(),
        };
        let status = VerifiedAccountStatus {
            user: UserSummary {
                id: "debug-user-id-marker".to_string(),
                email: "debug-status-email-marker@example.com".to_string(),
                name: "Debug Name Marker".to_string(),
                role: AccountRole::User,
                status: "active".to_string(),
            },
            device_id: Some("debug-device-marker".to_string()),
            access: AccessState::Active,
            capabilities: BTreeSet::from(["debug-capability-marker".to_string()]),
        };

        let debug = format!("{request:?}{status:?}");
        for sensitive in [
            "debug-email-marker@example.com",
            "DEBUG-PASSWORD-MARKER",
            "debug-user-id-marker",
            "debug-status-email-marker@example.com",
            "Debug Name Marker",
            "debug-device-marker",
            "debug-capability-marker",
        ] {
            assert!(!debug.contains(sensitive));
        }
    }
}

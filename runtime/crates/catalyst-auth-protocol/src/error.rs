use serde::Deserialize;
use serde::Serialize;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AuthErrorCode {
    InvalidRequest,
    InvalidCredentials,
    InvalidOrExpiredCode,
    RateLimited,
    ActivationIncomplete,
    AuthRequired,
    AuthServerUnavailable,
    IbIdentityUnavailable,
    CatalystAccessDenied,
    AccountRevoked,
    RegistrationConflict,
    InviteInvalid,
    InviteExpired,
    InviteRedeemed,
    DeviceKeyInvalid,
    DeviceNotBound,
    DeviceRevoked,
    CapabilityDenied,
    PointsExhausted,
    SkillReleaseMismatch,
    SkillKeyUnavailable,
    SkillBundleCorrupted,
    SkillResourceNotFound,
    SkillTempCleanupFailed,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ErrorResponse {
    pub ok: bool,
    pub code: AuthErrorCode,
    pub message: String,
}

impl ErrorResponse {
    pub fn new(code: AuthErrorCode, message: impl Into<String>) -> Self {
        Self {
            ok: false,
            code,
            message: message.into(),
        }
    }
}

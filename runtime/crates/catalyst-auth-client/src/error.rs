use catalyst_auth_protocol::AuthErrorCode;
use thiserror::Error;

#[derive(Clone, Debug, Error, Eq, PartialEq)]
#[error("{message}")]
pub struct ClientError {
    code: AuthErrorCode,
    message: &'static str,
}

impl ClientError {
    pub fn new(code: AuthErrorCode, message: &'static str) -> Self {
        Self { code, message }
    }

    pub fn code(&self) -> AuthErrorCode {
        self.code
    }

    pub fn message(&self) -> &'static str {
        self.message
    }

    pub(crate) fn storage() -> Self {
        Self::new(
            AuthErrorCode::AuthServerUnavailable,
            "Product authorization storage is unavailable.",
        )
    }

    pub(crate) fn invalid_session() -> Self {
        Self::new(
            AuthErrorCode::AuthRequired,
            "The stored product session is invalid.",
        )
    }

    pub(crate) fn invalid_base_url() -> Self {
        Self::new(
            AuthErrorCode::InvalidRequest,
            "The product authorization URL is invalid.",
        )
    }

    pub(crate) fn unavailable() -> Self {
        Self::new(
            AuthErrorCode::AuthServerUnavailable,
            "The product authorization service is unavailable.",
        )
    }

    pub(crate) fn invalid_response() -> Self {
        Self::new(
            AuthErrorCode::AuthServerUnavailable,
            "The product authorization response is invalid.",
        )
    }

    pub(crate) fn auth_required() -> Self {
        Self::new(AuthErrorCode::AuthRequired, "Product login is required.")
    }

    pub(crate) fn remote(code: AuthErrorCode) -> Self {
        let message = match code {
            AuthErrorCode::InvalidCredentials => "The email or password is invalid.",
            AuthErrorCode::InvalidOrExpiredCode => "The verification code is invalid or expired.",
            AuthErrorCode::RateLimited => "Too many requests. Try again later.",
            AuthErrorCode::ActivationIncomplete => {
                "Account activation is incomplete. Try again later."
            }
            AuthErrorCode::AuthRequired => "Product login is required.",
            AuthErrorCode::CatalystAccessDenied => "Catalyst access requires an invitation.",
            AuthErrorCode::AccountRevoked => "Catalyst access is revoked.",
            AuthErrorCode::RegistrationConflict => "The account already exists.",
            AuthErrorCode::InviteInvalid => "The invitation is invalid.",
            AuthErrorCode::InviteExpired => "The invitation has expired.",
            AuthErrorCode::InviteRedeemed => "The invitation has already been used.",
            AuthErrorCode::DeviceKeyInvalid => "The device key is invalid.",
            AuthErrorCode::DeviceNotBound => "This session is not bound to the device.",
            AuthErrorCode::DeviceRevoked => "The device is revoked.",
            AuthErrorCode::CapabilityDenied => "The required capability is unavailable.",
            AuthErrorCode::PointsExhausted => "The points balance is exhausted.",
            AuthErrorCode::SkillReleaseMismatch => "The private Skill release does not match.",
            AuthErrorCode::SkillKeyUnavailable => "The private Skill key is unavailable.",
            AuthErrorCode::InvalidRequest => "The product authorization request is invalid.",
            AuthErrorCode::AuthServerUnavailable | AuthErrorCode::IbIdentityUnavailable => {
                "The product authorization service is unavailable."
            }
            AuthErrorCode::SkillBundleCorrupted
            | AuthErrorCode::SkillResourceNotFound
            | AuthErrorCode::SkillTempCleanupFailed => "The private Skill is unavailable.",
        };
        Self::new(code, message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registration_conflict_has_a_stable_sanitized_message() {
        let error = ClientError::remote(AuthErrorCode::RegistrationConflict);

        assert_eq!(error.code(), AuthErrorCode::RegistrationConflict);
        assert_eq!(error.message(), "The account already exists.");
    }

    #[test]
    fn points_exhausted_has_a_stable_actionable_message() {
        let error = ClientError::remote(AuthErrorCode::PointsExhausted);

        assert_eq!(error.code(), AuthErrorCode::PointsExhausted);
        assert_eq!(error.message(), "The points balance is exhausted.");
    }
}

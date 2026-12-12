use std::collections::BTreeSet;
use std::fmt;

use serde::Deserialize;
use serde::Serialize;

const REDACTED: &str = "[REDACTED]";

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthAuthority {
    Legacy,
    BetterAuth,
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RegistrationStartRequest {
    pub name: String,
    pub email: String,
    pub password: String,
}

impl fmt::Debug for RegistrationStartRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RegistrationStartRequest")
            .field("name", &self.name)
            .field("email", &self.email)
            .field("password", &REDACTED)
            .finish()
    }
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RegistrationVerifyRequest {
    pub email: String,
    pub otp: String,
}

impl fmt::Debug for RegistrationVerifyRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RegistrationVerifyRequest")
            .field("email", &self.email)
            .field("otp", &REDACTED)
            .finish()
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PasswordResetStartRequest {
    pub email: String,
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PasswordResetCompleteRequest {
    pub email: String,
    pub otp: String,
    pub password: String,
}

impl fmt::Debug for PasswordResetCompleteRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PasswordResetCompleteRequest")
            .field("email", &self.email)
            .field("otp", &REDACTED)
            .field("password", &REDACTED)
            .finish()
    }
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct LoginRequest {
    pub email: String,
    pub password: String,
    pub device_public_key: String,
    pub device_label: String,
}

impl fmt::Debug for LoginRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("LoginRequest")
            .field("email", &self.email)
            .field("password", &REDACTED)
            .field("device_public_key", &self.device_public_key)
            .field("device_label", &self.device_label)
            .finish()
    }
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RegisterRequest {
    pub attempt_id: String,
    pub invite_code: String,
    pub email: String,
    pub password: String,
    pub name: String,
    pub device_public_key: String,
    pub device_label: String,
}

impl fmt::Debug for RegisterRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RegisterRequest")
            .field("attempt_id", &self.attempt_id)
            .field("invite_code", &REDACTED)
            .field("email", &self.email)
            .field("password", &REDACTED)
            .field("name", &self.name)
            .field("device_public_key", &self.device_public_key)
            .field("device_label", &self.device_label)
            .finish()
    }
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RedeemRequest {
    pub invite_code: String,
}

impl fmt::Debug for RedeemRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RedeemRequest")
            .field("invite_code", &REDACTED)
            .finish()
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AccessState {
    Active,
    InviteRequired,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountRole {
    User,
    Developer,
    Admin,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct UserSummary {
    pub id: String,
    pub email: String,
    pub name: String,
    pub role: AccountRole,
    pub status: String,
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct LoginResponse {
    pub ok: bool,
    pub session_token: String,
    pub user: UserSummary,
    pub device_id: String,
    pub access: AccessState,
    pub capabilities: BTreeSet<String>,
}

impl fmt::Debug for LoginResponse {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("LoginResponse")
            .field("ok", &self.ok)
            .field("session_token", &REDACTED)
            .field("user", &self.user)
            .field("device_id", &self.device_id)
            .field("access", &self.access)
            .field("capabilities", &self.capabilities)
            .finish()
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RedeemResponse {
    pub ok: bool,
    pub access: AccessState,
    pub capabilities: BTreeSet<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct VerifyRequest {
    pub device_id: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct VerifyResponse {
    pub ok: bool,
    pub user: UserSummary,
    pub device_id: String,
    pub access: AccessState,
    pub capabilities: BTreeSet<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CapabilitiesResponse {
    pub ok: bool,
    pub capabilities: BTreeSet<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ManagedCredentialsRequest {
    pub device_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_set_version: Option<u32>,
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ManagedCredentialEntry {
    pub provider_id: String,
    pub value: String,
}

impl std::fmt::Debug for ManagedCredentialEntry {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ManagedCredentialEntry")
            .field("provider_id", &self.provider_id)
            .field("value", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ManagedCredentialsResponse {
    pub ok: bool,
    pub credentials: Vec<ManagedCredentialEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_set_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_seconds: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct QuotaBalance {
    pub remaining_points: f64,
    pub granted_points: f64,
    pub resets_at: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct QuotaResponse {
    pub ok: bool,
    pub quota: QuotaBalance,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceStatus {
    Active,
    Revoked,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceSummary {
    pub device_id: String,
    pub label: String,
    pub status: DeviceStatus,
    pub created_at: String,
    pub last_verified_at: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DevicesResponse {
    pub ok: bool,
    pub devices: Vec<DeviceSummary>,
}

/// How a client wants its data key delivered.
///
/// Absent means the retired device-sealed envelope, which is what every client
/// built before bundle format 4 expects. Those clients also reject unknown
/// response fields, so the server has to answer in exactly the shape the request
/// asked for; this field is the discriminator.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SkillKeyDelivery {
    #[default]
    DataKey,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SkillKeyRequest {
    pub device_id: String,
    pub skill_id: String,
    pub version: String,
    pub ciphertext_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery: Option<SkillKeyDelivery>,
}

/// Response for `delivery: "data-key"`: the data key itself, protected by the
/// authenticated TLS channel rather than a second layer of public-key crypto.
#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SkillDataKeyResponse {
    pub ok: bool,
    pub device_id: String,
    pub skill_id: String,
    pub version: String,
    pub ciphertext_sha256: String,
    pub required_capability: String,
    /// base64url (unpadded) encoding of the 32-byte data key.
    pub data_key: String,
}

impl fmt::Debug for SkillDataKeyResponse {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SkillDataKeyResponse")
            .field("ok", &self.ok)
            .field("device_id", &self.device_id)
            .field("skill_id", &self.skill_id)
            .field("version", &self.version)
            .field("ciphertext_sha256", &self.ciphertext_sha256)
            .field("required_capability", &self.required_capability)
            .field("data_key", &REDACTED)
            .finish()
    }
}

/// Response for a request with no `delivery`: the legacy device-sealed envelope.
/// Retires once every deployed client sends `delivery`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SkillKeyResponse {
    pub ok: bool,
    pub suite: String,
    pub key_id: String,
    pub device_id: String,
    pub skill_id: String,
    pub version: String,
    pub ciphertext_sha256: String,
    pub required_capability: String,
    pub encapsulated_key: String,
    pub ciphertext: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SuccessResponse {
    pub ok: bool,
}

impl SuccessResponse {
    pub fn ok() -> Self {
        Self { ok: true }
    }
}

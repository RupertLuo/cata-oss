use std::fmt;

use schemars::JsonSchema;
use serde::Deserialize;
use serde::Serialize;
use ts_rs::TS;

pub const PRIVATE_PROTOCOL_VERSION: u32 = 43;
pub const MINIMUM_SKILL_PRIVATE_PROTOCOL_VERSION: u32 = 40;

const REDACTED: &str = "[REDACTED]";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct TemplateCompileParams {
    pub account_id: String,
    pub version: String,
    pub source: String,
    pub output: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct TemplateCompileResponse {
    pub compiled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum DesktopPlatform {
    Windows,
    Macos,
    Linux,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum DesktopArchitecture {
    X64,
    Arm64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct DesktopHandshakeRequest {
    pub desktop_version: String,
    pub protocol_version: u32,
    pub platform: DesktopPlatform,
    pub arch: DesktopArchitecture,
    pub capabilities: Vec<String>,
    pub schema_digest: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct DesktopHandshakeResponse {
    pub app_server_version: String,
    pub codex_revision: String,
    pub minimum_protocol_version: u32,
    pub maximum_protocol_version: u32,
    pub capabilities: Vec<String>,
    pub schema_digest: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum AccountAccessState {
    Active,
    InviteRequired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum AccountRoleSnapshot {
    User,
    Developer,
    Admin,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct AccountUserSnapshot {
    pub id: String,
    pub email: String,
    pub name: String,
    pub role: AccountRoleSnapshot,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct AccountStatusResponse {
    pub authenticated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub user: Option<AccountUserSnapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub access: Option<AccountAccessState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub capabilities: Option<Vec<String>>,
}

impl AccountStatusResponse {
    pub fn signed_out(code: impl Into<String>) -> Self {
        Self {
            authenticated: false,
            code: Some(code.into()),
            user: None,
            device_id: None,
            access: None,
            capabilities: None,
        }
    }

    pub fn signed_in(
        user: AccountUserSnapshot,
        device_id: String,
        access: AccountAccessState,
        capabilities: Vec<String>,
    ) -> Self {
        Self {
            authenticated: true,
            code: None,
            user: Some(user),
            device_id: Some(device_id),
            access: Some(access),
            capabilities: Some(capabilities),
        }
    }

    pub fn signed_in_without_device(
        user: AccountUserSnapshot,
        access: AccountAccessState,
        capabilities: Vec<String>,
    ) -> Self {
        Self {
            authenticated: true,
            code: None,
            user: Some(user),
            device_id: None,
            access: Some(access),
            capabilities: Some(capabilities),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "status", rename_all = "camelCase")]
#[ts(tag = "status", rename_all = "camelCase")]
pub enum AccountQuotaResponse {
    Available {
        #[serde(rename = "remainingPoints")]
        #[ts(rename = "remainingPoints")]
        remaining_points: f64,
        #[serde(rename = "grantedPoints")]
        #[ts(rename = "grantedPoints")]
        granted_points: f64,
        #[serde(rename = "resetsAt")]
        #[ts(rename = "resetsAt")]
        resets_at: Option<i64>,
    },
    Unavailable,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct AccountLoginParams {
    pub email: String,
    pub password: String,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct AccountRegisterParams {
    pub name: String,
    pub email: String,
    pub password: String,
    pub invite_code: String,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct AccountRedeemParams {
    pub invite_code: String,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct AccountRegisterStartParams {
    pub name: String,
    pub email: String,
    pub password: String,
}

impl fmt::Debug for AccountRegisterStartParams {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountRegisterStartParams")
            .field("name", &REDACTED)
            .field("email", &REDACTED)
            .field("password", &REDACTED)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct AccountRegisterVerifyParams {
    pub email: String,
    pub otp: String,
}

impl fmt::Debug for AccountRegisterVerifyParams {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountRegisterVerifyParams")
            .field("email", &REDACTED)
            .field("otp", &REDACTED)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct AccountPasswordResetStartParams {
    pub email: String,
}

impl fmt::Debug for AccountPasswordResetStartParams {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountPasswordResetStartParams")
            .field("email", &REDACTED)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct AccountPasswordResetCompleteParams {
    pub email: String,
    pub otp: String,
    pub password: String,
}

impl fmt::Debug for AccountPasswordResetCompleteParams {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountPasswordResetCompleteParams")
            .field("email", &REDACTED)
            .field("otp", &REDACTED)
            .field("password", &REDACTED)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct AccountLoginV2Params {
    pub email: String,
    pub password: String,
}

impl fmt::Debug for AccountLoginV2Params {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountLoginV2Params")
            .field("email", &REDACTED)
            .field("password", &REDACTED)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct AccountLoginV2Response {
    pub authenticated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum CredentialStatus {
    Missing,
    Verified,
    Unverified,
    Managed,
    EnvironmentOverride,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum CredentialGroup {
    ModelProviders,
    SearchServices,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum DocumentRuntimeReadinessSnapshot {
    Ready,
    Missing,
    Invalid,
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "status", rename_all = "camelCase")]
#[ts(tag = "status", rename_all = "camelCase")]
pub enum PrivateSkillReadinessSnapshot {
    Ready {
        #[serde(rename = "releaseId")]
        #[ts(rename = "releaseId")]
        release_id: String,
        #[serde(rename = "releaseSequence")]
        #[ts(rename = "releaseSequence")]
        release_sequence: u64,
    },
    Missing,
    Invalid,
    Incompatible,
    RollbackRejected,
    AuthorizationUnavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeCapabilities {
    pub provider_registry: bool,
    pub credential_management: bool,
    pub tavily_web_run: bool,
    pub document_runtime: DocumentRuntimeReadinessSnapshot,
    pub private_skills: PrivateSkillReadinessSnapshot,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeReadResponse {
    pub product: String,
    pub version: String,
    pub private_protocol_version: u32,
    pub capabilities: RuntimeCapabilities,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub id: String,
    pub display_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct ModelProvider {
    pub id: String,
    pub display_name: String,
    pub selectable: bool,
    pub credential_status: CredentialStatus,
    pub models: Vec<Model>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct SearchService {
    pub id: String,
    pub display_name: String,
    pub credential_status: CredentialStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderListResponse {
    pub default_model: String,
    pub model_providers: Vec<ModelProvider>,
    pub search_services: Vec<SearchService>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct CredentialEntry {
    pub provider_id: String,
    pub display_name: String,
    pub group: CredentialGroup,
    pub environment_variable: String,
    pub status: CredentialStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default_base_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct CredentialListResponse {
    pub credentials: Vec<CredentialEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct CredentialProviderParams {
    pub provider_id: String,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct CredentialStoreParams {
    pub provider_id: String,
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub base_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "status", rename_all = "camelCase")]
#[ts(tag = "status", rename_all = "camelCase")]
pub enum CredentialMutationResponse {
    Verified,
    SavedUnverified { warning: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct CredentialDeleteResponse {
    pub deleted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct CatalystRpcErrorData {
    pub code: String,
    pub action: Option<String>,
    /// Present only when execution may have happened without a confirmed result.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub outcome: Option<OperationOutcome>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub enum OperationOutcome {
    Unknown,
}

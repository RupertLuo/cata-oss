use std::fmt;

use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};

use crate::{ApprovalPolicyResource, SandboxModeResource};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ThemeResource {
    Professional,
    Warm,
    Clear,
    Night,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum UiLanguageResource {
    #[serde(rename = "zh-CN")]
    ZhCn,
    #[serde(rename = "en-US")]
    EnUs,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AppearanceSettingsResource {
    pub theme: ThemeResource,
    pub language: UiLanguageResource,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PrivacySettingsResource {
    pub show_reasoning: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PermissionSettingsResource {
    pub approval_policy: ApprovalPolicyResource,
    pub sandbox: SandboxModeResource,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SettingsResource {
    pub revision: u64,
    pub appearance: AppearanceSettingsResource,
    pub privacy: PrivacySettingsResource,
    pub permissions: PermissionSettingsResource,
}

impl Default for SettingsResource {
    fn default() -> Self {
        Self {
            revision: 1,
            appearance: AppearanceSettingsResource {
                theme: ThemeResource::Professional,
                language: UiLanguageResource::ZhCn,
            },
            privacy: PrivacySettingsResource {
                show_reasoning: true,
            },
            permissions: PermissionSettingsResource {
                approval_policy: ApprovalPolicyResource::Never,
                sandbox: SandboxModeResource::DangerFullAccess,
            },
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SettingsUpdateRequest {
    pub expected_revision: u64,
    pub appearance: AppearanceSettingsResource,
    pub privacy: PrivacySettingsResource,
    pub permissions: PermissionSettingsResource,
    #[serde(default)]
    pub confirm_dangerous_access: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeCheckResource {
    pub id: &'static str,
    pub status: &'static str,
    pub code: &'static str,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeDiagnosticResource {
    /// Agent Runtime implementation ID. This identifies the selected adapter, not the abstraction.
    pub runtime: String,
    pub api_version: &'static str,
    pub private_protocol_version: u32,
    pub product_state: &'static str,
    pub platform: &'static str,
    pub architecture: &'static str,
    pub checks: Vec<RuntimeCheckResource>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SettingsPortErrorKind {
    InvalidStorage,
    Unavailable,
    RevisionConflict,
    DangerousAccessConfirmationRequired,
}

#[derive(Clone, Copy, Eq, PartialEq)]
pub struct SettingsPortError {
    kind: SettingsPortErrorKind,
}

impl SettingsPortError {
    pub const fn invalid_storage() -> Self {
        Self {
            kind: SettingsPortErrorKind::InvalidStorage,
        }
    }

    pub const fn unavailable() -> Self {
        Self {
            kind: SettingsPortErrorKind::Unavailable,
        }
    }

    pub const fn revision_conflict() -> Self {
        Self {
            kind: SettingsPortErrorKind::RevisionConflict,
        }
    }

    pub const fn dangerous_access_confirmation_required() -> Self {
        Self {
            kind: SettingsPortErrorKind::DangerousAccessConfirmationRequired,
        }
    }

    pub const fn code(self) -> &'static str {
        match self.kind {
            SettingsPortErrorKind::InvalidStorage => "settings_storage_invalid",
            SettingsPortErrorKind::Unavailable => "settings_unavailable",
            SettingsPortErrorKind::RevisionConflict => "settings_revision_conflict",
            SettingsPortErrorKind::DangerousAccessConfirmationRequired => {
                "dangerous_access_confirmation_required"
            }
        }
    }

    pub const fn status(self) -> u16 {
        match self.kind {
            SettingsPortErrorKind::InvalidStorage => 500,
            SettingsPortErrorKind::Unavailable => 503,
            SettingsPortErrorKind::RevisionConflict => 409,
            SettingsPortErrorKind::DangerousAccessConfirmationRequired => 400,
        }
    }

    pub const fn message(self) -> &'static str {
        match self.kind {
            SettingsPortErrorKind::InvalidStorage => "Catalyst settings storage is invalid.",
            SettingsPortErrorKind::Unavailable => "Catalyst settings are unavailable.",
            SettingsPortErrorKind::RevisionConflict => {
                "Catalyst settings changed; refresh and retry."
            }
            SettingsPortErrorKind::DangerousAccessConfirmationRequired => {
                "Full access requires explicit confirmation."
            }
        }
    }

    pub const fn action(self) -> &'static str {
        match self.kind {
            SettingsPortErrorKind::InvalidStorage => {
                "Repair or reset the settings file, then restart Catalyst."
            }
            SettingsPortErrorKind::Unavailable => "Restart Catalyst Workbench.",
            SettingsPortErrorKind::RevisionConflict => "Reload settings and reapply the change.",
            SettingsPortErrorKind::DangerousAccessConfirmationRequired => {
                "Confirm full access before saving."
            }
        }
    }
}

impl fmt::Debug for SettingsPortError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SettingsPortError")
            .field("code", &self.code())
            .finish()
    }
}

impl fmt::Display for SettingsPortError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.message())
    }
}

impl std::error::Error for SettingsPortError {}

pub type SettingsPortFuture<'a, T> = BoxFuture<'a, Result<T, SettingsPortError>>;

pub trait SettingsPort: Send + Sync {
    fn read(&self) -> SettingsPortFuture<'_, SettingsResource>;
    fn update(&self, request: SettingsUpdateRequest) -> SettingsPortFuture<'_, SettingsResource>;
}

use std::fmt;

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CredentialStatus {
    Missing,
    Verified,
    Unverified,
    Managed,
    EnvironmentOverride,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CredentialGroup {
    ModelProviders,
    SearchServices,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ModelSnapshot {
    pub id: String,
    pub display_name: String,
    #[serde(default)]
    pub supported_reasoning_efforts: Vec<String>,
    #[serde(default)]
    pub default_reasoning_effort: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ModelProviderSnapshot {
    pub id: String,
    pub display_name: String,
    pub selectable: bool,
    pub credential_status: CredentialStatus,
    pub models: Vec<ModelSnapshot>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SearchServiceSnapshot {
    pub id: String,
    pub display_name: String,
    pub credential_status: CredentialStatus,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ProviderListResponse {
    pub default_model: String,
    pub model_providers: Vec<ModelProviderSnapshot>,
    pub search_services: Vec<SearchServiceSnapshot>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct CredentialEntrySnapshot {
    pub provider_id: String,
    pub display_name: String,
    pub group: CredentialGroup,
    pub environment_variable: String,
    pub status: CredentialStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_base_url: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct CredentialListResponse {
    pub credentials: Vec<CredentialEntrySnapshot>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialProviderParams {
    provider_id: String,
}

impl CredentialProviderParams {
    pub fn new(provider_id: impl Into<String>) -> Self {
        Self {
            provider_id: provider_id.into(),
        }
    }

    pub fn into_provider_id(self) -> String {
        self.provider_id
    }
}

#[derive(Clone, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialStoreParams {
    provider_id: String,
    value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base_url: Option<String>,
}

impl CredentialStoreParams {
    pub fn new(provider_id: impl Into<String>, value: impl Into<String>) -> Self {
        Self {
            provider_id: provider_id.into(),
            value: value.into(),
            base_url: None,
        }
    }

    pub fn with_base_url(mut self, base_url: Option<String>) -> Self {
        self.base_url = base_url;
        self
    }

    pub fn into_parts(self) -> (String, String) {
        (self.provider_id, self.value)
    }
}

impl fmt::Debug for CredentialStoreParams {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("CredentialStoreParams")
            .field("provider_id", &self.provider_id)
            .field("value", &"[REDACTED]")
            .field("base_url", &self.base_url)
            .finish()
    }
}

#[derive(Clone, Eq, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum CredentialMutationResponse {
    Verified,
    SavedUnverified { warning: String },
}

impl<'de> Deserialize<'de> for CredentialMutationResponse {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields, tag = "status", rename_all = "camelCase")]
        enum WireResponse {
            Verified {},
            SavedUnverified { warning: String },
        }

        match WireResponse::deserialize(deserializer)? {
            WireResponse::Verified {} => Ok(Self::Verified),
            WireResponse::SavedUnverified { warning } => Ok(Self::SavedUnverified { warning }),
        }
    }
}

impl fmt::Debug for CredentialMutationResponse {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Verified => formatter.write_str("Verified"),
            Self::SavedUnverified { .. } => formatter
                .debug_struct("SavedUnverified")
                .field("warning", &"[REDACTED]")
                .finish(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct CredentialDeleteResponse {
    pub deleted: bool,
}

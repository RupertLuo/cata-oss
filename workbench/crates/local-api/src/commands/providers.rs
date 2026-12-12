use std::fmt;

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CredentialStatusResource {
    Missing,
    Verified,
    Unverified,
    Managed,
    EnvironmentOverride,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CredentialGroupResource {
    ModelProviders,
    SearchServices,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelResource {
    pub id: String,
    pub display_name: String,
    pub supported_reasoning_efforts: Vec<String>,
    pub default_reasoning_effort: Option<String>,
    /// The model exists and is billable, but a feature owns it — it must not appear
    /// in the ordinary model picker. Kept in the catalog rather than hidden from it
    /// so the model gate still admits the feature and usage still resolves to a
    /// known provider.
    pub reserved: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelProviderResource {
    pub id: String,
    pub display_name: String,
    pub selectable: bool,
    pub credential_status: CredentialStatusResource,
    pub models: Vec<ModelResource>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchServiceResource {
    pub id: String,
    pub display_name: String,
    pub credential_status: CredentialStatusResource,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCatalogResource {
    pub default_model: String,
    pub model_providers: Vec<ModelProviderResource>,
    pub search_services: Vec<SearchServiceResource>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialEntryResource {
    pub provider_id: String,
    pub display_name: String,
    pub group: CredentialGroupResource,
    pub environment_variable: String,
    pub status: CredentialStatusResource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_base_url: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialListResource {
    pub data: Vec<CredentialEntryResource>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct CredentialStoreRequest {
    value: String,
    #[serde(default)]
    base_url: Option<String>,
}

impl CredentialStoreRequest {
    pub(crate) fn is_valid(&self) -> bool {
        let value_ok = !self.value.trim().is_empty() && self.value.len() <= 16_384;
        let base_url_ok = match self.base_url.as_deref().map(str::trim) {
            None | Some("") => true,
            Some(url) => {
                url.len() <= 2048
                    && (url.starts_with("https://") || url.starts_with("http://"))
                    && !url.chars().any(char::is_whitespace)
            }
        };
        value_ok && base_url_ok
    }

    pub fn into_value(self) -> String {
        self.value
    }

    pub fn into_parts(self) -> (String, Option<String>) {
        let base_url = self
            .base_url
            .map(|url| url.trim().trim_end_matches('/').to_string())
            .filter(|url| !url.is_empty());
        (self.value, base_url)
    }
}

impl fmt::Debug for CredentialStoreRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("CredentialStoreRequest")
            .field("value", &"[REDACTED]")
            .field("base_url", &self.base_url)
            .finish()
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum CredentialMutationResource {
    Verified,
    SavedUnverified { warning: String },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialDeleteResource {
    pub deleted: bool,
}

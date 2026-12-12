use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum PluginTrustSnapshot {
    BuiltIn,
    Reviewed,
    ThirdParty,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct PluginCapabilityRootSnapshot {
    pub id: String,
    pub display_name: String,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct PluginCatalogEntrySnapshot {
    pub id: String,
    pub version: Option<String>,
    pub available_version: Option<String>,
    pub update_available: bool,
    pub display_name: String,
    pub description: Option<String>,
    pub trust: PluginTrustSnapshot,
    pub installed: bool,
    pub enabled: bool,
    pub permissions: Vec<String>,
    pub capability_roots: Vec<PluginCapabilityRootSnapshot>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct PluginCatalogListParams {
    #[serde(default)]
    pub refresh: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct PluginCatalogListResponse {
    pub plugins: Vec<PluginCatalogEntrySnapshot>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum PluginGrantScopeSnapshot {
    TurnOnly,
    ThreadDefault,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct PluginGrantSnapshot {
    pub plugin_id: String,
    pub version: String,
    pub capability_root_id: String,
    pub scope: PluginGrantScopeSnapshot,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct ThreadPluginGrantsReadParams {
    pub thread_id: String,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct ThreadPluginGrantsUpdateParams {
    pub thread_id: String,
    pub expected_revision: i64,
    pub grants: Vec<PluginGrantSnapshot>,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct ThreadPluginGrantsSnapshotResponse {
    pub thread_id: String,
    pub revision: i64,
    pub grants: Vec<PluginGrantSnapshot>,
}

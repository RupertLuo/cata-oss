use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::SkillReferenceSnapshot;

#[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum CapabilityPackageKindSnapshot {
    Skill,
    InternalSkill,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum CapabilityDeliverySnapshot {
    PublicBundled,
    PrivateEncrypted,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum CapabilityExposureSnapshot {
    /// Offered to the user in the picker.
    User,
    Internal,
    /// Carried so the product surface that owns it can resolve and prewarm it by id, but offered
    /// to nobody: clients must leave it out of any list a user chooses from.
    Reserved,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum CapabilityInvocationPolicySnapshot {
    Implicit,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct CapabilityMetadataSnapshot {
    pub display_name: String,
    pub description: String,
    pub short_description: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct CapabilityPackageSnapshot {
    pub id: String,
    pub version: String,
    pub kind: CapabilityPackageKindSnapshot,
    pub delivery: CapabilityDeliverySnapshot,
    pub origin: String,
    pub exposure: CapabilityExposureSnapshot,
    pub metadata: CapabilityMetadataSnapshot,
    pub invocation_policy: CapabilityInvocationPolicySnapshot,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct CapabilityCatalogListResponse {
    pub packages: Vec<CapabilityPackageSnapshot>,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct CapabilityPrewarmParams {
    pub releases: Vec<SkillReferenceSnapshot>,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct CapabilityPrewarmResponse {
    pub ready: Vec<SkillReferenceSnapshot>,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct ThreadSkillDefaultsReadParams {
    pub thread_id: String,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct ThreadSkillDefaultsUpdateParams {
    pub thread_id: String,
    pub expected_revision: i64,
    pub skills: Vec<SkillReferenceSnapshot>,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct ThreadSkillDefaultsSnapshotResponse {
    pub thread_id: String,
    pub revision: i64,
    pub skills: Vec<SkillReferenceSnapshot>,
}

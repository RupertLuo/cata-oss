use std::fmt;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct SkillReferenceSnapshot {
    pub id: String,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct ExternalCapabilitySnapshot {
    pub plugin_id: String,
    pub version: String,
    pub capability_root_id: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum TurnAttachmentKindSnapshot {
    File,
    Image,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum TurnAttachmentEntryKindSnapshot {
    #[default]
    File,
    Directory,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct TurnAttachmentSnapshot {
    pub name: String,
    pub path: String,
    pub kind: TurnAttachmentKindSnapshot,
    #[serde(default, skip_serializing_if = "is_default_entry_kind")]
    pub entry_kind: TurnAttachmentEntryKindSnapshot,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<TurnAttachmentSnapshot>,
}

fn is_default_entry_kind(value: &TurnAttachmentEntryKindSnapshot) -> bool {
    *value == TurnAttachmentEntryKindSnapshot::File
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct CatalystTurnStartParams {
    pub client_request_id: String,
    pub thread_id: String,
    pub placement_revision: i32,
    pub prompt: String,
    #[serde(default)]
    pub attachments: Vec<TurnAttachmentSnapshot>,
    #[serde(default)]
    pub explicit_skills: Vec<SkillReferenceSnapshot>,
    pub external_capabilities: Vec<ExternalCapabilitySnapshot>,
}

impl fmt::Debug for CatalystTurnStartParams {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("CatalystTurnStartParams")
            .field("client_request_id", &self.client_request_id)
            .field("thread_id", &self.thread_id)
            .field("placement_revision", &self.placement_revision)
            .field("prompt", &"[REDACTED]")
            .field("attachment_count", &self.attachments.len())
            .field("explicit_skill_count", &self.explicit_skills.len())
            .field(
                "external_capability_count",
                &self.external_capabilities.len(),
            )
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct CatalystTurnStartResponse {
    pub client_request_id: String,
    pub thread_id: String,
    pub turn_id: String,
    pub presentation: TurnPresentationSnapshot,
    pub input: TurnInputSnapshot,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct TurnInputSnapshot {
    pub client_request_id: String,
    pub thread_id: String,
    pub turn_id: String,
    pub attachments: Vec<TurnAttachmentSnapshot>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct TurnInputsListParams {
    pub thread_id: String,
    pub turn_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct TurnInputsListResponse {
    pub inputs: Vec<TurnInputSnapshot>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", tag = "type")]
#[ts(rename_all = "camelCase", tag = "type")]
pub enum TurnPresentationProfileSnapshot {
    Default,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum TurnPresentationSkillSourceSnapshot {
    Explicit,
    QuickStart,
    Legacy,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct TurnPresentationVisibleSkillSnapshot {
    pub id: String,
    pub version: String,
    pub display_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct TurnPresentationSelectedSkillSnapshot {
    pub id: String,
    pub version: String,
    pub display_name: String,
    pub source: TurnPresentationSkillSourceSnapshot,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct TurnPresentationSnapshot {
    pub turn_id: String,
    pub profile: TurnPresentationProfileSnapshot,
    pub visible_skills: Vec<TurnPresentationVisibleSkillSnapshot>,
    pub selected_skills: Vec<TurnPresentationSelectedSkillSnapshot>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct TurnPresentationsListParams {
    pub thread_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct TurnPresentationsListResponse {
    pub presentations: Vec<TurnPresentationSnapshot>,
}

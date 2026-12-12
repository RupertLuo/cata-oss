use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::CatalystTurnStartResponse;

#[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum QuickStartInputKindSnapshot {
    Text,
    LongText,
    Select,
    YearRange,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct QuickStartInputOptionSnapshot {
    pub value: String,
    pub label: String,
    pub description: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct QuickStartInputFieldSnapshot {
    pub id: String,
    pub label: String,
    pub kind: QuickStartInputKindSnapshot,
    pub required: bool,
    pub placeholder: Option<String>,
    pub help_text: Option<String>,
    pub default_value: Option<String>,
    pub options: Vec<QuickStartInputOptionSnapshot>,
    pub minimum: Option<i32>,
    pub maximum: Option<i32>,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct QuickStartSnapshot {
    pub id: String,
    pub version: String,
    pub label: String,
    pub description: String,
    pub prompt_template: String,
    pub input_fields: Vec<QuickStartInputFieldSnapshot>,
    #[serde(default)]
    pub default_skill: Option<super::SkillReferenceSnapshot>,
    pub allowed_artifact_kinds: Vec<String>,
    pub output_format: String,
    pub available: bool,
    pub unavailable_code: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct QuickStartListResponse {
    pub quickstarts: Vec<QuickStartSnapshot>,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct QuickStartValueSnapshot {
    pub id: String,
    pub value: String,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct QuickStartRunParams {
    pub quickstart_id: String,
    pub quickstart_version: String,
    pub client_request_id: String,
    pub thread_id: String,
    pub placement_revision: i32,
    pub edited_prompt: Option<String>,
    pub values: Vec<QuickStartValueSnapshot>,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct QuickStartRunResponse {
    pub quickstart_id: String,
    pub config_version: String,
    pub turn: CatalystTurnStartResponse,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum QuickStartHistoryStatusSnapshot {
    Accepted,
    Failed,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct QuickStartHistorySnapshot {
    pub thread_id: Option<String>,
    pub turn_id: Option<String>,
    pub quickstart_id: String,
    pub title: String,
    pub status: QuickStartHistoryStatusSnapshot,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct QuickStartHistoryListParams {
    pub limit: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct QuickStartHistoryListResponse {
    pub runs: Vec<QuickStartHistorySnapshot>,
}

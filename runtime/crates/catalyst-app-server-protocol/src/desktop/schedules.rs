use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum SchedulePrioritySnapshot {
    Low,
    Medium,
    High,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(export)]
pub struct ScheduleExistingItemSnapshot {
    pub id: String,
    pub title: String,
    pub start_at: Option<String>,
    pub end_at: Option<String>,
    pub due_at: Option<String>,
    pub all_day: bool,
    pub priority: SchedulePrioritySnapshot,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(export)]
pub struct ScheduleParseParams {
    pub text: String,
    pub image_data_url: Option<String>,
    pub now: String,
    pub timezone: String,
    /// Sent only by desktops that saw `scheduleUpdateV1`; absent means create-only parsing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub existing_items: Option<Vec<ScheduleExistingItemSnapshot>>,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(export)]
pub struct ParsedScheduleItemSnapshot {
    pub title: String,
    pub notes: Option<String>,
    pub start_at: Option<String>,
    pub end_at: Option<String>,
    pub due_at: Option<String>,
    pub all_day: bool,
    pub priority: SchedulePrioritySnapshot,
    /// An `existingItems` id this item updates; omitted for a new item so legacy desktops still decode.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(export)]
pub struct ScheduleParseResponse {
    pub items: Vec<ParsedScheduleItemSnapshot>,
}

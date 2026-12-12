//! Product schedule values. Public RPC projection is owned by schedule_protocol_adapter.
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SchedulePriority {
    Low,
    Medium,
    High,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ScheduleExistingItem {
    pub id: String,
    pub title: String,
    pub start_at: Option<String>,
    pub end_at: Option<String>,
    pub due_at: Option<String>,
    pub all_day: bool,
    pub priority: SchedulePriority,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ScheduleParseRequest {
    pub text: String,
    pub image_data_url: Option<String>,
    pub now: String,
    pub timezone: String,
    /// Items the user may ask to change. None keeps the create-only contract.
    pub existing_items: Option<Vec<ScheduleExistingItem>>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ScheduleItem {
    pub title: String,
    pub notes: Option<String>,
    pub start_at: Option<String>,
    pub end_at: Option<String>,
    pub due_at: Option<String>,
    pub all_day: bool,
    pub priority: SchedulePriority,
    /// Set by the parser from a validated item number, never read from model output.
    #[serde(skip)]
    pub target_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ScheduleParseResult {
    pub items: Vec<ScheduleItem>,
}

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum MigrationRunStateSnapshot {
    NotStarted,
    Analyzing,
    Importing,
    Verifying,
    Completed,
    CompletedWithSkips,
    FailedRecoverable,
    FailedTerminal,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct MigrationItemSnapshot {
    pub import_key: String,
    pub entity_kind: String,
    pub action: String,
    pub status: Option<String>,
    pub reason_code: Option<String>,
    pub target_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct MigrationStatusResponse {
    pub state: MigrationRunStateSnapshot,
    pub source_available: bool,
    pub items: Vec<MigrationItemSnapshot>,
}

pub type MigrationAnalyzeResponse = MigrationStatusResponse;
pub type MigrationExecuteResponse = MigrationStatusResponse;

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct LegacyMessageSnapshot {
    pub role: String,
    pub text: String,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct LegacyHistorySnapshot {
    pub source_session_id: String,
    pub title: String,
    pub messages: Vec<LegacyMessageSnapshot>,
    pub native_thread_id: Option<String>,
    pub context_reselection_required: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct LegacyHistoryListResponse {
    pub histories: Vec<LegacyHistorySnapshot>,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct LegacyHistoryContinueParams {
    pub source_session_id: String,
    pub native_thread_id: String,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct LegacyHistoryContinueResponse {
    pub native_thread_id: String,
}

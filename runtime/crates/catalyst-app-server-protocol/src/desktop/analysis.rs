use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
#[derive(Clone, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(export)]
pub struct ModelAnalysisParams {
    pub expected_account_id: String,
    pub model: String,
    pub input: String,
    #[ts(type = "unknown")]
    pub schema: serde_json::Value,
}
#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(export)]
pub struct ModelAnalysisResponse {
    #[ts(type = "unknown")]
    pub output: serde_json::Value,
}

#[derive(Clone, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(export)]
pub struct ModelEmbeddingParams {
    pub expected_account_id: String,
    pub model: String,
    pub input: Vec<String>,
}

#[derive(Clone, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[ts(export)]
pub struct ModelRerankParams {
    pub expected_account_id: String,
    pub model: String,
    pub query: String,
    pub documents: Vec<String>,
}

use serde::{Deserialize, Serialize};
/// Local Backend supplies account identity for a Runtime-side session check; never sent to the model.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ModelAnalysisParams {
    pub expected_account_id: String,
    pub model: String,
    pub input: String,
    pub schema: serde_json::Value,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ModelAnalysisResponse {
    pub output: serde_json::Value,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ModelEmbeddingParams {
    pub expected_account_id: String,
    pub model: String,
    pub input: Vec<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ModelRerankParams {
    pub expected_account_id: String,
    pub model: String,
    pub query: String,
    pub documents: Vec<String>,
}

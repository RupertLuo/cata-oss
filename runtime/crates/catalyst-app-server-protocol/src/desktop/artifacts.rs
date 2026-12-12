use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct ArtifactProvenanceSnapshot {
    pub thread_id: String,
    pub turn_id: String,
    pub quickstart_id: Option<String>,
    pub config_version: Option<String>,
    pub skill_releases: Vec<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum ArtifactCaptureKindSnapshot {
    AutoCreated,
    ExplicitModified,
    LegacyImported,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum ArtifactCompletionStatusSnapshot {
    Complete,
    Incomplete,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct ArtifactSnapshot {
    pub id: String,
    pub digest: String,
    pub name: String,
    pub size: u64,
    pub mime_type: String,
    pub materialized_path: String,
    pub source_relative_path: String,
    pub capture_kind: ArtifactCaptureKindSnapshot,
    pub completion_status: ArtifactCompletionStatusSnapshot,
    pub provenance: ArtifactProvenanceSnapshot,
    pub created_at: i64,
    pub finalized_at: i64,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct ArtifactListResponse {
    pub artifacts: Vec<ArtifactSnapshot>,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct ArtifactIdParams {
    pub artifact_id: String,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct ArtifactGetResponse {
    pub artifact: Option<ArtifactSnapshot>,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct ArtifactContentResponse {
    pub artifact_id: String,
    pub digest: String,
    pub mime_type: String,
    pub content_base64: String,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct ArtifactDeleteResponse {
    pub deleted: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum ArtifactConflictStrategySnapshot {
    Fail,
    Rename,
    Overwrite,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct ArtifactCopyParams {
    pub client_request_id: String,
    pub artifact_id: String,
    pub project_id: String,
    pub relative_destination: String,
    pub conflict: ArtifactConflictStrategySnapshot,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct ArtifactCopyResponse {
    pub artifact_id: String,
    pub project_id: String,
    pub relative_path: String,
}

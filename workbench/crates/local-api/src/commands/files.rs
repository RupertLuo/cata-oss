use serde::{Deserialize, Serialize};

use super::SkillReferenceResource;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FileEntryKindResource {
    File,
    Directory,
}

#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(
    deny_unknown_fields,
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum FileRootTargetResource {
    ThreadWorkspace { thread_id: String },
    Project { project_id: String },
}

impl FileRootTargetResource {
    pub fn root_key(&self) -> String {
        match self {
            Self::ThreadWorkspace { thread_id } => format!("thread:{thread_id}"),
            Self::Project { project_id } => format!("project:{project_id}"),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FileEntryResource {
    pub root_key: String,
    pub relative_path: String,
    pub name: String,
    pub kind: FileEntryKindResource,
    pub size: u64,
    pub modified_at: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FilePageResource {
    pub root_key: String,
    pub directory: String,
    pub entries: Vec<FileEntryResource>,
    pub new_entries: Vec<String>,
    pub next_offset: Option<usize>,
    pub revision: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FileInvalidationResource {
    pub root_key: String,
    pub revision: u64,
    pub changed_paths: Vec<String>,
    pub full_rescan: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FileSearchMatchResource {
    pub root_key: String,
    pub relative_path: String,
    pub name: String,
    pub kind: FileEntryKindResource,
    pub score: f64,
    pub indices: Option<Vec<usize>>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FileSearchResource {
    pub query: String,
    pub matches: Vec<FileSearchMatchResource>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FileRootHostResource {
    pub root_key: String,
    pub canonical_root: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LauncherInputKindResource {
    Text,
    LongText,
    Select,
    YearRange,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LauncherInputOptionResource {
    pub value: String,
    pub label: String,
    pub description: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LauncherInputFieldResource {
    pub id: String,
    pub label: String,
    pub kind: LauncherInputKindResource,
    pub required: bool,
    pub placeholder: Option<String>,
    pub help_text: Option<String>,
    pub default_value: Option<String>,
    pub options: Vec<LauncherInputOptionResource>,
    pub minimum: Option<i32>,
    pub maximum: Option<i32>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LauncherResource {
    pub id: String,
    pub version: String,
    pub label: String,
    pub description: String,
    pub prompt_template: String,
    pub input_fields: Vec<LauncherInputFieldResource>,
    pub default_skill: Option<SkillReferenceResource>,
    pub allowed_artifact_kinds: Vec<String>,
    pub output_format: String,
    pub available: bool,
    pub unavailable_code: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LauncherListResource {
    pub data: Vec<LauncherResource>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactProvenanceResource {
    pub thread_id: String,
    pub turn_id: String,
    pub quickstart_id: Option<String>,
    pub config_version: Option<String>,
    pub skill_releases: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactResource {
    pub id: String,
    pub digest: String,
    pub name: String,
    pub size: u64,
    pub mime_type: String,
    pub materialized_path: String,
    pub source_relative_path: String,
    pub capture_kind: String,
    pub completion_status: String,
    pub provenance: ArtifactProvenanceResource,
    pub created_at: i64,
    pub finalized_at: i64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactListResource {
    pub data: Vec<ArtifactResource>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactContentResource {
    pub artifact_id: String,
    pub digest: String,
    pub mime_type: String,
    pub content_base64: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactExportSourceResource {
    pub artifact_id: String,
    pub digest: String,
    pub name: String,
    pub size: u64,
    pub path: String,
}

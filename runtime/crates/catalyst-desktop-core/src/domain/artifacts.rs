use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ArtifactCaptureKind {
    AutoCreated,
    #[default]
    ExplicitModified,
    LegacyImported,
}

impl ArtifactCaptureKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AutoCreated => "autoCreated",
            Self::ExplicitModified => "explicitModified",
            Self::LegacyImported => "legacyImported",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "autoCreated" => Some(Self::AutoCreated),
            "explicitModified" => Some(Self::ExplicitModified),
            "legacyImported" => Some(Self::LegacyImported),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ArtifactCompletionStatus {
    #[default]
    Complete,
    Incomplete,
}

impl ArtifactCompletionStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Complete => "complete",
            Self::Incomplete => "incomplete",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "complete" => Some(Self::Complete),
            "incomplete" => Some(Self::Incomplete),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ArtifactProvenance {
    pub thread_id: String,
    pub turn_id: String,
    pub quickstart_id: Option<String>,
    pub config_version: Option<String>,
    pub skill_releases: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Artifact {
    pub id: String,
    pub digest: String,
    pub name: String,
    pub size: u64,
    pub mime_type: String,
    pub source_relative_path: String,
    pub capture_kind: ArtifactCaptureKind,
    pub completion_status: ArtifactCompletionStatus,
    pub materialized_path: PathBuf,
    pub provenance: ArtifactProvenance,
    pub created_at: i64,
    pub finalized_at: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ArtifactContent {
    pub artifact: Artifact,
    pub bytes: Vec<u8>,
}

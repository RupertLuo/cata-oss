use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MigrationAction {
    Migrate,
    Skip,
    Fallback,
    Error,
}

impl MigrationAction {
    pub(crate) fn as_storage_str(self) -> &'static str {
        match self {
            Self::Migrate => "migrate",
            Self::Skip => "skip",
            Self::Fallback => "fallback",
            Self::Error => "error",
        }
    }

    pub(crate) fn from_storage_str(value: &str) -> Option<Self> {
        match value {
            "migrate" => Some(Self::Migrate),
            "skip" => Some(Self::Skip),
            "fallback" => Some(Self::Fallback),
            "error" => Some(Self::Error),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MigrationEntityKind {
    Project,
    Task,
    Session,
    Setting,
    EvidenceFs,
    Source,
}

impl MigrationEntityKind {
    pub(crate) fn as_storage_str(self) -> &'static str {
        match self {
            Self::Project => "project",
            Self::Task => "task",
            Self::Session => "session",
            Self::Setting => "setting",
            Self::EvidenceFs => "evidence_fs",
            Self::Source => "source",
        }
    }

    pub(crate) fn from_storage_str(value: &str) -> Option<Self> {
        match value {
            "project" => Some(Self::Project),
            "task" => Some(Self::Task),
            "session" => Some(Self::Session),
            "setting" => Some(Self::Setting),
            "evidence_fs" => Some(Self::EvidenceFs),
            "source" => Some(Self::Source),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MigrationPayload {
    Project(PlannedProject),
    Task(PlannedTask),
    Session(PlannedSession),
    Setting(PlannedSetting),
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct PlannedProject {
    pub source_id: String,
    pub name: String,
    pub root: String,
    pub created_at: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct PlannedTask {
    pub source_id: String,
    pub source_project_id: String,
    pub source_parent_task_id: Option<String>,
    pub title: String,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct PlannedSession {
    pub source_id: String,
    pub name: String,
    pub source_project_id: Option<String>,
    pub source_task_id: Option<String>,
    pub thread_id: Option<String>,
    pub thread_path: Option<String>,
    pub resume_compatible: bool,
    pub legacy_messages: Vec<Value>,
    pub context_mode: String,
    pub context_reselection_required: bool,
    pub entry_point: Option<String>,
    pub quickstart_id: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct PlannedSetting {
    pub key: String,
    pub value: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct MigrationPlanItem {
    pub import_key: String,
    pub entity_kind: MigrationEntityKind,
    pub source_id: String,
    pub action: MigrationAction,
    pub reason_code: Option<String>,
    pub payload: Option<MigrationPayload>,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
pub struct MigrationPlan {
    pub source_root: String,
    pub items: Vec<MigrationPlanItem>,
}

impl MigrationPlan {
    pub fn item(&self, import_key: &str) -> &MigrationPlanItem {
        self.items
            .iter()
            .find(|item| item.import_key == import_key)
            .unwrap_or_else(|| panic!("migration item not found: {import_key}"))
    }
}

use std::fs;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::Value;

#[derive(Clone, Debug)]
pub struct IbToolsSource {
    root: PathBuf,
}

impl IbToolsSource {
    pub fn new(root: impl AsRef<Path>) -> Self {
        Self {
            root: root.as_ref().to_path_buf(),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn is_available(&self) -> bool {
        self.state_path().is_file()
            || self.session_path().is_file()
            || self.settings_path().is_file()
            || self.has_evidence_store()
    }

    pub(crate) fn state_path(&self) -> PathBuf {
        first_existing([
            self.root.join("catalyst-state.json"),
            self.root.join("runtime").join("catalyst-state.json"),
        ])
    }

    pub(crate) fn settings_path(&self) -> PathBuf {
        self.root.join("settings.json")
    }

    pub(crate) fn session_path(&self) -> PathBuf {
        let runtime = self.root.join("runtime").join("agent-session.json");
        if runtime.is_file() {
            runtime
        } else {
            self.root.join("agent-session.json")
        }
    }

    pub(crate) fn has_evidence_store(&self) -> bool {
        [
            self.root.join("evidence").join("evidence.sqlite"),
            self.root.join("evidence-fs").join("evidence.sqlite"),
            self.root.join("evidence.sqlite"),
            self.root
                .join("runtime")
                .join("evidencefs")
                .join("evidence.sqlite"),
        ]
        .into_iter()
        .any(|path| path.exists())
    }

    pub(super) fn read_state(&self) -> SourceRead<RawState> {
        read_json(&self.state_path())
    }

    pub(super) fn read_sessions(&self) -> SourceRead<RawSessionStore> {
        read_json(&self.session_path())
    }

    pub(super) fn read_settings(&self) -> SourceRead<Value> {
        read_json(&self.settings_path())
    }
}

fn first_existing<const N: usize>(candidates: [PathBuf; N]) -> PathBuf {
    candidates
        .iter()
        .find(|path| path.is_file())
        .cloned()
        .unwrap_or_else(|| candidates[0].clone())
}

pub(super) enum SourceRead<T> {
    Value(T),
    Missing,
    Unreadable,
    Corrupt,
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> SourceRead<T> {
    let content = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return SourceRead::Missing,
        Err(_) => return SourceRead::Unreadable,
    };
    serde_json::from_str(&content).map_or(SourceRead::Corrupt, SourceRead::Value)
}

pub(super) fn rollout_compatible(path: &Path, thread_id: &str) -> bool {
    if !path.is_absolute()
        || !fs::symlink_metadata(path)
            .is_ok_and(|metadata| metadata.is_file() && !metadata.file_type().is_symlink())
    {
        return false;
    }
    let Ok(content) = fs::read_to_string(path) else {
        return false;
    };
    let Some(first) = content.lines().find(|line| !line.trim().is_empty()) else {
        return false;
    };
    let Ok(value) = serde_json::from_str::<Value>(first) else {
        return false;
    };
    value.get("type").and_then(Value::as_str) == Some("session_meta")
        && value.pointer("/payload/id").and_then(Value::as_str) == Some(thread_id)
}

#[derive(Default, Deserialize)]
pub(super) struct RawState {
    pub schema_version: Option<u64>,
    #[serde(default)]
    pub workspaces: Vec<RawWorkspace>,
    #[serde(default)]
    pub tasks: Vec<RawTask>,
    #[serde(default)]
    pub files: Vec<RawEvidenceFile>,
}

#[derive(Default, Deserialize)]
pub(super) struct RawWorkspace {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub hidden: bool,
    #[serde(default)]
    pub temporary: bool,
    pub created_at: Option<String>,
    #[serde(default)]
    pub metadata_json: RawWorkspaceMetadataJson,
}

#[derive(Default, Deserialize)]
pub(super) struct RawWorkspaceMetadataJson {
    #[serde(default)]
    pub hidden: bool,
    #[serde(default)]
    pub temporary: bool,
    pub entry_point: Option<String>,
    pub skill_id: Option<String>,
}

#[derive(Default, Deserialize)]
pub(super) struct RawTask {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub workspace_id: String,
    pub parent_task_id: Option<String>,
    #[serde(default)]
    pub title: String,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub evidence: Option<Value>,
}

#[derive(Default, Deserialize)]
pub(super) struct RawEvidenceFile {
    #[serde(default)]
    pub id: String,
}

#[derive(Default, Deserialize)]
pub(super) struct RawSessionStore {
    pub schema_version: Option<u64>,
    #[serde(default)]
    pub sessions: Vec<RawSession>,
}

#[derive(Default, Deserialize)]
pub(super) struct RawSession {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub workspace_id: String,
    pub placement_task_id: Option<String>,
    pub thread_id: Option<String>,
    pub thread_path: Option<String>,
    pub entry_point: Option<String>,
    #[serde(default)]
    pub messages: Vec<Value>,
    #[serde(default)]
    pub context_policy: RawContextPolicy,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
}

#[derive(Default, Deserialize)]
pub(super) struct RawContextPolicy {
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub selected_refs: Vec<Value>,
}

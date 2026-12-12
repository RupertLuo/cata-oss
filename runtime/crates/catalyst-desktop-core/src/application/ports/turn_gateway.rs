use std::fmt;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;

use serde::Serialize;

use crate::domain::placements::ThreadId;

pub type TurnGatewayFuture<'a> =
    Pin<Box<dyn Future<Output = Result<NativeTurnAccepted, TurnGatewayError>> + Send + 'a>>;

pub trait TurnGateway: Send + Sync {
    fn start<'a>(&'a self, request: NativeTurnRequest) -> TurnGatewayFuture<'a>;
}

#[derive(Clone, Eq, PartialEq)]
pub struct NativeTurnRequest {
    pub thread_id: ThreadId,
    cwd: Option<PathBuf>,
    visible_prompt: String,
    application_context: String,
    selected_skills: Vec<NativeSkillSelection>,
    attachments: Vec<NativeTurnAttachment>,
    allowed_skills: Vec<NativeCapabilityRelease>,
    selected_plugin_ids: Vec<String>,
}

impl NativeTurnRequest {
    pub fn new(
        thread_id: ThreadId,
        visible_prompt: String,
        application_context: String,
        selected_skills: Vec<NativeSkillSelection>,
        allowed_skills: Vec<NativeCapabilityRelease>,
    ) -> Self {
        Self {
            thread_id,
            cwd: None,
            visible_prompt,
            application_context,
            selected_skills,
            attachments: Vec::new(),
            allowed_skills,
            selected_plugin_ids: Vec::new(),
        }
    }

    pub fn with_cwd(mut self, cwd: Option<PathBuf>) -> Self {
        self.cwd = cwd;
        self
    }

    pub fn with_selected_plugin_ids(mut self, selected_plugin_ids: Vec<String>) -> Self {
        self.selected_plugin_ids = selected_plugin_ids;
        self
    }

    pub fn with_attachments(mut self, attachments: Vec<NativeTurnAttachment>) -> Self {
        self.attachments = attachments;
        self
    }

    pub fn visible_prompt(&self) -> &str {
        &self.visible_prompt
    }

    pub fn cwd(&self) -> Option<&Path> {
        self.cwd.as_deref()
    }

    pub fn application_context(&self) -> &str {
        &self.application_context
    }

    pub fn selected_skills(&self) -> &[NativeSkillSelection] {
        &self.selected_skills
    }

    pub fn attachments(&self) -> &[NativeTurnAttachment] {
        &self.attachments
    }

    pub fn allowed_skills(&self) -> &[NativeCapabilityRelease] {
        &self.allowed_skills
    }

    pub fn selected_plugin_ids(&self) -> &[String] {
        &self.selected_plugin_ids
    }
}

impl fmt::Debug for NativeTurnRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NativeTurnRequest")
            .field("thread_id", &self.thread_id)
            .field("has_cwd", &self.cwd.is_some())
            .field("visible_prompt", &"[REDACTED]")
            .field("application_context", &"[REDACTED]")
            .field("selected_skill_count", &self.selected_skills.len())
            .field("attachment_count", &self.attachments.len())
            .field("allowed_skill_count", &self.allowed_skills.len())
            .field("selected_plugin_count", &self.selected_plugin_ids.len())
            .finish()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NativeTurnAttachmentKind {
    File,
    Image,
    // A directory attached by absolute path. It is surfaced to the model as a single "Attached local
    // directory" context line (not flattened into files), so the agent can traverse it with tools.
    Directory,
}

#[derive(Clone, Eq, PartialEq, Serialize)]
pub struct NativeTurnAttachment {
    name: String,
    path: String,
    kind: NativeTurnAttachmentKind,
}

impl NativeTurnAttachment {
    pub fn new(
        name: impl Into<String>,
        path: impl Into<String>,
        kind: NativeTurnAttachmentKind,
    ) -> Result<Self, NativeSkillSelectionError> {
        let name = name.into();
        let path = path.into();
        if name.trim().is_empty() {
            return Err(NativeSkillSelectionError::EmptyName);
        }
        if path.trim().is_empty() {
            return Err(NativeSkillSelectionError::EmptyPath);
        }
        Ok(Self { name, path, kind })
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn path(&self) -> &str {
        &self.path
    }

    pub fn kind(&self) -> NativeTurnAttachmentKind {
        self.kind
    }
}

impl fmt::Debug for NativeTurnAttachment {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NativeTurnAttachment")
            .field("name", &self.name)
            .field("path", &"[REDACTED]")
            .field("kind", &self.kind)
            .finish()
    }
}

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct NativeCapabilityRelease {
    pub id: String,
    pub version: String,
    pub ciphertext_sha256: String,
}

impl NativeCapabilityRelease {
    pub fn new(
        id: impl Into<String>,
        version: impl Into<String>,
        ciphertext_sha256: impl Into<String>,
    ) -> Result<Self, NativeSkillSelectionError> {
        let id = id.into();
        let version = version.into();
        let ciphertext_sha256 = ciphertext_sha256.into();
        if id.trim().is_empty() {
            return Err(NativeSkillSelectionError::EmptyName);
        }
        if version.trim().is_empty()
            || ciphertext_sha256.len() != 64
            || !ciphertext_sha256
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(NativeSkillSelectionError::InvalidRelease);
        }
        Ok(Self {
            id,
            version,
            ciphertext_sha256: ciphertext_sha256.to_ascii_lowercase(),
        })
    }
}

#[derive(Clone, Eq, Ord, PartialEq, PartialOrd)]
pub struct NativeSkillSelection {
    name: String,
    path: String,
}

impl NativeSkillSelection {
    pub fn new(
        name: impl Into<String>,
        path: impl Into<String>,
    ) -> Result<Self, NativeSkillSelectionError> {
        let name = name.into();
        let path = path.into();
        if name.trim().is_empty() {
            return Err(NativeSkillSelectionError::EmptyName);
        }
        if path.trim().is_empty() {
            return Err(NativeSkillSelectionError::EmptyPath);
        }
        Ok(Self { name, path })
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn path(&self) -> &str {
        &self.path
    }
}

impl fmt::Debug for NativeSkillSelection {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NativeSkillSelection")
            .field("name", &self.name)
            .field("path", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
pub enum NativeSkillSelectionError {
    #[error("native Skill name must not be empty")]
    EmptyName,
    #[error("native Skill path must not be empty")]
    EmptyPath,
    #[error("native capability release identity is invalid")]
    InvalidRelease,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NativeTurnAccepted {
    pub turn_id: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
#[error("native turn gateway is unavailable")]
pub struct TurnGatewayError;

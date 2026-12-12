// Boundary: PPT Pro domain errors and value models; contains no UI, API transport, or runtime policy.

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TemplateStatus {
    Ready,
    Compiling,
    #[default]
    NeedsCompile,
    Invalid,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TemplateCompilationStage {
    Claimed,
    StartingTurn,
    PreparingWorkspace,
    AwaitingTurn,
    Publishing,
    Published,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TemplateCompilationFailureReason {
    DeadlineExceeded,
    LeaseInvalid,
    WorkerFailed,
    WorkspaceFailed,
    TurnStartFailed,
    TurnTimedOut,
    TurnFailed,
    OutputInvalid,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateCompilationAttempt {
    pub generation: u64,
    pub started_at: String,
    pub deadline_at: String,
    pub stage: TemplateCompilationStage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_reason: Option<TemplateCompilationFailureReason>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TemplateRole {
    Cover,
    Body,
    Toc,
    Section,
    Ending,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TemplateKind {
    Builtin,
    Personal,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateRecord {
    pub id: String,
    pub kind: TemplateKind,
    pub display_name: String,
    pub source_sha256: String,
    pub size_bytes: u64,
    pub created_at: Option<String>,
    #[serde(default)]
    pub status: TemplateStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compiler_version: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub available_roles: Vec<TemplateRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compiled_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compilation: Option<TemplateCompilationAttempt>,
}

#[derive(Debug, thiserror::Error)]
pub enum PptProError {
    #[error("invalid template source")]
    InvalidSource,
    #[error("reference file format is unsupported")]
    UnsupportedReference,
    #[error("conversation request ID already has different parameters")]
    ConversationRequestConflict,
    #[error("source file is not available locally")]
    SourceNotLocal,
    #[error("template was not found")]
    TemplateNotFound,
    #[error("template storage is unavailable")]
    StorageUnavailable,
    #[error("template storage schema is newer than this build")]
    SchemaTooNew,
    #[error("legacy template ownership belongs to another account")]
    OwnerConflict,
    #[error("a verified Product Account owner is required")]
    OwnerRequired,
    #[error("template storage has no remaining capacity")]
    StorageFull,
    #[error("conversation input copy failed")]
    InputCopyFailed,
    #[error("template compilation failed")]
    CompilationFailed,
    #[error("compiled template frame pack is invalid")]
    FramePackInvalid,
    #[error("template requires compilation")]
    TemplateNeedsCompile,
}

pub(crate) fn storage_io_error(error: std::io::Error) -> PptProError {
    let raw = error.raw_os_error();
    #[cfg(target_os = "macos")]
    let capacity_exhausted = matches!(raw, Some(28 | 69));
    #[cfg(any(target_os = "linux", target_os = "android"))]
    let capacity_exhausted = matches!(raw, Some(28 | 122));
    #[cfg(windows)]
    let capacity_exhausted = matches!(raw, Some(28 | 39 | 112 | 1295 | 1816));
    #[cfg(not(any(
        target_os = "macos",
        target_os = "linux",
        target_os = "android",
        windows
    )))]
    let capacity_exhausted = matches!(raw, Some(28 | 69 | 122));
    if capacity_exhausted {
        PptProError::StorageFull
    } else {
        PptProError::StorageUnavailable
    }
}

pub(crate) fn supported_reference_extension(value: &str) -> bool {
    matches!(
        value,
        "pdf"
            | "csv"
            | "tsv"
            | "ppt"
            | "pptx"
            | "doc"
            | "docx"
            | "xls"
            | "xlsx"
            | "html"
            | "htm"
            | "md"
            | "zip"
            | "png"
            | "jpg"
            | "jpeg"
            | "webp"
    )
}

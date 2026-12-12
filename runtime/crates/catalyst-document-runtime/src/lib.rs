mod manifest;
mod process;
mod service;

use std::fmt;

pub use manifest::DocumentRuntimePaths;
pub use process::CancellationFuture;
pub use process::ProcessCancellation;
pub use process::ProcessFuture;
pub use process::ProcessRequest;
pub use process::ProcessResult;
pub use process::ProcessRunner;
pub use process::SystemProcessRunner;
pub use service::DocumentExecutionRequest;
pub use service::DocumentExecutionResult;
pub use service::DocumentRuntimeReadiness;
pub use service::DocumentRuntimeService;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum DocumentRuntimeCode {
    DocumentRuntimeManifestInvalid,
    NodeRuntimeInvalid,
    PandocRuntimeInvalid,
    // Kept as a wire-compatible legacy value. New runtimes never emit it.
    #[serde(rename = "OFFICECLI_RUNTIME_INVALID")]
    OfficeCliRuntimeInvalid,
    DocumentRenderTimeout,
    DocumentRenderFailed,
    DocumentRenderValidationFailed,
}

impl DocumentRuntimeCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DocumentRuntimeManifestInvalid => "DOCUMENT_RUNTIME_MANIFEST_INVALID",
            Self::NodeRuntimeInvalid => "NODE_RUNTIME_INVALID",
            Self::PandocRuntimeInvalid => "PANDOC_RUNTIME_INVALID",
            Self::OfficeCliRuntimeInvalid => "OFFICECLI_RUNTIME_INVALID",
            Self::DocumentRenderTimeout => "DOCUMENT_RENDER_TIMEOUT",
            Self::DocumentRenderFailed => "DOCUMENT_RENDER_FAILED",
            Self::DocumentRenderValidationFailed => "DOCUMENT_RENDER_VALIDATION_FAILED",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DocumentRuntimeError {
    code: DocumentRuntimeCode,
    renderer_code: Option<String>,
    renderer_message: Option<String>,
}

impl DocumentRuntimeError {
    pub(crate) const fn new(code: DocumentRuntimeCode) -> Self {
        Self {
            code,
            renderer_code: None,
            renderer_message: None,
        }
    }

    pub(crate) fn with_renderer_code(
        code: DocumentRuntimeCode,
        renderer_code: String,
        renderer_message: Option<String>,
    ) -> Self {
        Self {
            code,
            renderer_code: Some(renderer_code),
            renderer_message,
        }
    }

    pub const fn code(&self) -> DocumentRuntimeCode {
        self.code
    }

    /// Legacy diagnostic accessor retained for compatibility. Renderer messages
    /// may contain private paths or document contents, so current execution
    /// returns only validated error codes and leaves this field empty.
    pub fn renderer_message(&self) -> Option<&str> {
        self.renderer_message.as_deref()
    }

    pub fn renderer_code(&self) -> Option<&str> {
        self.renderer_code.as_deref()
    }

    pub const fn from_code(code: DocumentRuntimeCode) -> Self {
        Self {
            code,
            renderer_code: None,
            renderer_message: None,
        }
    }
}

impl fmt::Display for DocumentRuntimeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.code.as_str())?;
        if let Some(renderer_code) = &self.renderer_code {
            write!(formatter, ":{renderer_code}")?;
        }
        Ok(())
    }
}

impl std::error::Error for DocumentRuntimeError {}

use std::path::{Path, PathBuf};

use crate::application::artifact_copy_service::{
    ArtifactConflictStrategy, ArtifactCopyError, ArtifactCopyResult, CopyArtifactCommand,
};

pub trait ArtifactCopyRepository {
    fn existing(&self, request_id: &str) -> Result<Option<ArtifactCopyResult>, ArtifactCopyError>;
    fn project_root(&self, project_id: &str) -> Result<Option<PathBuf>, ArtifactCopyError>;
    fn artifact_digest(&self, artifact_id: &str) -> Result<Option<String>, ArtifactCopyError>;
    /// Durably claims the request before any destination write. An unresolved claim
    /// must reject another attempt, including after reopening the repository.
    fn begin(&self, command: &CopyArtifactCommand) -> Result<(), ArtifactCopyError>;
    /// Releases a claim only when the filesystem guarantees no destination write.
    fn abandon(&self, request_id: &str) -> Result<(), ArtifactCopyError>;
    fn record(
        &self,
        command: &CopyArtifactCommand,
        relative_path: &str,
    ) -> Result<(), ArtifactCopyError>;
}

/// Enforces the local path, source, conflict and atomic replacement policy.
/// InvalidSource, InvalidDestination and Conflict guarantee the destination was
/// not written. Other failures may occur after replacement and are indeterminate.
pub trait ArtifactCopyFilesystem {
    fn canonical_project_root(&self, root: &Path) -> Result<PathBuf, ArtifactCopyError>;
    fn copy_object(
        &self,
        digest: &str,
        project_root: &Path,
        relative_destination: &str,
        conflict: ArtifactConflictStrategy,
    ) -> Result<String, ArtifactCopyError>;
}

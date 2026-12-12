use catalyst_desktop_core::application::artifact_service::ArtifactServiceError;
use catalyst_desktop_core::application::ports::artifact_copy::{
    ArtifactCopyFilesystem, ArtifactCopyRepository,
};
use catalyst_desktop_core::domain::artifacts::{Artifact, ArtifactContent};

/// One synchronous artifact request owns a consistent storage access scope.
/// Adapters retain their lock until the request session is dropped.
pub(crate) trait ArtifactSession: ArtifactCopyRepository {
    fn list(&self) -> Result<Vec<Artifact>, ArtifactServiceError>;
    fn delete(&self, artifact_id: &str) -> Result<(), ArtifactServiceError>;
    fn content(
        &self,
        artifact_id: &str,
        max_bytes: usize,
    ) -> Result<Option<ArtifactContent>, ArtifactServiceError>;
    fn files(&self) -> &dyn ArtifactCopyFilesystem;
}

pub(crate) trait ArtifactSessionProvider: Send + Sync {
    fn open(&self) -> Result<Box<dyn ArtifactSession + '_>, ArtifactServiceError>;
}

use crate::application::artifact_service::{ArtifactServiceError, FinalizeArtifactCommand};
use crate::domain::artifacts::Artifact;

pub trait ArtifactStore {
    fn stage_bytes(
        &self,
        run_id: &str,
        relative_name: &str,
        bytes: &[u8],
    ) -> Result<(), ArtifactServiceError>;
    fn finalize(&self, command: &FinalizeArtifactCommand)
    -> Result<Artifact, ArtifactServiceError>;
    fn list(&self) -> Result<Vec<Artifact>, ArtifactServiceError>;
    fn delete(&self, artifact_id: &str) -> Result<(), ArtifactServiceError>;
    fn cleanup_staging(&self, active_run_ids: &[String]) -> Result<(), ArtifactServiceError>;
}

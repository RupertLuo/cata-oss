use crate::application::ports::artifact_store::ArtifactStore;
use crate::domain::artifacts::{
    Artifact, ArtifactCaptureKind, ArtifactCompletionStatus, ArtifactProvenance,
};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FinalizeArtifactCommand {
    pub client_request_id: String,
    pub run_id: String,
    pub relative_name: String,
    pub mime_type: String,
    pub provenance: ArtifactProvenance,
    pub source_relative_path: String,
    pub capture_kind: ArtifactCaptureKind,
    pub completion_status: ArtifactCompletionStatus,
    pub created_at: i64,
    pub finalized_at: i64,
}

pub struct ArtifactService<S> {
    store: S,
}

impl<S: ArtifactStore> ArtifactService<S> {
    pub fn new(store: S) -> Self {
        Self { store }
    }

    pub fn stage_bytes(
        &self,
        run_id: &str,
        relative_name: &str,
        bytes: &[u8],
    ) -> Result<(), ArtifactServiceError> {
        self.store.stage_bytes(run_id, relative_name, bytes)
    }

    pub fn finalize(
        &self,
        command: FinalizeArtifactCommand,
    ) -> Result<Artifact, ArtifactServiceError> {
        self.store.finalize(&command)
    }

    pub fn list(&self) -> Result<Vec<Artifact>, ArtifactServiceError> {
        self.store.list()
    }

    pub fn delete(&self, artifact_id: &str) -> Result<(), ArtifactServiceError> {
        self.store.delete(artifact_id)
    }

    pub fn cleanup_staging(&self, active_run_ids: &[String]) -> Result<(), ArtifactServiceError> {
        self.store.cleanup_staging(active_run_ids)
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ArtifactServiceError {
    #[error("artifact path is invalid")]
    InvalidPath,
    #[error("artifact staging input is missing")]
    MissingStagingInput,
    #[error("artifact metadata is invalid")]
    InvalidMetadata,
    #[error("artifact storage operation failed")]
    Storage,
    #[error("artifact content exceeds the read limit")]
    TooLarge,
    #[error("artifact content digest does not match its record")]
    DigestMismatch,
}

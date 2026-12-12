use std::sync::Arc;

use catalyst_desktop_core::application::artifact_copy_service::{
    ArtifactCopyError, ArtifactCopyResult, ArtifactCopyService, CopyArtifactCommand,
};
use catalyst_desktop_core::application::artifact_service::ArtifactServiceError;
use catalyst_desktop_core::domain::artifacts::{Artifact, ArtifactContent};

use super::ports::{ArtifactSession, ArtifactSessionProvider};

const CONTENT_READ_LIMIT: usize = 32 * 1024 * 1024;

pub(crate) struct ArtifactApplicationService {
    sessions: Arc<dyn ArtifactSessionProvider>,
}

impl ArtifactApplicationService {
    pub(crate) fn new(sessions: Arc<dyn ArtifactSessionProvider>) -> Self {
        Self { sessions }
    }

    pub(crate) fn open(&self) -> Result<ArtifactRequestService<'_>, ArtifactServiceError> {
        Ok(ArtifactRequestService {
            session: self.sessions.open()?,
        })
    }
}

/// Keeps query/delete and copy replay/write sequences within one access scope.
pub(crate) struct ArtifactRequestService<'a> {
    session: Box<dyn ArtifactSession + 'a>,
}

impl ArtifactRequestService<'_> {
    pub(crate) fn list(&self) -> Result<Vec<Artifact>, ArtifactServiceError> {
        self.session.list()
    }

    pub(crate) fn get(&self, artifact_id: &str) -> Result<Option<Artifact>, ArtifactServiceError> {
        Ok(self
            .list()?
            .into_iter()
            .find(|artifact| artifact.id == artifact_id))
    }

    pub(crate) fn delete(&self, artifact_id: &str) -> Result<bool, ArtifactServiceError> {
        let exists = self
            .list()?
            .iter()
            .any(|artifact| artifact.id == artifact_id);
        self.session.delete(artifact_id)?;
        Ok(exists)
    }

    pub(crate) fn content(
        &self,
        artifact_id: &str,
    ) -> Result<Option<ArtifactContent>, ArtifactServiceError> {
        self.session.content(artifact_id, CONTENT_READ_LIMIT)
    }

    pub(crate) fn copy(
        &self,
        command: CopyArtifactCommand,
    ) -> Result<ArtifactCopyResult, ArtifactCopyError> {
        ArtifactCopyService::new(&*self.session, self.session.files()).copy(command)
    }
}

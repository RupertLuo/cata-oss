use std::path::PathBuf;
use std::sync::MutexGuard;

use catalyst_desktop_core::application::artifact_copy_service::{
    ArtifactCopyError, ArtifactCopyResult, CopyArtifactCommand,
};
use catalyst_desktop_core::application::artifact_service::{ArtifactService, ArtifactServiceError};
use catalyst_desktop_core::application::ports::artifact_copy::{
    ArtifactCopyFilesystem, ArtifactCopyRepository,
};
use catalyst_desktop_core::domain::artifacts::{Artifact, ArtifactContent};
use catalyst_desktop_core::infrastructure::fs::artifact_copy_gateway::LocalArtifactCopyGateway;
use catalyst_desktop_core::infrastructure::fs::artifact_store::FilesystemArtifactStore;
use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;
use catalyst_desktop_core::infrastructure::sqlite::artifact_copy_repository::SqliteArtifactCopyRepository;

use crate::application::artifacts::ports::{ArtifactSession, ArtifactSessionProvider};
use crate::infrastructure::sqlite::SharedDatabase;

pub(crate) struct WorkspaceArtifactRepository {
    database: SharedDatabase,
    root: PathBuf,
}

impl WorkspaceArtifactRepository {
    pub(crate) fn new(database: SharedDatabase, root: PathBuf) -> Self {
        Self { database, root }
    }
}

impl ArtifactSessionProvider for WorkspaceArtifactRepository {
    fn open(&self) -> Result<Box<dyn ArtifactSession + '_>, ArtifactServiceError> {
        let database = self
            .database
            .lock()
            .map_err(|_| ArtifactServiceError::Storage)?;
        // Storage initialization intentionally precedes RPC parameter parsing.
        FilesystemArtifactStore::new(self.root.clone(), database.connection())?;
        Ok(Box::new(WorkspaceArtifactSession {
            database,
            root: &self.root,
            files: LocalArtifactCopyGateway::new(self.root.clone()),
        }))
    }
}

struct WorkspaceArtifactSession<'a> {
    database: MutexGuard<'a, WorkspaceDatabase>,
    root: &'a PathBuf,
    files: LocalArtifactCopyGateway,
}

impl WorkspaceArtifactSession<'_> {
    fn store(&self) -> Result<FilesystemArtifactStore<'_>, ArtifactServiceError> {
        FilesystemArtifactStore::new(self.root.clone(), self.database.connection())
    }
    fn copies(&self) -> SqliteArtifactCopyRepository<'_> {
        SqliteArtifactCopyRepository::new(self.database.connection())
    }
}

impl ArtifactSession for WorkspaceArtifactSession<'_> {
    fn list(&self) -> Result<Vec<Artifact>, ArtifactServiceError> {
        ArtifactService::new(self.store()?).list()
    }
    fn delete(&self, artifact_id: &str) -> Result<(), ArtifactServiceError> {
        ArtifactService::new(self.store()?).delete(artifact_id)
    }
    fn content(
        &self,
        artifact_id: &str,
        max_bytes: usize,
    ) -> Result<Option<ArtifactContent>, ArtifactServiceError> {
        self.store()?.content(artifact_id, max_bytes)
    }
    fn files(&self) -> &dyn ArtifactCopyFilesystem {
        &self.files
    }
}

impl ArtifactCopyRepository for WorkspaceArtifactSession<'_> {
    fn existing(&self, request_id: &str) -> Result<Option<ArtifactCopyResult>, ArtifactCopyError> {
        self.copies().existing(request_id)
    }
    fn project_root(&self, project_id: &str) -> Result<Option<PathBuf>, ArtifactCopyError> {
        self.copies().project_root(project_id)
    }
    fn artifact_digest(&self, artifact_id: &str) -> Result<Option<String>, ArtifactCopyError> {
        self.copies().artifact_digest(artifact_id)
    }
    fn begin(&self, command: &CopyArtifactCommand) -> Result<(), ArtifactCopyError> {
        self.copies().begin(command)
    }
    fn abandon(&self, request_id: &str) -> Result<(), ArtifactCopyError> {
        self.copies().abandon(request_id)
    }
    fn record(
        &self,
        command: &CopyArtifactCommand,
        relative_path: &str,
    ) -> Result<(), ArtifactCopyError> {
        self.copies().record(command, relative_path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex, TryLockError};

    #[test]
    fn artifact_session_holds_workspace_lock_until_request_finishes() {
        let directory = tempfile::tempdir().unwrap();
        let database = Arc::new(Mutex::new(
            WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap(),
        ));
        let repository = WorkspaceArtifactRepository::new(
            Arc::clone(&database),
            directory.path().join("artifacts"),
        );
        let session = repository.open().unwrap();
        assert!(matches!(database.try_lock(), Err(TryLockError::WouldBlock)));
        assert!(session.list().unwrap().is_empty());
        drop(session);
        assert!(database.try_lock().is_ok());
    }

    #[test]
    fn storage_initialization_failure_releases_workspace_lock() {
        let directory = tempfile::tempdir().unwrap();
        let database = Arc::new(Mutex::new(
            WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap(),
        ));
        let blocked_root = directory.path().join("artifacts");
        std::fs::write(&blocked_root, b"not a directory").unwrap();
        let repository = WorkspaceArtifactRepository::new(Arc::clone(&database), blocked_root);
        assert!(matches!(
            repository.open(),
            Err(ArtifactServiceError::Storage)
        ));
        assert!(database.try_lock().is_ok());
    }
}

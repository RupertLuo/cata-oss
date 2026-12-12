use super::SharedDatabase;
use super::thread_metadata_repository::BorrowedThreadMetadataRepository;
use crate::application::workspace::ports::{
    WorkspaceSession, WorkspaceSessionFactory, WorkspaceUnavailable,
};
use crate::application::workspace::thread_metadata_service::ThreadMetadataRepository;
use catalyst_desktop_core::application::ports::placement_repository::PlacementRepository;
use catalyst_desktop_core::application::ports::project_repository::ProjectRepository;
use catalyst_desktop_core::infrastructure::sqlite::{
    WorkspaceDatabase, observation_repository::SqliteObservationRepository,
    placement_repository::SqlitePlacementRepository, project_repository::SqliteProjectRepository,
};
use std::collections::BTreeSet;
use std::sync::MutexGuard;

pub(crate) struct SqliteWorkspaceSessions(pub SharedDatabase);
impl WorkspaceSessionFactory for SqliteWorkspaceSessions {
    fn open(&self) -> Result<Box<dyn WorkspaceSession + '_>, WorkspaceUnavailable> {
        Ok(Box::new(SqliteWorkspaceSession(
            self.0.lock().map_err(|_| WorkspaceUnavailable)?,
        )))
    }
}
struct SqliteWorkspaceSession<'a>(MutexGuard<'a, WorkspaceDatabase>);
impl WorkspaceSession for SqliteWorkspaceSession<'_> {
    fn projects(&self) -> Box<dyn ProjectRepository + '_> {
        Box::new(SqliteProjectRepository::new(self.0.connection()))
    }
    fn placements(&self) -> Box<dyn PlacementRepository + '_> {
        Box::new(SqlitePlacementRepository::new(self.0.connection()))
    }
    fn thread_metadata(&self) -> Box<dyn ThreadMetadataRepository + '_> {
        Box::new(BorrowedThreadMetadataRepository::new(self.0.connection()))
    }
    fn observe_new_entries(
        &self,
        project_id: &str,
        relative_directory: &str,
        current_paths: &BTreeSet<String>,
    ) -> Result<Vec<String>, String> {
        SqliteObservationRepository::new(self.0.connection())
            .observe_new_entries(project_id, relative_directory, current_paths)
            .map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    #[test]
    fn request_retains_exclusive_storage_access_until_dropped() {
        let directory = tempfile::tempdir().unwrap();
        let database = Arc::new(Mutex::new(
            WorkspaceDatabase::open(directory.path().join("workspace.sqlite")).unwrap(),
        ));
        let sessions = SqliteWorkspaceSessions(Arc::clone(&database));
        let request = sessions.open().unwrap();
        assert!(database.try_lock().is_err());
        request.projects().list_projects().unwrap();
        assert!(database.try_lock().is_err());
        drop(request);
        assert!(database.try_lock().is_ok());
    }
}

use super::ports::*;
use super::repository_adapters::{ProjectFilesystemRef, SessionPlacements, SessionProjects};
use catalyst_desktop_core::application::file_tree_service::FileTreePage;
use catalyst_desktop_core::application::placement_service::{PlacementService, ThreadActivityPort};
use catalyst_desktop_core::application::ports::project_repository::ProjectFilesystem;
use catalyst_desktop_core::application::project_service::{ProjectService, ProjectServiceError};
use catalyst_desktop_core::domain::projects::{Project, ProjectId};
use std::collections::BTreeSet;
use std::sync::Arc;

pub(crate) struct WorkspaceService {
    sessions: Arc<dyn WorkspaceSessionFactory>,
    project_filesystem: Arc<dyn ProjectFilesystem + Send + Sync>,
    files: Arc<dyn WorkspaceFiles>,
    watchers: Arc<dyn WorkspaceWatchers>,
    activity: Arc<dyn ThreadActivityPort + Send + Sync>,
}
impl WorkspaceService {
    pub(crate) fn new(
        sessions: Arc<dyn WorkspaceSessionFactory>,
        project_filesystem: Arc<dyn ProjectFilesystem + Send + Sync>,
        files: Arc<dyn WorkspaceFiles>,
        watchers: Arc<dyn WorkspaceWatchers>,
        activity: Arc<dyn ThreadActivityPort + Send + Sync>,
    ) -> Self {
        Self {
            sessions,
            project_filesystem,
            files,
            watchers,
            activity,
        }
    }
    pub(crate) fn open(&self) -> Result<WorkspaceRequest<'_>, WorkspaceUnavailable> {
        Ok(WorkspaceRequest {
            session: self.sessions.open()?,
            service: self,
        })
    }
}

/// Dropping this object releases the complete request's storage boundary.
pub(crate) struct WorkspaceRequest<'a> {
    pub(crate) session: Box<dyn WorkspaceSession + 'a>,
    service: &'a WorkspaceService,
}

pub(crate) struct ObservedFilePage {
    pub page: FileTreePage,
    pub new_entries: Vec<String>,
}
#[derive(Debug)]
pub(crate) enum WorkspaceFileError {
    Project(ProjectServiceError),
    ProjectNotFound,
    Watch(String),
    List(String),
    Delete(String),
    Observation(String),
}

impl WorkspaceRequest<'_> {
    pub(crate) fn projects(&self) -> ProjectService<SessionProjects<'_>, ProjectFilesystemRef<'_>> {
        ProjectService::new(
            SessionProjects(self.session.projects()),
            ProjectFilesystemRef(self.service.project_filesystem.as_ref()),
        )
    }
    pub(crate) fn placements(
        &self,
    ) -> PlacementService<SessionPlacements<'_>, &dyn ThreadActivityPort> {
        PlacementService::new(
            SessionPlacements(self.session.placements()),
            self.service.activity.as_ref(),
        )
    }
    fn project(&self, project_id: &str) -> Result<Project, WorkspaceFileError> {
        self.projects()
            .list_projects()
            .map_err(WorkspaceFileError::Project)?
            .into_iter()
            .find(|project| project.id == ProjectId::new(project_id))
            .ok_or(WorkspaceFileError::ProjectNotFound)
    }
    pub(crate) fn list_files(
        &self,
        project_id: &str,
        relative_directory: &str,
        offset: usize,
        limit: usize,
    ) -> Result<ObservedFilePage, WorkspaceFileError> {
        let project = self.project(project_id)?;
        self.service
            .watchers
            .ensure(project_id, &project.root)
            .map_err(WorkspaceFileError::Watch)?;
        let page = self
            .service
            .files
            .list_directory(&project.root, relative_directory, offset, limit)
            .map_err(|error| WorkspaceFileError::List(error.to_string()))?;
        // Preserve the existing page-based observation and normalized path identity.
        let current_paths = page
            .entries
            .iter()
            .map(|entry| entry.relative_path.to_string_lossy().replace('\\', "/"))
            .collect::<BTreeSet<_>>();
        let new_entries = self
            .session
            .observe_new_entries(project_id, relative_directory, &current_paths)
            .map_err(WorkspaceFileError::Observation)?;
        Ok(ObservedFilePage { page, new_entries })
    }
    pub(crate) fn delete_file(
        &self,
        project_id: &str,
        relative: &str,
    ) -> Result<bool, WorkspaceFileError> {
        let project = self.project(project_id)?;
        self.service
            .files
            .delete_file(&project.root, relative)
            .map_err(|error| WorkspaceFileError::Delete(error.to_string()))
    }
    pub(crate) fn read_invalidation(
        &self,
        project_id: &str,
    ) -> Result<FileInvalidation, WorkspaceFileError> {
        let project = self.project(project_id)?;
        self.service
            .watchers
            .ensure(project_id, &project.root)
            .map_err(WorkspaceFileError::Watch)?;
        self.service
            .watchers
            .read(project_id)
            .map_err(WorkspaceFileError::Watch)
    }
}

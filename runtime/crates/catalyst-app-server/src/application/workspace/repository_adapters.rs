use catalyst_desktop_core::application::ports::placement_repository::*;
use catalyst_desktop_core::application::ports::project_repository::*;
use catalyst_desktop_core::domain::placements::{PlacementTarget, ThreadId, ThreadPlacement};
use catalyst_desktop_core::domain::projects::{Project, ProjectId};
use catalyst_desktop_core::domain::tasks::{Task, TaskId};
use std::path::{Path, PathBuf};

pub(crate) struct SessionProjects<'a>(pub Box<dyn ProjectRepository + 'a>);
impl ProjectRepository for SessionProjects<'_> {
    fn open_project(
        &self,
        project: &Project,
        client_request_id: &str,
    ) -> Result<Project, ProjectRepositoryError> {
        self.0.open_project(project, client_request_id)
    }
    fn list_projects(&self) -> Result<Vec<Project>, ProjectRepositoryError> {
        self.0.list_projects()
    }
    fn remove_project(
        &self,
        project_id: &ProjectId,
        client_request_id: &str,
        removed_at: i64,
    ) -> Result<ProjectId, ProjectRepositoryError> {
        self.0
            .remove_project(project_id, client_request_id, removed_at)
    }
    fn create_task(
        &self,
        task: &Task,
        client_request_id: &str,
    ) -> Result<Task, ProjectRepositoryError> {
        self.0.create_task(task, client_request_id)
    }
    fn get_task(&self, id: &TaskId) -> Result<Task, ProjectRepositoryError> {
        self.0.get_task(id)
    }
    fn list_tasks(&self, project_id: &ProjectId) -> Result<Vec<Task>, ProjectRepositoryError> {
        self.0.list_tasks(project_id)
    }
    fn rename_task(
        &self,
        id: &TaskId,
        title: &str,
        updated_at: i64,
    ) -> Result<Task, ProjectRepositoryError> {
        self.0.rename_task(id, title, updated_at)
    }
    fn move_task(
        &self,
        id: &TaskId,
        parent: Option<&TaskId>,
        updated_at: i64,
    ) -> Result<Task, ProjectRepositoryError> {
        self.0.move_task(id, parent, updated_at)
    }
    fn archive_task(
        &self,
        id: &TaskId,
        reparent_children_to: Option<&TaskId>,
        archive_descendants: bool,
        archived_at: i64,
    ) -> Result<(), ProjectRepositoryError> {
        self.0
            .archive_task(id, reparent_children_to, archive_descendants, archived_at)
    }
}
pub(crate) struct SessionPlacements<'a>(pub Box<dyn PlacementRepository + 'a>);
impl PlacementRepository for SessionPlacements<'_> {
    fn get_or_create(
        &self,
        thread_id: &ThreadId,
        created_at: i64,
    ) -> Result<ThreadPlacement, PlacementRepositoryError> {
        self.0.get_or_create(thread_id, created_at)
    }
    fn placements_for(
        &self,
        thread_ids: &[ThreadId],
        created_at: i64,
    ) -> Result<Vec<ThreadPlacement>, PlacementRepositoryError> {
        self.0.placements_for(thread_ids, created_at)
    }
    fn move_placement(
        &self,
        thread_id: &ThreadId,
        target: &PlacementTarget,
        expected_revision: i64,
        updated_at: i64,
    ) -> Result<ThreadPlacement, PlacementRepositoryError> {
        self.0
            .move_placement(thread_id, target, expected_revision, updated_at)
    }
}
pub(crate) struct ProjectFilesystemRef<'a>(pub &'a dyn ProjectFilesystem);
impl ProjectFilesystem for ProjectFilesystemRef<'_> {
    fn canonical_directory(&self, path: &Path) -> Result<PathBuf, ProjectFilesystemError> {
        self.0.canonical_directory(path)
    }
}

use crate::domain::projects::{Project, ProjectId};
use crate::domain::tasks::{Task, TaskId};
use std::path::{Path, PathBuf};
use thiserror::Error;

pub trait ProjectFilesystem {
    fn canonical_directory(&self, path: &Path) -> Result<PathBuf, ProjectFilesystemError>;
}

#[derive(Debug, Error)]
pub enum ProjectFilesystemError {
    #[error("project root is not an existing directory: {path}")]
    InvalidDirectory { path: PathBuf },
    #[error("project root could not be inspected: {path}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
}

pub trait ProjectRepository {
    fn open_project(
        &self,
        project: &Project,
        client_request_id: &str,
    ) -> Result<Project, ProjectRepositoryError>;
    fn list_projects(&self) -> Result<Vec<Project>, ProjectRepositoryError>;
    fn remove_project(
        &self,
        project_id: &ProjectId,
        client_request_id: &str,
        removed_at: i64,
    ) -> Result<ProjectId, ProjectRepositoryError>;
    fn create_task(
        &self,
        task: &Task,
        client_request_id: &str,
    ) -> Result<Task, ProjectRepositoryError>;
    fn get_task(&self, id: &TaskId) -> Result<Task, ProjectRepositoryError>;
    fn list_tasks(&self, project_id: &ProjectId) -> Result<Vec<Task>, ProjectRepositoryError>;
    fn rename_task(
        &self,
        id: &TaskId,
        title: &str,
        updated_at: i64,
    ) -> Result<Task, ProjectRepositoryError>;
    fn move_task(
        &self,
        id: &TaskId,
        parent: Option<&TaskId>,
        updated_at: i64,
    ) -> Result<Task, ProjectRepositoryError>;
    fn archive_task(
        &self,
        id: &TaskId,
        reparent_children_to: Option<&TaskId>,
        archive_descendants: bool,
        archived_at: i64,
    ) -> Result<(), ProjectRepositoryError>;
}

#[derive(Debug, Error)]
pub enum ProjectRepositoryError {
    #[error("project root is already open: {root}")]
    DuplicateProjectRoot { root: PathBuf },
    #[error("project not found: {0}")]
    ProjectNotFound(ProjectId),
    #[error("task not found: {0}")]
    TaskNotFound(TaskId),
    #[error("repository serialization failed")]
    Serialization(#[from] serde_json::Error),
    #[error("repository database operation failed")]
    Sqlite(#[from] rusqlite::Error),
}

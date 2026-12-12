use crate::application::ports::project_repository::{
    ProjectFilesystem, ProjectFilesystemError, ProjectRepository, ProjectRepositoryError,
};
use crate::domain::projects::{Project, ProjectId, ProjectName};
use crate::domain::tasks::{Task, TaskId, would_create_cycle};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use thiserror::Error;

pub struct ProjectService<R, F> {
    repository: R,
    filesystem: F,
}

pub struct OpenProjectCommand {
    pub id: ProjectId,
    pub name: ProjectName,
    pub root: PathBuf,
    pub client_request_id: String,
}

pub struct CreateTaskCommand {
    pub id: TaskId,
    pub project_id: ProjectId,
    pub parent_task_id: Option<TaskId>,
    pub title: String,
    pub client_request_id: String,
}

pub struct RenameTaskCommand {
    pub task_id: TaskId,
    pub title: String,
}

pub struct ArchiveTaskCommand {
    pub task_id: TaskId,
    pub strategy: Option<ArchiveTaskStrategy>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArchiveTaskStrategy {
    ReparentChildren,
    ArchiveSubtree,
}

#[derive(Debug, Error)]
pub enum ProjectServiceError {
    #[error("invalid project root: {path}")]
    InvalidProjectRoot { path: PathBuf },
    #[error("project root is already open: {root}")]
    ProjectRootAlreadyOpen { root: PathBuf },
    #[error("task parent belongs to another project")]
    CrossProjectTaskParent,
    #[error("task move would create a cycle")]
    TaskCycle,
    #[error("a non-empty task requires an explicit archive strategy")]
    ArchiveStrategyRequired,
    #[error("task title cannot be empty")]
    EmptyTaskTitle,
    #[error(transparent)]
    Repository(#[from] ProjectRepositoryError),
}

impl<R: ProjectRepository, F: ProjectFilesystem> ProjectService<R, F> {
    pub fn new(repository: R, filesystem: F) -> Self {
        Self {
            repository,
            filesystem,
        }
    }

    pub fn open_project(
        &self,
        command: OpenProjectCommand,
    ) -> Result<Project, ProjectServiceError> {
        let canonical_root = self
            .filesystem
            .canonical_directory(&command.root)
            .map_err(|error| invalid_root(command.root.clone(), error))?;
        let now = unix_timestamp();
        let project = Project {
            id: command.id,
            name: command.name,
            root: canonical_root,
            created_at: now,
            updated_at: now,
        };
        self.repository
            .open_project(&project, &command.client_request_id)
            .map_err(map_repository_error)
    }

    pub fn list_projects(&self) -> Result<Vec<Project>, ProjectServiceError> {
        self.repository.list_projects().map_err(Into::into)
    }

    pub fn remove_project(
        &self,
        project_id: &ProjectId,
        client_request_id: &str,
    ) -> Result<ProjectId, ProjectServiceError> {
        self.repository
            .remove_project(project_id, client_request_id, unix_timestamp())
            .map_err(Into::into)
    }

    pub fn create_task(&self, command: CreateTaskCommand) -> Result<Task, ProjectServiceError> {
        let title = command.title.trim().to_owned();
        if title.is_empty() {
            return Err(ProjectServiceError::EmptyTaskTitle);
        }
        if let Some(parent_id) = command.parent_task_id.as_ref() {
            let parent = self.repository.get_task(parent_id)?;
            if parent.project_id != command.project_id {
                return Err(ProjectServiceError::CrossProjectTaskParent);
            }
        }
        let now = unix_timestamp();
        self.repository
            .create_task(
                &Task {
                    id: command.id,
                    project_id: command.project_id,
                    parent_task_id: command.parent_task_id,
                    title,
                    archived_at: None,
                    created_at: now,
                    updated_at: now,
                },
                &command.client_request_id,
            )
            .map_err(Into::into)
    }

    pub fn list_tasks(&self, project_id: &ProjectId) -> Result<Vec<Task>, ProjectServiceError> {
        self.repository.list_tasks(project_id).map_err(Into::into)
    }

    pub fn rename_task(&self, command: RenameTaskCommand) -> Result<Task, ProjectServiceError> {
        let title = command.title.trim();
        if title.is_empty() {
            return Err(ProjectServiceError::EmptyTaskTitle);
        }
        self.repository
            .rename_task(&command.task_id, title, unix_timestamp())
            .map_err(Into::into)
    }

    pub fn move_task(
        &self,
        task_id: &TaskId,
        parent: Option<&TaskId>,
    ) -> Result<Task, ProjectServiceError> {
        let task = self.repository.get_task(task_id)?;
        let tasks = self.repository.list_tasks(&task.project_id)?;
        if let Some(parent_id) = parent {
            let parent_task = self.repository.get_task(parent_id)?;
            if parent_task.project_id != task.project_id {
                return Err(ProjectServiceError::CrossProjectTaskParent);
            }
        }
        if would_create_cycle(task_id, parent, &tasks) {
            return Err(ProjectServiceError::TaskCycle);
        }
        self.repository
            .move_task(task_id, parent, unix_timestamp())
            .map_err(Into::into)
    }

    pub fn archive_task(&self, command: ArchiveTaskCommand) -> Result<(), ProjectServiceError> {
        let task = self.repository.get_task(&command.task_id)?;
        let tasks = self.repository.list_tasks(&task.project_id)?;
        let has_children = tasks
            .iter()
            .any(|candidate| candidate.parent_task_id.as_ref() == Some(&task.id));
        if has_children && command.strategy.is_none() {
            return Err(ProjectServiceError::ArchiveStrategyRequired);
        }
        let (reparent_to, archive_descendants) = match command.strategy {
            Some(ArchiveTaskStrategy::ReparentChildren) => (task.parent_task_id.as_ref(), false),
            Some(ArchiveTaskStrategy::ArchiveSubtree) => (None, true),
            None => (None, false),
        };
        self.repository.archive_task(
            &task.id,
            reparent_to,
            archive_descendants,
            unix_timestamp(),
        )?;
        Ok(())
    }
}

fn invalid_root(path: PathBuf, _error: ProjectFilesystemError) -> ProjectServiceError {
    ProjectServiceError::InvalidProjectRoot { path }
}

fn map_repository_error(error: ProjectRepositoryError) -> ProjectServiceError {
    match error {
        ProjectRepositoryError::DuplicateProjectRoot { root } => {
            ProjectServiceError::ProjectRootAlreadyOpen { root }
        }
        other => ProjectServiceError::Repository(other),
    }
}

fn unix_timestamp() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

use catalyst_protocol::{
    FileInvalidationReadParams, FileInvalidationReadResponse, FileListParams, FileListResponse,
    FuzzyFileSearchParams, FuzzyFileSearchResponse, PlacementListParams, PlacementListResponse,
    PlacementMoveParams, PlacementMutationResponse, PlacementReadParams, PlacementReadResponse,
    PlacementSnapshot, ProjectListResponse, ProjectMutationResponse, ProjectOpenParams,
    ProjectRemoveParams, ProjectRemoveResponse, ProjectSnapshot, TaskArchiveParams,
    TaskArchiveResponse, TaskCreateParams, TaskListParams, TaskListResponse, TaskMoveParams,
    TaskMutationResponse, TaskRenameParams, TaskSnapshot,
};

use crate::conversation::require_id;
use crate::{CodexRuntimeSession, SessionError};

impl CodexRuntimeSession {
    pub async fn list_projects(&self) -> Result<ProjectListResponse, SessionError> {
        self.typed_request("catalyst/project/list", serde_json::json!({}))
            .await
    }

    pub async fn open_project(
        &self,
        params: ProjectOpenParams,
    ) -> Result<ProjectSnapshot, SessionError> {
        let project_id = params.id.clone();
        let response: ProjectMutationResponse =
            self.typed_request("catalyst/project/open", params).await?;
        require_id(&response.project.id, &project_id)?;
        Ok(response.project)
    }

    pub async fn remove_project(&self, params: ProjectRemoveParams) -> Result<(), SessionError> {
        let project_id = params.project_id.clone();
        let response: ProjectRemoveResponse = self
            .typed_request("catalyst/project/remove", params)
            .await?;
        require_id(&response.project_id, &project_id)
    }

    pub async fn list_tasks(&self, project_id: &str) -> Result<TaskListResponse, SessionError> {
        self.typed_request(
            "catalyst/task/list",
            TaskListParams {
                project_id: project_id.to_string(),
            },
        )
        .await
    }

    pub async fn create_task(
        &self,
        params: TaskCreateParams,
    ) -> Result<TaskSnapshot, SessionError> {
        let task_id = params.id.clone();
        let response: TaskMutationResponse =
            self.typed_request("catalyst/task/create", params).await?;
        require_id(&response.task.id, &task_id)?;
        Ok(response.task)
    }

    pub async fn rename_task(
        &self,
        params: TaskRenameParams,
    ) -> Result<TaskSnapshot, SessionError> {
        let task_id = params.task_id.clone();
        let response: TaskMutationResponse =
            self.typed_request("catalyst/task/rename", params).await?;
        require_id(&response.task.id, &task_id)?;
        Ok(response.task)
    }

    pub async fn move_task(&self, params: TaskMoveParams) -> Result<TaskSnapshot, SessionError> {
        let task_id = params.task_id.clone();
        let response: TaskMutationResponse =
            self.typed_request("catalyst/task/move", params).await?;
        require_id(&response.task.id, &task_id)?;
        Ok(response.task)
    }

    pub async fn archive_task(&self, params: TaskArchiveParams) -> Result<(), SessionError> {
        let task_id = params.task_id.clone();
        let response: TaskArchiveResponse =
            self.typed_request("catalyst/task/archive", params).await?;
        require_id(&response.task_id, &task_id)
    }

    pub async fn read_placement(&self, thread_id: &str) -> Result<PlacementSnapshot, SessionError> {
        let response: PlacementReadResponse = self
            .typed_request(
                "catalyst/placement/read",
                PlacementReadParams::new(thread_id),
            )
            .await?;
        require_id(&response.placement.thread_id, thread_id)?;
        Ok(response.placement)
    }

    pub async fn list_placements(
        &self,
        thread_ids: Vec<String>,
    ) -> Result<PlacementListResponse, SessionError> {
        self.typed_request(
            "catalyst/placement/list",
            PlacementListParams { thread_ids },
        )
        .await
    }

    pub async fn move_placement(
        &self,
        params: PlacementMoveParams,
    ) -> Result<PlacementSnapshot, SessionError> {
        let thread_id = params.thread_id.clone();
        let response: PlacementMutationResponse = self
            .typed_request("catalyst/placement/move", params)
            .await?;
        require_id(&response.placement.thread_id, &thread_id)?;
        Ok(response.placement)
    }

    pub async fn list_files(
        &self,
        params: FileListParams,
    ) -> Result<FileListResponse, SessionError> {
        if params.project_id.is_empty()
            || params.limit == 0
            || params.limit > 200
            || !valid_relative_path(&params.relative_directory, true)
        {
            return Err(SessionError::InvalidResponse);
        }
        let response: FileListResponse = self.typed_request("catalyst/file/list", params).await?;
        if response.entries.len() > 200
            || response.entries.iter().any(|entry| {
                !valid_relative_path(&entry.relative_path, false)
                    || entry.name.is_empty()
                    || entry.name.contains(['/', '\\', '\0'])
            })
            || response
                .new_entries
                .iter()
                .any(|path| !valid_relative_path(path, false))
        {
            return Err(SessionError::InvalidResponse);
        }
        Ok(response)
    }

    pub async fn read_file_invalidations(
        &self,
        project_id: &str,
    ) -> Result<FileInvalidationReadResponse, SessionError> {
        if project_id.is_empty() {
            return Err(SessionError::InvalidResponse);
        }
        let mut response: FileInvalidationReadResponse = self
            .typed_request(
                "catalyst/file/invalidation/read",
                FileInvalidationReadParams {
                    project_id: project_id.to_string(),
                },
            )
            .await?;
        if response
            .changed_paths
            .iter()
            .any(|path| !valid_relative_path(path, false) && !rejected_only_as_hidden(path))
        {
            return Err(SessionError::InvalidResponse);
        }
        if response.changed_paths.len() > 10_000
            || response
                .changed_paths
                .iter()
                .any(|path| !valid_relative_path(path, false))
        {
            // Hidden entries and oversized batches degrade to the protocol's own full rescan
            // instead of failing the response: the watcher keeps replaying its latest
            // invalidation, so rejecting one would otherwise stall the file tree for good.
            tracing::warn!(
                code = "file_invalidations_degraded_to_full_rescan",
                changed_paths = response.changed_paths.len()
            );
            response.changed_paths.clear();
            response.full_rescan = true;
        }
        Ok(response)
    }

    pub async fn fuzzy_file_search(
        &self,
        query: String,
        roots: Vec<String>,
    ) -> Result<FuzzyFileSearchResponse, SessionError> {
        let unique_roots = roots.iter().collect::<BTreeSet<_>>();
        if query.trim().is_empty()
            || query.len() > 256
            || roots.is_empty()
            || roots.len() > 200
            || unique_roots.len() != roots.len()
            || roots
                .iter()
                .any(|root| root.contains('\0') || !Path::new(root).is_absolute())
        {
            return Err(SessionError::InvalidResponse);
        }
        let allowed_roots = unique_roots.into_iter().cloned().collect::<BTreeSet<_>>();
        let response: FuzzyFileSearchResponse = self
            .typed_request(
                "fuzzyFileSearch",
                FuzzyFileSearchParams {
                    query,
                    roots,
                    cancellation_token: None,
                },
            )
            .await?;
        if response.files.len() > 200
            || response.files.iter().any(|file| {
                !allowed_roots.contains(file.root.as_str())
                    || file.file_name.is_empty()
                    || file.file_name.contains(['/', '\\', '\0'])
                    || !valid_native_relative_path(&file.path)
            })
        {
            return Err(SessionError::InvalidResponse);
        }
        Ok(response)
    }
}

fn valid_native_relative_path(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 4096
        && !value.contains('\0')
        && !Path::new(value).is_absolute()
        && Path::new(value)
            .components()
            .all(|component| match component {
                std::path::Component::Normal(segment) => segment
                    .to_str()
                    .is_some_and(|segment| !segment.is_empty() && !segment.starts_with('.')),
                _ => false,
            })
}

/// Whether the only reason this path fails validation is that it names a hidden entry.
///
/// Hidden entries exist on disk but are never listed, so folding them into a full rescan is
/// safe. Paths that escape the root or are otherwise malformed stay protocol violations.
fn rejected_only_as_hidden(value: &str) -> bool {
    !value.is_empty()
        && !value.contains(['\0', '\\'])
        && !value.starts_with('/')
        && !value.ends_with('/')
        && value.as_bytes().get(1) != Some(&b':')
        && value
            .split('/')
            .all(|segment| !segment.is_empty() && segment != "." && segment != "..")
}

pub(crate) fn valid_relative_path(value: &str, allow_empty: bool) -> bool {
    if value.is_empty() {
        return allow_empty;
    }
    !value.contains(['\0', '\\'])
        && !value.starts_with('/')
        && !value.ends_with('/')
        && value.as_bytes().get(1) != Some(&b':')
        && !value.split('/').any(|segment| {
            segment.is_empty() || segment == "." || segment == ".." || segment.starts_with('.')
        })
}
use std::collections::BTreeSet;
use std::path::Path;

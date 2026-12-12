use catalyst_app_server_protocol::{
    PlacementSnapshot, PlacementTargetSnapshot, ProjectSnapshot, TaskSnapshot,
};
use catalyst_desktop_core::application::placement_service::PlacementServiceError;
use catalyst_desktop_core::application::project_service::ProjectServiceError;
use catalyst_desktop_core::domain::placements::{PlacementTarget, ThreadPlacement};
use catalyst_desktop_core::domain::projects::{Project, ProjectId};
use catalyst_desktop_core::domain::tasks::{Task, TaskId};
use codex_app_server_protocol::JSONRPCErrorError;

pub(super) fn project_snapshot(project: Project) -> ProjectSnapshot {
    ProjectSnapshot {
        id: project.id.as_str().to_string(),
        name: project.name.as_str().to_string(),
        root: project.root.to_string_lossy().into_owned(),
        created_at: project.created_at,
        updated_at: project.updated_at,
    }
}

pub(super) fn task_snapshot(task: Task) -> TaskSnapshot {
    TaskSnapshot {
        id: task.id.as_str().to_string(),
        project_id: task.project_id.as_str().to_string(),
        parent_task_id: task.parent_task_id.map(|id| id.as_str().to_string()),
        title: task.title,
        archived_at: task.archived_at,
        created_at: task.created_at,
        updated_at: task.updated_at,
    }
}

pub(super) fn placement_target(target: PlacementTargetSnapshot) -> PlacementTarget {
    match target {
        PlacementTargetSnapshot::Temporary => PlacementTarget::Temporary,
        PlacementTargetSnapshot::ProjectRoot { project_id } => {
            PlacementTarget::ProjectRoot(ProjectId::new(project_id))
        }
        PlacementTargetSnapshot::Task {
            project_id,
            task_id,
        } => PlacementTarget::Task {
            project_id: ProjectId::new(project_id),
            task_id: TaskId::new(task_id),
        },
    }
}

pub(super) fn placement_snapshot(placement: ThreadPlacement) -> PlacementSnapshot {
    let target = match placement.target {
        PlacementTarget::Temporary => PlacementTargetSnapshot::Temporary,
        PlacementTarget::ProjectRoot(project_id) => PlacementTargetSnapshot::ProjectRoot {
            project_id: project_id.as_str().to_string(),
        },
        PlacementTarget::Task {
            project_id,
            task_id,
        } => PlacementTargetSnapshot::Task {
            project_id: project_id.as_str().to_string(),
            task_id: task_id.as_str().to_string(),
        },
    };
    PlacementSnapshot {
        thread_id: placement.thread_id.as_str().to_string(),
        target,
        revision: placement.revision,
        updated_at: placement.updated_at,
    }
}

pub(super) fn project_error(error: ProjectServiceError) -> JSONRPCErrorError {
    workspace_error("workspace_operation_failed", error.to_string(), None)
}

pub(super) fn placement_error(error: PlacementServiceError) -> JSONRPCErrorError {
    match error {
        PlacementServiceError::RevisionConflict { current } => workspace_error(
            "revision_conflict",
            "Placement was changed by another operation.".into(),
            serde_json::to_value(placement_snapshot(current)).ok(),
        ),
        other => workspace_error("workspace_operation_failed", other.to_string(), None),
    }
}

pub(super) fn invalid_workspace_params() -> JSONRPCErrorError {
    workspace_error(
        "invalid_workspace_params",
        "Invalid workspace parameters.".into(),
        None,
    )
}

pub(super) fn internal_workspace_error() -> JSONRPCErrorError {
    workspace_error(
        "workspace_unavailable",
        "Workspace state is unavailable.".into(),
        None,
    )
}

pub(super) fn workspace_error(
    code: &str,
    message: String,
    current: Option<serde_json::Value>,
) -> JSONRPCErrorError {
    let mut data = serde_json::json!({"code": code});
    if let Some(current) = current {
        data["current"] = current;
    }
    JSONRPCErrorError {
        code: -32000,
        message,
        data: Some(data),
    }
}

pub(super) fn workspace_file_error(
    error: crate::application::workspace::workspace_service::WorkspaceFileError,
) -> JSONRPCErrorError {
    use crate::application::workspace::workspace_service::WorkspaceFileError;
    match error {
        WorkspaceFileError::Project(error) => project_error(error),
        WorkspaceFileError::ProjectNotFound => {
            workspace_error("project_not_found", "Project was not found.".into(), None)
        }
        WorkspaceFileError::Watch(message) => {
            workspace_error("workspace_watch_failed", message, None)
        }
        WorkspaceFileError::List(message) => workspace_error("file_tree_failed", message, None),
        WorkspaceFileError::Delete(message) => workspace_error("file_delete_failed", message, None),
        WorkspaceFileError::Observation(message) => {
            workspace_error("file_observation_failed", message, None)
        }
    }
}

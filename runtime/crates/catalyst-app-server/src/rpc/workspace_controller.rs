use std::sync::atomic::{AtomicU64, Ordering};

use catalyst_app_server_protocol::*;
use catalyst_desktop_core::application::file_tree_service::FileEntryKind;
use catalyst_desktop_core::application::placement_service::MovePlacementCommand;
use catalyst_desktop_core::application::project_service::{
    ArchiveTaskCommand, ArchiveTaskStrategy, CreateTaskCommand, OpenProjectCommand,
    RenameTaskCommand,
};
use catalyst_desktop_core::domain::placements::ThreadId;
use catalyst_desktop_core::domain::projects::{ProjectId, ProjectName};
use catalyst_desktop_core::domain::tasks::TaskId;
use std::collections::BTreeSet;

use super::router::{CatalystRpcFuture, CatalystRpcHandler};
use super::support::{ensure_no_params, parse_params, serialize};
use super::thread_metadata;
use super::workspace_presenter::workspace_file_error;
use super::workspace_presenter::{
    internal_workspace_error, invalid_workspace_params, placement_error, placement_snapshot,
    placement_target, project_error, project_snapshot, task_snapshot,
};
use crate::application::workspace::thread_metadata_service::ThreadMetadataService;
use crate::application::workspace::workspace_service::WorkspaceService;

const METHODS: &[&str] = &[
    PROJECT_LIST_METHOD,
    PROJECT_OPEN_METHOD,
    PROJECT_REMOVE_METHOD,
    TASK_CREATE_METHOD,
    TASK_LIST_METHOD,
    TASK_RENAME_METHOD,
    TASK_MOVE_METHOD,
    TASK_ARCHIVE_METHOD,
    PLACEMENT_MOVE_METHOD,
    PLACEMENT_READ_METHOD,
    PLACEMENT_LIST_METHOD,
    FILE_LIST_METHOD,
    FILE_DELETE_METHOD,
    FILE_INVALIDATION_READ_METHOD,
    THREAD_METADATA_LIST_METHOD,
    THREAD_PIN_UPDATE_METHOD,
];

pub(crate) struct WorkspaceController {
    service: WorkspaceService,
    event_sequence: AtomicU64,
}
impl std::fmt::Debug for WorkspaceController {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("WorkspaceController")
            .finish_non_exhaustive()
    }
}
impl WorkspaceController {
    pub(crate) fn new(service: WorkspaceService) -> Self {
        Self {
            service,
            event_sequence: AtomicU64::new(0),
        }
    }
    fn next_sequence(&self) -> u64 {
        self.event_sequence.fetch_add(1, Ordering::SeqCst) + 1
    }
}

impl CatalystRpcHandler for WorkspaceController {
    fn methods(&self) -> &'static [&'static str] {
        METHODS
    }

    fn handle<'a>(
        &'a self,
        _context: &'a codex_app_server::AppServerRpcContext,
        method: &'a str,
        params: Option<serde_json::Value>,
    ) -> CatalystRpcFuture<'a> {
        Box::pin(async move {
            // Open before parsing to preserve storage-error precedence and request serialization.
            let workspace = self
                .service
                .open()
                .map_err(|_| internal_workspace_error())?;
            let projects = workspace.projects();
            match method {
                PROJECT_LIST_METHOD => {
                    ensure_no_params(params)?;
                    let projects = projects
                        .list_projects()
                        .map_err(project_error)?
                        .into_iter()
                        .map(project_snapshot)
                        .collect();
                    serialize(ProjectListResponse { projects })
                }
                PROJECT_OPEN_METHOD => {
                    let request: ProjectOpenParams = parse_params(params)?;
                    let name =
                        ProjectName::new(request.name).map_err(|_| invalid_workspace_params())?;
                    let project = projects
                        .open_project(OpenProjectCommand {
                            id: ProjectId::new(request.id),
                            name,
                            root: request.root.into(),
                            client_request_id: request.client_request_id,
                        })
                        .map_err(project_error)?;
                    serialize(ProjectMutationResponse {
                        project: project_snapshot(project),
                        event_sequence: self.next_sequence(),
                    })
                }
                PROJECT_REMOVE_METHOD => {
                    let request: ProjectRemoveParams = parse_params(params)?;
                    let project_id = projects
                        .remove_project(
                            &ProjectId::new(request.project_id),
                            &request.client_request_id,
                        )
                        .map_err(project_error)?;
                    serialize(ProjectRemoveResponse {
                        project_id: project_id.as_str().to_string(),
                        event_sequence: self.next_sequence(),
                    })
                }
                TASK_CREATE_METHOD => {
                    let request: TaskCreateParams = parse_params(params)?;
                    let task = projects
                        .create_task(CreateTaskCommand {
                            id: TaskId::new(request.id),
                            project_id: ProjectId::new(request.project_id),
                            parent_task_id: request.parent_task_id.map(TaskId::new),
                            title: request.title,
                            client_request_id: request.client_request_id,
                        })
                        .map_err(project_error)?;
                    serialize(TaskMutationResponse {
                        task: task_snapshot(task),
                        event_sequence: self.next_sequence(),
                    })
                }
                TASK_LIST_METHOD => {
                    let request: TaskListParams = parse_params(params)?;
                    let tasks = projects
                        .list_tasks(&ProjectId::new(request.project_id))
                        .map_err(project_error)?
                        .into_iter()
                        .map(task_snapshot)
                        .collect();
                    serialize(TaskListResponse { tasks })
                }
                TASK_RENAME_METHOD => {
                    let request: TaskRenameParams = parse_params(params)?;
                    let task = projects
                        .rename_task(RenameTaskCommand {
                            task_id: TaskId::new(request.task_id),
                            title: request.title,
                        })
                        .map_err(project_error)?;
                    serialize(TaskMutationResponse {
                        task: task_snapshot(task),
                        event_sequence: self.next_sequence(),
                    })
                }
                TASK_MOVE_METHOD => {
                    let request: TaskMoveParams = parse_params(params)?;
                    let task = projects
                        .move_task(
                            &TaskId::new(request.task_id),
                            request.parent_task_id.as_deref().map(TaskId::new).as_ref(),
                        )
                        .map_err(project_error)?;
                    serialize(TaskMutationResponse {
                        task: task_snapshot(task),
                        event_sequence: self.next_sequence(),
                    })
                }
                TASK_ARCHIVE_METHOD => {
                    let request: TaskArchiveParams = parse_params(params)?;
                    let task_id = TaskId::new(request.task_id);
                    projects
                        .archive_task(ArchiveTaskCommand {
                            task_id: task_id.clone(),
                            strategy: request.strategy.map(|strategy| match strategy {
                                TaskArchiveStrategy::ReparentChildren => {
                                    ArchiveTaskStrategy::ReparentChildren
                                }
                                TaskArchiveStrategy::ArchiveSubtree => {
                                    ArchiveTaskStrategy::ArchiveSubtree
                                }
                            }),
                        })
                        .map_err(project_error)?;
                    serialize(TaskArchiveResponse {
                        task_id: task_id.as_str().to_string(),
                        event_sequence: self.next_sequence(),
                    })
                }
                FILE_LIST_METHOD => {
                    let request: FileListParams = parse_params(params)?;
                    let observed = workspace
                        .list_files(
                            &request.project_id,
                            &request.relative_directory,
                            request.offset,
                            request.limit,
                        )
                        .map_err(workspace_file_error)?;
                    let page = observed.page;
                    let entries = page
                        .entries
                        .into_iter()
                        .map(|entry| FileEntrySnapshot {
                            relative_path: entry.relative_path.to_string_lossy().replace('\\', "/"),
                            name: entry.name,
                            kind: match entry.kind {
                                FileEntryKind::File => FileEntryKindSnapshot::File,
                                FileEntryKind::Directory => FileEntryKindSnapshot::Directory,
                            },
                            size: entry.size,
                            modified_at: entry.modified_at,
                        })
                        .collect::<Vec<_>>();
                    serialize(FileListResponse {
                        entries,
                        new_entries: observed.new_entries,
                        next_offset: page.next_offset,
                        revision: page.revision,
                    })
                }
                FILE_DELETE_METHOD => {
                    let request: FileDeleteParams = parse_params(params)?;
                    let deleted = workspace
                        .delete_file(&request.project_id, &request.relative_path)
                        .map_err(workspace_file_error)?;
                    serialize(FileDeleteResponse {
                        project_id: request.project_id,
                        relative_path: request.relative_path,
                        deleted,
                    })
                }
                FILE_INVALIDATION_READ_METHOD => {
                    let request: FileInvalidationReadParams = parse_params(params)?;
                    let invalidation = workspace
                        .read_invalidation(&request.project_id)
                        .map_err(workspace_file_error)?;
                    serialize(FileInvalidationReadResponse {
                        revision: invalidation.revision,
                        changed_paths: invalidation.changed_paths,
                        full_rescan: invalidation.full_rescan,
                    })
                }
                THREAD_METADATA_LIST_METHOD => {
                    let request: ThreadMetadataListParams = parse_params(params)?;
                    let repository = workspace.session.thread_metadata();
                    serialize(thread_metadata::list(
                        &ThreadMetadataService::new(repository.as_ref()),
                        request,
                    )?)
                }
                THREAD_PIN_UPDATE_METHOD => {
                    let request: ThreadPinUpdateParams = parse_params(params)?;
                    let repository = workspace.session.thread_metadata();
                    serialize(thread_metadata::update_pin(
                        &ThreadMetadataService::new(repository.as_ref()),
                        request,
                    )?)
                }
                PLACEMENT_MOVE_METHOD => {
                    let request: PlacementMoveParams = parse_params(params)?;
                    let placements = workspace.placements();
                    let thread_id = ThreadId::new(request.thread_id);
                    placements
                        .placement_for(&thread_id)
                        .map_err(placement_error)?;
                    let placement = placements
                        .move_placement(MovePlacementCommand {
                            thread_id,
                            target: placement_target(request.target),
                            expected_revision: request.expected_revision,
                        })
                        .map_err(placement_error)?;
                    serialize(PlacementMutationResponse {
                        placement: placement_snapshot(placement),
                        event_sequence: self.next_sequence(),
                    })
                }
                PLACEMENT_READ_METHOD => {
                    let request: PlacementReadParams = parse_params(params)?;
                    let placements = workspace.placements();
                    let placement = placements
                        .placement_for(&ThreadId::new(request.thread_id))
                        .map_err(placement_error)?;
                    serialize(PlacementReadResponse {
                        placement: placement_snapshot(placement),
                    })
                }
                PLACEMENT_LIST_METHOD => {
                    let request: PlacementListParams = parse_params(params)?;
                    let unique = request.thread_ids.iter().collect::<BTreeSet<_>>();
                    if request.thread_ids.len() > 2_000
                        || unique.len() != request.thread_ids.len()
                        || request
                            .thread_ids
                            .iter()
                            .any(|thread_id| thread_id.trim().is_empty())
                    {
                        return Err(invalid_workspace_params());
                    }
                    let thread_ids = request
                        .thread_ids
                        .into_iter()
                        .map(ThreadId::new)
                        .collect::<Vec<_>>();
                    let placements = workspace
                        .placements()
                        .placements_for(&thread_ids)
                        .map_err(placement_error)?
                        .into_iter()
                        .map(placement_snapshot)
                        .collect();
                    serialize(PlacementListResponse { placements })
                }
                _ => unreachable!("router dispatched an unregistered workspace method"),
            }
        })
    }
}

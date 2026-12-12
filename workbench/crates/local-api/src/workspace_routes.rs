use axum::extract::rejection::QueryRejection;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::conversation_routes::{
    durable_mutation_with_id_fingerprint_event, mutation_with_id_event, query, request_id,
    request_id_required,
};
use crate::{
    ApiCommand, ApiState, FileRootTargetResource, PlacementMoveRequest, ProjectOpenRequest,
    StableErrorBody, TaskArchiveRequest, TaskCreateRequest, TaskMoveRequest, TaskRenameRequest,
    stable_error,
};

#[derive(Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct FileListQuery {
    directory: String,
    offset: usize,
    limit: usize,
}

impl Default for FileListQuery {
    fn default() -> Self {
        Self {
            directory: String::new(),
            offset: 0,
            limit: 200,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct FileSearchQuery {
    q: String,
    #[serde(default = "default_search_limit")]
    limit: usize,
}

const fn default_search_limit() -> usize {
    50
}

pub(crate) fn workspace_routes() -> Router<ApiState> {
    Router::new()
        .route("/v1/projects", get(project_list).post(project_open))
        .route(
            "/v1/projects/{project_id}",
            post(method_not_allowed).delete(project_remove),
        )
        .route("/v1/projects/{project_id}/files", get(file_list))
        .route(
            "/v1/projects/{project_id}/file-invalidations",
            get(file_invalidations),
        )
        .route("/v1/projects/{project_id}/file-search", get(file_search))
        .route("/v1/file-roots/{kind}/{id}/files", get(file_root_list))
        .route(
            "/v1/file-roots/{kind}/{id}/file-invalidations",
            get(file_root_invalidations),
        )
        .route(
            "/v1/file-roots/{kind}/{id}/file-search",
            get(file_root_search),
        )
        .route("/v1/file-roots/{kind}/{id}/host-root", get(file_root_host))
        .route(
            "/v1/projects/{project_id}/tasks",
            get(task_list).post(task_create),
        )
        .route("/v1/tasks/{task_id}/rename", post(task_rename))
        .route("/v1/tasks/{task_id}/move", post(task_move))
        .route("/v1/tasks/{task_id}/archive", post(task_archive))
        .route(
            "/v1/threads/{thread_id}/placement",
            get(placement_read).post(placement_move),
        )
}

async fn method_not_allowed() -> http::StatusCode {
    http::StatusCode::METHOD_NOT_ALLOWED
}

async fn project_list(State(state): State<ApiState>) -> Response {
    query(&state, ApiCommand::ProjectList).await
}

async fn project_open(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Json(request): Json<ProjectOpenRequest>,
) -> Response {
    let Some(client_request_id) = request_id(&headers) else {
        return request_id_required();
    };
    let project_id = request.id.clone();
    let intent_fingerprint = workspace_intent_fingerprint(
        "catalyst.project.open.v1",
        &[&request.id, &request.name, &request.root],
    );
    let scope = format!("project.open:{project_id}");
    durable_mutation_with_id_fingerprint_event(
        &state,
        &scope,
        client_request_id.clone(),
        &intent_fingerprint,
        ApiCommand::ProjectOpen {
            client_request_id,
            intent_fingerprint: intent_fingerprint.clone(),
            request,
        },
        Some((
            "workspace.updated",
            serde_json::json!({"scope": "project", "projectId": project_id}),
        )),
    )
    .await
}

async fn project_remove(
    State(state): State<ApiState>,
    Path(project_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let Some(client_request_id) = request_id(&headers) else {
        return request_id_required();
    };
    let intent_fingerprint =
        workspace_intent_fingerprint("catalyst.project.remove.v1", &[&project_id]);
    durable_mutation_with_id_fingerprint_event(
        &state,
        &format!("project.remove:{project_id}"),
        client_request_id.clone(),
        &intent_fingerprint,
        ApiCommand::ProjectRemove {
            client_request_id,
            intent_fingerprint: intent_fingerprint.clone(),
            project_id: project_id.clone(),
        },
        Some((
            "workspace.updated",
            serde_json::json!({"scope": "project", "projectId": project_id}),
        )),
    )
    .await
}

async fn file_list(
    State(state): State<ApiState>,
    Path(project_id): Path<String>,
    params: Result<Query<FileListQuery>, QueryRejection>,
) -> Response {
    let Ok(Query(params)) = params else {
        return invalid_file_request();
    };
    if !valid_id(&project_id)
        || params.limit == 0
        || params.limit > 200
        || !valid_relative_path(&params.directory, true)
    {
        return invalid_file_request();
    }
    query(
        &state,
        ApiCommand::FileRootList {
            target: FileRootTargetResource::Project { project_id },
            directory: params.directory,
            offset: params.offset,
            limit: params.limit,
        },
    )
    .await
}

async fn file_invalidations(
    State(state): State<ApiState>,
    Path(project_id): Path<String>,
) -> Response {
    if !valid_id(&project_id) {
        return invalid_file_request();
    }
    query(
        &state,
        ApiCommand::FileRootInvalidations {
            target: FileRootTargetResource::Project { project_id },
        },
    )
    .await
}

async fn file_search(
    State(state): State<ApiState>,
    Path(project_id): Path<String>,
    params: Result<Query<FileSearchQuery>, QueryRejection>,
) -> Response {
    let Ok(Query(params)) = params else {
        return invalid_file_request();
    };
    if !valid_id(&project_id)
        || params.q.trim().is_empty()
        || params.q.len() > 256
        || params.limit == 0
        || params.limit > 200
    {
        return invalid_file_request();
    }
    query(
        &state,
        ApiCommand::FileRootSearch {
            target: FileRootTargetResource::Project { project_id },
            query: params.q,
            limit: params.limit,
        },
    )
    .await
}

async fn file_root_list(
    State(state): State<ApiState>,
    Path((kind, id)): Path<(String, String)>,
    params: Result<Query<FileListQuery>, QueryRejection>,
) -> Response {
    let Some(target) = file_root_target(&kind, id) else {
        return invalid_file_request();
    };
    let Ok(Query(params)) = params else {
        return invalid_file_request();
    };
    if params.limit == 0 || params.limit > 200 || !valid_relative_path(&params.directory, true) {
        return invalid_file_request();
    }
    query(
        &state,
        ApiCommand::FileRootList {
            target,
            directory: params.directory,
            offset: params.offset,
            limit: params.limit,
        },
    )
    .await
}

async fn file_root_invalidations(
    State(state): State<ApiState>,
    Path((kind, id)): Path<(String, String)>,
) -> Response {
    let Some(target) = file_root_target(&kind, id) else {
        return invalid_file_request();
    };
    query(&state, ApiCommand::FileRootInvalidations { target }).await
}

async fn file_root_search(
    State(state): State<ApiState>,
    Path((kind, id)): Path<(String, String)>,
    params: Result<Query<FileSearchQuery>, QueryRejection>,
) -> Response {
    let Some(target) = file_root_target(&kind, id) else {
        return invalid_file_request();
    };
    let Ok(Query(params)) = params else {
        return invalid_file_request();
    };
    if params.q.trim().is_empty() || params.q.len() > 256 || params.limit == 0 || params.limit > 200
    {
        return invalid_file_request();
    }
    query(
        &state,
        ApiCommand::FileRootSearch {
            target,
            query: params.q,
            limit: params.limit,
        },
    )
    .await
}

async fn file_root_host(
    State(state): State<ApiState>,
    Path((kind, id)): Path<(String, String)>,
) -> Response {
    let Some(target) = file_root_target(&kind, id) else {
        return invalid_file_request();
    };
    query(&state, ApiCommand::ResolveFileRootHost { target }).await
}

fn file_root_target(kind: &str, id: String) -> Option<FileRootTargetResource> {
    if !valid_id(&id) {
        return None;
    }
    match kind {
        "thread" => Some(FileRootTargetResource::ThreadWorkspace { thread_id: id }),
        "project" => Some(FileRootTargetResource::Project { project_id: id }),
        _ => None,
    }
}

async fn task_list(State(state): State<ApiState>, Path(project_id): Path<String>) -> Response {
    query(&state, ApiCommand::TaskList { project_id }).await
}

async fn task_create(
    State(state): State<ApiState>,
    Path(project_id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<TaskCreateRequest>,
) -> Response {
    let Some(client_request_id) = request_id(&headers) else {
        return request_id_required();
    };
    let task_id = request.id.clone();
    let parent_kind = if request.parent_task_id.is_some() {
        "some"
    } else {
        "none"
    };
    let parent_task_id = request.parent_task_id.as_deref().unwrap_or("");
    let intent_fingerprint = workspace_intent_fingerprint(
        "catalyst.task.create.v1",
        &[
            &project_id,
            &request.id,
            parent_kind,
            parent_task_id,
            &request.title,
        ],
    );
    durable_mutation_with_id_fingerprint_event(
        &state,
        &format!("task.create:{project_id}"),
        client_request_id.clone(),
        &intent_fingerprint,
        ApiCommand::TaskCreate {
            client_request_id,
            intent_fingerprint: intent_fingerprint.clone(),
            project_id: project_id.clone(),
            request,
        },
        Some((
            "workspace.updated",
            serde_json::json!({
                "scope": "task", "projectId": project_id, "taskId": task_id
            }),
        )),
    )
    .await
}

fn workspace_intent_fingerprint(domain: &str, fields: &[&str]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(domain.as_bytes());
    for field in fields {
        hasher.update(u64::try_from(field.len()).unwrap_or(u64::MAX).to_be_bytes());
        hasher.update(field.as_bytes());
    }
    format!("sha256:{:x}", hasher.finalize())
}

async fn task_rename(
    State(state): State<ApiState>,
    Path(task_id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<TaskRenameRequest>,
) -> Response {
    task_mutation(
        state,
        headers,
        task_id,
        "rename",
        request,
        |task_id, request| ApiCommand::TaskRename { task_id, request },
    )
    .await
}

async fn task_move(
    State(state): State<ApiState>,
    Path(task_id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<TaskMoveRequest>,
) -> Response {
    task_mutation(
        state,
        headers,
        task_id,
        "move",
        request,
        |task_id, request| ApiCommand::TaskMove { task_id, request },
    )
    .await
}

async fn task_archive(
    State(state): State<ApiState>,
    Path(task_id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<TaskArchiveRequest>,
) -> Response {
    task_mutation(
        state,
        headers,
        task_id,
        "archive",
        request,
        |task_id, request| ApiCommand::TaskArchive { task_id, request },
    )
    .await
}

async fn task_mutation<T>(
    state: ApiState,
    headers: HeaderMap,
    task_id: String,
    action: &'static str,
    request: T,
    command: impl FnOnce(String, T) -> ApiCommand,
) -> Response {
    let Some(client_request_id) = request_id(&headers) else {
        return request_id_required();
    };
    mutation_with_id_event(
        &state,
        &format!("task.{action}:{task_id}"),
        client_request_id,
        command(task_id.clone(), request),
        Some((
            "workspace.updated",
            serde_json::json!({"scope": "task", "taskId": task_id}),
        )),
    )
    .await
}

async fn placement_read(State(state): State<ApiState>, Path(thread_id): Path<String>) -> Response {
    query(&state, ApiCommand::PlacementRead { thread_id }).await
}

async fn placement_move(
    State(state): State<ApiState>,
    Path(thread_id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<PlacementMoveRequest>,
) -> Response {
    let Some(client_request_id) = request_id(&headers) else {
        return request_id_required();
    };
    mutation_with_id_event(
        &state,
        &format!("placement.move:{thread_id}"),
        client_request_id.clone(),
        ApiCommand::PlacementMove {
            client_request_id,
            thread_id: thread_id.clone(),
            request,
        },
        Some((
            "workspace.updated",
            serde_json::json!({"scope": "placement", "threadId": thread_id}),
        )),
    )
    .await
}

fn valid_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 256 && !value.contains(['/', '\\', '\0'])
}

fn valid_relative_path(value: &str, allow_empty: bool) -> bool {
    if value.is_empty() {
        return allow_empty;
    }
    if value.len() > 4096
        || value.starts_with('/')
        || value.ends_with('/')
        || value.contains(['\\', '\0'])
        || value.as_bytes().get(1) == Some(&b':')
    {
        return false;
    }
    value.split('/').all(|segment| {
        !segment.is_empty() && segment != "." && segment != ".." && !segment.starts_with('.')
    })
}

fn invalid_file_request() -> Response {
    stable_error(
        StatusCode::BAD_REQUEST,
        StableErrorBody::new(
            "invalid_request",
            "The workspace request is invalid.",
            Some("Use root-relative paths and the documented request limits."),
        ),
    )
}

use super::*;
use crate::{TaskDataSourceOperation, TaskDataSourceWrite};

pub(super) fn routes() -> Router<ApiState> {
    Router::new()
        .route(
            "/v1/threads/{thread_id}/data-sources",
            get(read).post(write),
        )
        .route("/v1/desktop/data-sources/check", post(check))
        .layer(axum::extract::DefaultBodyLimit::max(16 * 1024))
}
async fn read(State(state): State<ApiState>, Path(thread_id): Path<String>) -> Response {
    query(
        &state,
        ApiCommand::TaskDataSources {
            thread_id,
            operation: TaskDataSourceOperation::Read,
        },
    )
    .await
}
async fn write(
    State(state): State<ApiState>,
    Path(thread_id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<TaskDataSourceWrite>,
) -> Response {
    let Some(request_id) = request_id(&headers) else {
        return request_id_required();
    };
    let fingerprint = serde_json::to_string(&request).expect("serializable selection");
    mutation_with_fingerprint(
        &state,
        &headers,
        &format!("thread.data-sources:{thread_id}"),
        &fingerprint,
        ApiCommand::TaskDataSources {
            thread_id,
            operation: TaskDataSourceOperation::Write {
                request_id,
                request,
            },
        },
    )
    .await
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CheckRequest {
    thread_id: String,
    namespace: Option<String>,
    name: String,
    mcp_server: Option<String>,
}
async fn check(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Json(request): Json<CheckRequest>,
) -> Response {
    if !state.desktop_host_request_is_authorized(&headers) {
        return stable_error(
            StatusCode::FORBIDDEN,
            StableErrorBody::new(
                "desktop_host_required",
                "Desktop Runtime gate required.",
                None,
            ),
        )
        .into_response();
    }
    query(
        &state,
        ApiCommand::TaskDataSources {
            thread_id: request.thread_id,
            operation: TaskDataSourceOperation::Check {
                namespace: request.namespace,
                name: request.name,
                mcp_server: request.mcp_server,
            },
        },
    )
    .await
}

use catalyst_app_server_protocol::{
    ThreadDisplayMetadataSnapshot, ThreadMetadataListParams, ThreadMetadataListResponse,
    ThreadPinUpdateParams, ThreadPinUpdateResponse,
};

use crate::application::workspace::thread_metadata_service::{
    ThreadMetadataError, ThreadMetadataService,
};

pub(super) fn list(
    service: &ThreadMetadataService<'_>,
    request: ThreadMetadataListParams,
) -> Result<ThreadMetadataListResponse, codex_app_server_protocol::JSONRPCErrorError> {
    let rows = service
        .list_pin_status(&request.thread_ids)
        .map_err(metadata_error)?;
    let threads = rows
        .into_iter()
        .map(|(thread_id, pinned)| ThreadDisplayMetadataSnapshot { thread_id, pinned })
        .collect();
    Ok(ThreadMetadataListResponse { threads })
}

pub(super) fn update_pin(
    service: &ThreadMetadataService<'_>,
    request: ThreadPinUpdateParams,
) -> Result<ThreadPinUpdateResponse, codex_app_server_protocol::JSONRPCErrorError> {
    service
        .update_pin(&request.thread_id, request.pinned)
        .map_err(metadata_error)?;
    Ok(ThreadPinUpdateResponse {
        thread: ThreadDisplayMetadataSnapshot {
            thread_id: request.thread_id,
            pinned: request.pinned,
        },
    })
}

fn metadata_error(error: ThreadMetadataError) -> codex_app_server_protocol::JSONRPCErrorError {
    match error {
        ThreadMetadataError::InvalidIds => codex_app_server_protocol::JSONRPCErrorError {
            code: -32602,
            message: "Invalid thread metadata parameters.".to_string(),
            data: Some(serde_json::json!({"code": "invalid_thread_metadata_params"})),
        },
        ThreadMetadataError::Unavailable => codex_app_server_protocol::JSONRPCErrorError {
            code: -32000,
            message: "Thread display metadata is unavailable.".to_string(),
            data: Some(serde_json::json!({"code": "thread_metadata_unavailable"})),
        },
    }
}

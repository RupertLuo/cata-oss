// Boundary: Workbench Local API transport for PPT Pro; validates HTTP shape and delegates all
// orchestration and file ownership to the Local Backend port.

use axum::body::{Body, Bytes};
use axum::extract::rejection::{BytesRejection, JsonRejection};
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use futures_util::future::BoxFuture;
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::conversation_routes::{request_id, request_id_required};
use crate::{ApiState, BeginMutation, StableErrorBody, stable_error};

use super::{
    PptProApiError, PptProCapabilityReason, PptProCapabilityResource,
    PptProConversationStartRequest, PptProHostFileImportRequest, PptProPort,
    PptProTemplateImportRequest, PptProTemplatePreviewResource, PptProTemplateRenameRequest,
    PptProTemplateResource,
};

const MAX_PPT_PRO_BODY_BYTES: usize = 64 * 1024;
const MAX_PPT_PRO_FILE_BYTES: usize = 100 * 1024 * 1024;
const MAX_LEGACY_TEMPLATE_PREVIEW_BYTES: usize = 16 * 1024 * 1024;
const FILE_NAME_HEADER: &str = "x-catalyst-file-name-base64";
const PERSONAL_TEMPLATE_PLACEHOLDER_PNG_BASE64: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TemplateViewQuery {
    view: Option<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct CachedPptProResponse {
    status: StatusCode,
    body: Option<serde_json::Value>,
}

impl crate::MutationResponseWeight for CachedPptProResponse {
    fn retained_bytes(&self) -> usize {
        self.body
            .as_ref()
            .map_or(0, crate::idempotency::json_retained_bytes)
    }
}

impl IntoResponse for CachedPptProResponse {
    fn into_response(self) -> Response {
        match self.body {
            Some(body) => (self.status, Json(body)).into_response(),
            None => self.status.into_response(),
        }
    }
}

pub(crate) fn ppt_pro_routes() -> Router<ApiState> {
    let files = Router::new()
        .route("/v1/ppt-pro/files", post(import_file))
        .route("/v1/ppt-pro/files/import-host-path", post(import_host_file))
        .route("/v1/ppt-pro/files/{file_id}", delete(remove_file))
        .layer(DefaultBodyLimit::max(MAX_PPT_PRO_FILE_BYTES));
    let business = Router::new()
        .route("/v1/ppt-pro/capability", get(capability))
        .route(
            "/v1/ppt-pro/templates",
            get(list_templates).post(import_template),
        )
        .route(
            "/v1/ppt-pro/templates/{template_id}",
            axum::routing::delete(remove_template),
        )
        .route(
            "/v1/ppt-pro/templates/{template_id}/preview",
            get(read_template_preview),
        )
        .route(
            "/v1/ppt-pro/templates/{template_id}/recompile",
            post(recompile_template),
        )
        .route(
            "/v1/ppt-pro/templates/{template_id}/rename",
            post(rename_template),
        )
        .route("/v1/ppt-pro/conversations", post(start_conversation))
        .layer(DefaultBodyLimit::max(MAX_PPT_PRO_BODY_BYTES));
    Router::new()
        .merge(files)
        .merge(business)
        .merge(super::chat_routes::routes())
}

async fn import_host_file(
    State(state): State<ApiState>,
    headers: HeaderMap,
    payload: Result<Json<PptProHostFileImportRequest>, JsonRejection>,
) -> Response {
    if !state.desktop_host_request_is_authorized(&headers) {
        return stable_error(
            StatusCode::FORBIDDEN,
            StableErrorBody::new(
                "desktop_host_required",
                "This PPT Pro import requires the Desktop Host.",
                Some("Choose the file from the Catalyst desktop app."),
            ),
        );
    }
    let Ok(Json(request)) = payload else {
        return invalid_request();
    };
    if request.name.is_empty()
        || request.name.len() > 640
        || !request.path.is_absolute()
        || request.size_bytes == 0
        || request.size_bytes > MAX_PPT_PRO_FILE_BYTES as u64
        || request.sha256.len() != 64
        || !request.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return invalid_request();
    }
    let Some(account_id) = state.snapshot().active_account_id().map(str::to_owned) else {
        return unavailable(&state);
    };
    let fingerprint = format!("{}:{}:{}", request.name, request.sha256, request.size_bytes);
    mutation(
        &state,
        &headers,
        "ppt-pro.file.import-host-path",
        fingerprint,
        StatusCode::CREATED,
        move |port, expected| {
            Box::pin(async move {
                port.import_host_file(
                    expected,
                    request.name,
                    request.path,
                    account_id,
                    request.sha256,
                    request.size_bytes,
                )
                .await
            })
        },
    )
    .await
}

async fn remove_file(
    State(state): State<ApiState>,
    Path(file_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    if !valid_file_id(&file_id) || !valid_empty_body(body) {
        return invalid_request();
    }
    mutation(
        &state,
        &headers,
        &format!("ppt-pro.file.remove:{file_id}"),
        "null".to_owned(),
        StatusCode::NO_CONTENT,
        move |port, expected| Box::pin(async move { port.remove_file(expected, file_id).await }),
    )
    .await
}

async fn import_file(
    State(state): State<ApiState>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let Ok(bytes) = body else {
        return invalid_request();
    };
    let Some(name) = headers
        .get(FILE_NAME_HEADER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| STANDARD.decode(value).ok())
        .and_then(|value| String::from_utf8(value).ok())
        .filter(|value| !value.is_empty() && value.len() <= 640)
    else {
        return invalid_request();
    };
    let fingerprint = format!("{name}:{:x}", Sha256::digest(&bytes));
    mutation(
        &state,
        &headers,
        "ppt-pro.file.import",
        fingerprint,
        StatusCode::CREATED,
        move |port, expected| {
            Box::pin(async move { port.import_file(expected, name, bytes.to_vec()).await })
        },
    )
    .await
}

async fn capability(State(state): State<ApiState>) -> Response {
    if !state.account_is_active() {
        return Json(PptProCapabilityResource {
            available: false,
            reason: Some(PptProCapabilityReason::AccountRequired),
        })
        .into_response();
    }
    let Some(port) = state.ppt_pro_port() else {
        return Json(PptProCapabilityResource {
            available: false,
            reason: Some(PptProCapabilityReason::LocalBackendUnavailable),
        })
        .into_response();
    };
    let account_epoch = state.snapshot().account_epoch();
    match port.capability().await {
        Ok(resource) if account_epoch_is_current(&state, account_epoch) => {
            Json(resource).into_response()
        }
        Err(_) => Json(PptProCapabilityResource {
            available: false,
            reason: Some(PptProCapabilityReason::LocalBackendUnavailable),
        })
        .into_response(),
        Ok(_) => account_changed(),
    }
}

async fn list_templates(
    State(state): State<ApiState>,
    Query(query): Query<TemplateViewQuery>,
) -> Response {
    let Some(metadata_only) = metadata_view(&query) else {
        return invalid_request();
    };
    let Some(port) = ready_port(&state) else {
        return unavailable(&state);
    };
    let snapshot = state.snapshot();
    let account_epoch = snapshot.account_epoch();
    let Some(account_id) = snapshot.active_account_id().map(str::to_owned) else {
        return unavailable(&state);
    };
    match port.list_templates().await {
        Ok(templates) if account_epoch_is_current(&state, account_epoch) => {
            let mut represented = Vec::with_capacity(templates.len());
            let mut retained_preview_bytes = 0usize;
            for template in templates {
                let mut template =
                    represent_template(&port, template, &account_id, metadata_only).await;
                if !metadata_only {
                    let preview_bytes = template
                        .preview_base64
                        .as_ref()
                        .map(|encoded| encoded.len().saturating_mul(3) / 4)
                        .unwrap_or(0);
                    if retained_preview_bytes.saturating_add(preview_bytes)
                        > MAX_LEGACY_TEMPLATE_PREVIEW_BYTES
                    {
                        template.preview_base64 =
                            Some(PERSONAL_TEMPLATE_PLACEHOLDER_PNG_BASE64.to_owned());
                        template.preview_media_type = Some("image/png".to_owned());
                    } else {
                        retained_preview_bytes += preview_bytes;
                    }
                }
                represented.push(template);
            }
            if account_owner_is_current(&state, account_epoch, &account_id) {
                Json(represented).into_response()
            } else {
                account_changed()
            }
        }
        Err(error) => port_error(error),
        Ok(_) => account_changed(),
    }
}

async fn read_template_preview(
    State(state): State<ApiState>,
    Path(template_id): Path<String>,
) -> Response {
    if !valid_template_id(&template_id) {
        return invalid_request();
    }
    let Some(port) = ready_port(&state) else {
        return unavailable(&state);
    };
    let snapshot = state.snapshot();
    let account_epoch = snapshot.account_epoch();
    let Some(account_id) = snapshot.active_account_id().map(str::to_owned) else {
        return unavailable(&state);
    };
    match port
        .read_template_preview(template_id, account_id.clone())
        .await
    {
        Ok(preview) if account_owner_is_current(&state, account_epoch, &account_id) => {
            preview_response(preview)
        }
        Err(error) => port_error(error),
        Ok(_) => account_changed(),
    }
}

fn preview_response(preview: PptProTemplatePreviewResource) -> Response {
    let content_length = preview.bytes.len();
    let mut response = Response::new(Body::from(preview.bytes));
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        HeaderValue::from_static(preview.media_type),
    );
    response.headers_mut().insert(
        http::header::CONTENT_LENGTH,
        HeaderValue::from_str(&content_length.to_string()).unwrap(),
    );
    response.headers_mut().insert(
        http::header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response.headers_mut().insert(
        http::header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

async fn import_template(
    State(state): State<ApiState>,
    Query(query): Query<TemplateViewQuery>,
    headers: HeaderMap,
    payload: Result<Json<PptProTemplateImportRequest>, JsonRejection>,
) -> Response {
    let Some(metadata_only) = metadata_view(&query) else {
        return invalid_request();
    };
    let Ok(Json(request)) = payload else {
        return invalid_request();
    };
    let fingerprint = format!(
        "metadata:{metadata_only}:{}",
        serde_json::to_string(&request).unwrap_or_default(),
    );
    let Some(account_id) = state.snapshot().active_account_id().map(str::to_owned) else {
        return unavailable(&state);
    };
    mutation(
        &state,
        &headers,
        "ppt-pro.template.import",
        fingerprint,
        StatusCode::CREATED,
        move |port, expected| {
            Box::pin(async move {
                let template = port.import_template(expected, request).await?;
                Ok(represent_template(&port, template, &account_id, metadata_only).await)
            })
        },
    )
    .await
}

async fn remove_template(
    State(state): State<ApiState>,
    Path(template_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    if !valid_template_id(&template_id) || !valid_empty_body(body) {
        return invalid_request();
    }
    mutation(
        &state,
        &headers,
        &format!("ppt-pro.template.remove:{template_id}"),
        "null".to_owned(),
        StatusCode::NO_CONTENT,
        move |port, expected| {
            Box::pin(async move { port.remove_template(expected, template_id).await })
        },
    )
    .await
}

async fn recompile_template(
    State(state): State<ApiState>,
    Path(template_id): Path<String>,
    Query(query): Query<TemplateViewQuery>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let Some(metadata_only) = metadata_view(&query) else {
        return invalid_request();
    };
    if !valid_template_id(&template_id) || !valid_empty_body(body) {
        return invalid_request();
    }
    let Some(account_id) = state.snapshot().active_account_id().map(str::to_owned) else {
        return unavailable(&state);
    };
    mutation(
        &state,
        &headers,
        &format!("ppt-pro.template.recompile:{template_id}"),
        format!("metadata:{metadata_only}"),
        StatusCode::OK,
        move |port, expected| {
            Box::pin(async move {
                let template = port.recompile_template(expected, template_id).await?;
                Ok(represent_template(&port, template, &account_id, metadata_only).await)
            })
        },
    )
    .await
}

async fn rename_template(
    State(state): State<ApiState>,
    Path(template_id): Path<String>,
    Query(query): Query<TemplateViewQuery>,
    headers: HeaderMap,
    payload: Result<Json<PptProTemplateRenameRequest>, JsonRejection>,
) -> Response {
    let Some(metadata_only) = metadata_view(&query) else {
        return invalid_request();
    };
    let Ok(Json(request)) = payload else {
        return invalid_request();
    };
    if !valid_template_id(&template_id) {
        return invalid_request();
    }
    let fingerprint = format!(
        "metadata:{metadata_only}:{}",
        serde_json::to_string(&request).unwrap_or_default(),
    );
    let Some(account_id) = state.snapshot().active_account_id().map(str::to_owned) else {
        return unavailable(&state);
    };
    mutation(
        &state,
        &headers,
        &format!("ppt-pro.template.rename:{template_id}"),
        fingerprint,
        StatusCode::OK,
        move |port, expected| {
            Box::pin(async move {
                let template = port.rename_template(expected, template_id, request).await?;
                Ok(represent_template(&port, template, &account_id, metadata_only).await)
            })
        },
    )
    .await
}

async fn start_conversation(
    State(state): State<ApiState>,
    headers: HeaderMap,
    payload: Result<Json<PptProConversationStartRequest>, JsonRejection>,
) -> Response {
    let Ok(Json(request)) = payload else {
        return invalid_request();
    };
    let Some(client_request_id) = request_id(&headers) else {
        return request_id_required();
    };
    let fingerprint = serde_json::to_string(&request).unwrap_or_default();
    mutation(
        &state,
        &headers,
        "ppt-pro.conversation.start",
        fingerprint,
        StatusCode::CREATED,
        move |port, expected| {
            Box::pin(async move {
                port.start_conversation(expected, client_request_id, request)
                    .await
            })
        },
    )
    .await
}

fn metadata_view(query: &TemplateViewQuery) -> Option<bool> {
    match query.view.as_deref() {
        None => Some(false),
        Some("metadata") => Some(true),
        Some(_) => None,
    }
}

async fn represent_template(
    port: &std::sync::Arc<dyn PptProPort>,
    mut template: PptProTemplateResource,
    account_id: &str,
    metadata_only: bool,
) -> PptProTemplateResource {
    if metadata_only {
        return template;
    }
    let preview = port
        .read_template_preview(template.id.clone(), account_id.to_owned())
        .await;
    match preview {
        Ok(preview) => {
            template.preview_base64 = Some(STANDARD.encode(preview.bytes));
            template.preview_media_type = Some(preview.media_type.to_owned());
        }
        Err(_) => {
            template.preview_base64 = Some(PERSONAL_TEMPLATE_PLACEHOLDER_PNG_BASE64.to_owned());
            template.preview_media_type = Some("image/png".to_owned());
        }
    }
    template
}

async fn mutation<F, O>(
    state: &ApiState,
    headers: &HeaderMap,
    scope: &str,
    fingerprint: String,
    success: StatusCode,
    operation: F,
) -> Response
where
    F: FnOnce(
        std::sync::Arc<dyn PptProPort>,
        crate::ExpectedAccountAuthority,
    ) -> BoxFuture<'static, Result<O, PptProApiError>>,
    O: serde::Serialize,
{
    let Some(request_id) = request_id(headers) else {
        return request_id_required();
    };
    let Some(port) = ready_port(state) else {
        return unavailable(state);
    };
    let authority = state.capture_mutation_authority();
    let Some(expected) = authority.expected_account_authority() else {
        return account_changed();
    };
    let authority_scope = authority.ledger_scope(scope);
    let ledger = state.ppt_pro_mutation_ledger();
    match ledger.begin_with_fingerprint(&authority_scope, &request_id, &fingerprint) {
        BeginMutation::InFlight | BeginMutation::ResourceInFlight => stable_error(
            StatusCode::CONFLICT,
            StableErrorBody::new(
                "request_in_flight",
                "This PPT Pro request is already in flight.",
                Some("Wait for the original request to complete."),
            ),
        ),
        BeginMutation::FingerprintMismatch => stable_error(
            StatusCode::CONFLICT,
            StableErrorBody::new(
                "idempotency_fingerprint_mismatch",
                "This request ID was already used for different PPT Pro input.",
                Some("Generate a new request ID for the changed input."),
            ),
        ),
        BeginMutation::Replay(response) => response.into_response(),
        BeginMutation::ReplayUnavailable => stable_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            StableErrorBody::new(
                "idempotency_state_lost",
                "PPT Pro request replay state is no longer available.",
                Some("Refresh PPT Pro before retrying."),
            ),
        ),
        BeginMutation::Started => match operation(port, expected).await {
            Ok(value) => {
                if !state.mutation_authority_is_current(&authority) {
                    ledger.abort(&authority_scope, &request_id);
                    return account_changed();
                }
                let body = (success != StatusCode::NO_CONTENT)
                    .then(|| serde_json::to_value(value).unwrap_or_else(|_| serde_json::json!({})));
                let response = CachedPptProResponse {
                    status: success,
                    body,
                };
                if ledger
                    .complete(&authority_scope, &request_id, &response)
                    .is_err()
                {
                    return stable_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        StableErrorBody::new(
                            "idempotency_state_lost",
                            "PPT Pro request idempotency state was lost.",
                            Some("Refresh PPT Pro and retry."),
                        ),
                    );
                }
                response.into_response()
            }
            Err(error) => {
                ledger.abort(&authority_scope, &request_id);
                port_error(error)
            }
        },
    }
}

fn account_epoch_is_current(state: &ApiState, expected: u64) -> bool {
    state.account_is_active() && state.snapshot().account_epoch() == expected
}

fn account_owner_is_current(state: &ApiState, expected_epoch: u64, expected_id: &str) -> bool {
    let snapshot = state.snapshot();
    state.account_is_active()
        && snapshot.account_epoch() == expected_epoch
        && snapshot.active_account_id() == Some(expected_id)
}

fn account_changed() -> Response {
    stable_error(
        StatusCode::CONFLICT,
        StableErrorBody::new(
            "account_changed",
            "The Product Account changed while PPT Pro was running.",
            Some("Refresh PPT Pro for the current account."),
        ),
    )
}

fn ready_port(state: &ApiState) -> Option<std::sync::Arc<dyn PptProPort>> {
    state
        .account_is_active()
        .then(|| state.ppt_pro_port())
        .flatten()
}

fn unavailable(state: &ApiState) -> Response {
    if state.account_is_active() {
        port_error(PptProApiError::Unavailable)
    } else {
        stable_error(
            StatusCode::UNAUTHORIZED,
            StableErrorBody::new(
                "account_required",
                "Catalyst sign-in is required.",
                Some("Sign in and retry."),
            ),
        )
    }
}

fn port_error(error: PptProApiError) -> Response {
    if error == PptProApiError::AccountChanged {
        return account_changed();
    }
    let (status, code, message, action) = match error {
        PptProApiError::AccountChanged => unreachable!("handled above"),
        PptProApiError::InvalidRequest => (
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "PPT Pro input is invalid.",
            Some("Review the presentation requirements and retry."),
        ),
        PptProApiError::SourceInvalid => (
            StatusCode::UNPROCESSABLE_ENTITY,
            "ppt_pro_source_invalid",
            "The selected file is empty, damaged, or unavailable.",
            Some("Choose the file again and retry."),
        ),
        PptProApiError::RequestConflict => (
            StatusCode::CONFLICT,
            "ppt_pro_request_conflict",
            "This request ID already belongs to a different submitted presentation request.",
            Some("Read the existing request status without changing its parameters."),
        ),
        PptProApiError::ReferenceUnsupported => (
            StatusCode::UNPROCESSABLE_ENTITY,
            "ppt_pro_reference_unsupported",
            "This reference file format is not supported.",
            Some("Use a supported reference format and retry the same request ID."),
        ),
        PptProApiError::ReferenceInvalid => (
            StatusCode::UNPROCESSABLE_ENTITY,
            "ppt_pro_reference_invalid",
            "Reference materials were rejected before this request was submitted.",
            Some("Correct the workspace materials and retry the same request ID."),
        ),
        PptProApiError::SourceNotLocal => (
            StatusCode::UNPROCESSABLE_ENTITY,
            "ppt_pro_source_not_local",
            "The selected file is stored in the cloud and is not available locally.",
            Some("Download the file locally in the system file manager, then retry."),
        ),
        PptProApiError::TemplateNotFound => (
            StatusCode::NOT_FOUND,
            "template_not_found",
            "The selected PPT template was not found.",
            Some("Refresh the template library and choose an available template."),
        ),
        PptProApiError::Unavailable => (
            StatusCode::SERVICE_UNAVAILABLE,
            "ppt_pro_unavailable",
            "PPT Pro is unavailable.",
            Some("Restart Catalyst and retry."),
        ),
        PptProApiError::ArtifactCaptureUnsupported => (
            StatusCode::SERVICE_UNAVAILABLE,
            "ppt_pro_artifact_capture_unsupported",
            "This Runtime cannot return completed PPT Pro artifacts to the conversation.",
            Some("Update the Runtime before starting a deck from chat."),
        ),
        PptProApiError::ArtifactTooLarge => (
            StatusCode::PAYLOAD_TOO_LARGE,
            "ppt_pro_artifact_too_large",
            "The PPT Pro file exceeds the 32 MiB conversation delivery limit.",
            Some("Reduce the file size before returning it to this conversation."),
        ),
        PptProApiError::StorageFull => (
            StatusCode::INSUFFICIENT_STORAGE,
            "ppt_pro_storage_full",
            "PPT Pro could not save the file because local storage is full.",
            Some("Free local disk space, then retry the upload."),
        ),
        PptProApiError::ThreadInvalid => (
            StatusCode::BAD_REQUEST,
            "ppt_pro_thread_invalid",
            "The Thread is not a PPT Pro conversation.",
            Some("Start a new PPT Pro conversation and retry."),
        ),
        PptProApiError::ModelLocked => (
            StatusCode::CONFLICT,
            "ppt_pro_model_locked",
            "The Thread is not on the model PPT Pro requires.",
            Some("Start a new PPT Pro conversation and retry."),
        ),
        PptProApiError::SkillUnavailable => (
            StatusCode::FORBIDDEN,
            "ppt_pro_skill_unavailable",
            "The PPT Pro Skill is not authorized for this session.",
            Some("Sign out and sign back in to re-arm Skill entitlements."),
        ),
        PptProApiError::StartFailed => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "ppt_pro_start_failed",
            "The PPT Pro conversation could not be started.",
            Some("Retry without changing the confirmed requirements."),
        ),
        PptProApiError::TemplateCompileFailed => (
            StatusCode::UNPROCESSABLE_ENTITY,
            "ppt_pro_template_compile_failed",
            "The uploaded template could not be compiled into reusable frames.",
            Some("Review the source PPTX and retry the upload."),
        ),
        PptProApiError::TemplateNeedsCompile => (
            StatusCode::CONFLICT,
            "ppt_pro_template_needs_compile",
            "The selected template must be compiled before it can be used.",
            Some("Recompile the template and retry."),
        ),
        PptProApiError::TemplateInvalid => (
            StatusCode::UNPROCESSABLE_ENTITY,
            "ppt_pro_template_invalid",
            "The compiled template asset failed validation.",
            Some("Recompile the template from its original PPTX."),
        ),
    };
    stable_error(status, StableErrorBody::new(code, message, action))
}

fn invalid_request() -> Response {
    port_error(PptProApiError::InvalidRequest)
}

fn valid_empty_body(body: Result<Bytes, BytesRejection>) -> bool {
    body.is_ok_and(|body| body.is_empty())
}

fn valid_template_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 80
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn valid_file_id(value: &str) -> bool {
    value.strip_prefix("file-").is_some_and(|digest| {
        digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit())
    })
}

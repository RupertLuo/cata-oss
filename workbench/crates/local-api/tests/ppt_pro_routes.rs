// Boundary: Local API PPT Pro route tests; the port remains the only Local Backend boundary.

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};

use axum::body::{Body, to_bytes};
use catalyst_local_api::ppt_pro::{
    PptProApiError, PptProCapabilityResource, PptProConversationStartRequest,
    PptProConversationStartResource, PptProFileResource, PptProFuture, PptProPort,
    PptProStartRequest, PptProTemplateImportRequest, PptProTemplatePreviewResource,
    PptProTemplateRenameRequest, PptProTemplateResource,
};
use catalyst_local_api::{
    AccountAuthoritySource, AccountSnapshot, ApiState, BootstrapSnapshot, CapabilityToken,
    EventJournal, ProductSnapshot, ProductState, RequestAuthenticator, RuntimeSnapshot,
    build_router,
};
use catalyst_ppt_pro::TemplateKind;
use http::{Method, Request, StatusCode};
use tower::ServiceExt;

#[derive(Default)]
struct MemoryPort {
    calls: Mutex<Vec<String>>,
    imports: AtomicUsize,
    start_error: Mutex<Option<PptProApiError>>,
}

impl MemoryPort {
    fn record(&self, call: impl Into<String>) {
        self.calls.lock().unwrap().push(call.into());
    }
}

impl PptProPort for MemoryPort {
    fn chat_operation(
        &self,
        expected: catalyst_local_api::ExpectedAccountAuthority,
        request: catalyst_local_api::ppt_pro::PptProChatRequest,
    ) -> PptProFuture<'_, serde_json::Value> {
        self.record(format!(
            "chat:{}:{}",
            expected.account_id(),
            request.thread_id
        ));
        Box::pin(async { Ok(serde_json::json!({"status":"inProgress"})) })
    }
    fn capability(&self) -> PptProFuture<'_, PptProCapabilityResource> {
        self.record("capability");
        Box::pin(async {
            Ok(PptProCapabilityResource {
                available: true,
                reason: None,
            })
        })
    }

    fn list_templates(&self) -> PptProFuture<'_, Vec<PptProTemplateResource>> {
        self.record("list");
        Box::pin(async { Ok(vec![template("builtin-white-light-v1")]) })
    }

    fn read_template_preview(
        &self,
        template_id: String,
        account_id: String,
    ) -> PptProFuture<'_, PptProTemplatePreviewResource> {
        self.record(format!("preview:{template_id}:{account_id}"));
        Box::pin(async move {
            if account_id != "account-a" {
                return Err(PptProApiError::TemplateNotFound);
            }
            if template_id == "personal-compiling" {
                return Err(PptProApiError::TemplateNeedsCompile);
            }
            Ok(PptProTemplatePreviewResource {
                bytes: br#"<svg xmlns="http://www.w3.org/2000/svg"></svg>"#.to_vec(),
                media_type: "image/svg+xml",
            })
        })
    }

    fn import_file(
        &self,
        _expected: catalyst_local_api::ExpectedAccountAuthority,
        name: String,
        bytes: Vec<u8>,
    ) -> PptProFuture<'_, PptProFileResource> {
        self.record(format!("file:{name}:{}", bytes.len()));
        Box::pin(async move {
            if name == "storage-full.pdf" {
                return Err(PptProApiError::StorageFull);
            }
            Ok(PptProFileResource {
                id: format!("file-{}", "a".repeat(64)),
                name,
                sha256: "b".repeat(64),
                size_bytes: bytes.len() as u64,
            })
        })
    }

    fn remove_file(
        &self,
        _expected: catalyst_local_api::ExpectedAccountAuthority,
        file_id: String,
    ) -> PptProFuture<'_, ()> {
        self.record(format!("file-remove:{file_id}"));
        Box::pin(async { Ok(()) })
    }

    fn import_template(
        &self,
        _expected: catalyst_local_api::ExpectedAccountAuthority,
        request: PptProTemplateImportRequest,
    ) -> PptProFuture<'_, PptProTemplateResource> {
        self.imports.fetch_add(1, Ordering::SeqCst);
        self.record(format!("import:{}", request.display_name));
        Box::pin(async { Ok(template("personal-a")) })
    }

    fn remove_template(
        &self,
        _expected: catalyst_local_api::ExpectedAccountAuthority,
        template_id: String,
    ) -> PptProFuture<'_, ()> {
        self.record(format!("remove:{template_id}"));
        Box::pin(async move {
            if template_id == "personal-missing" {
                Err(PptProApiError::TemplateNotFound)
            } else {
                Ok(())
            }
        })
    }

    fn rename_template(
        &self,
        _expected: catalyst_local_api::ExpectedAccountAuthority,
        template_id: String,
        request: PptProTemplateRenameRequest,
    ) -> PptProFuture<'_, PptProTemplateResource> {
        self.record(format!("rename:{template_id}:{}", request.display_name));
        Box::pin(async move { Ok(template(&template_id)) })
    }

    fn recompile_template(
        &self,
        _expected: catalyst_local_api::ExpectedAccountAuthority,
        template_id: String,
    ) -> PptProFuture<'_, PptProTemplateResource> {
        self.record(format!("recompile:{template_id}"));
        Box::pin(async move { Ok(template(&template_id)) })
    }

    fn start_conversation(
        &self,
        _expected: catalyst_local_api::ExpectedAccountAuthority,
        client_request_id: String,
        request: PptProConversationStartRequest,
    ) -> PptProFuture<'_, PptProConversationStartResource> {
        let mode = match request.intake {
            PptProStartRequest::Create { .. } => "create",
            PptProStartRequest::ReviseExisting { .. } => "reviseExisting",
        };
        self.record(format!("start:{client_request_id}:{mode}"));
        let error = *self.start_error.lock().unwrap();
        Box::pin(async move {
            match error {
                Some(error) => Err(error),
                None => Ok(PptProConversationStartResource {
                    thread_id: "thread-ppt".to_owned(),
                    turn_id: "turn-ppt".to_owned(),
                }),
            }
        })
    }
}

#[tokio::test]
async fn file_ingress_accepts_bytes_and_returns_only_an_opaque_core_resource() {
    let (state, secret, port) = state();
    let router = build_router(state);
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/v1/ppt-pro/files")
                .header(http::header::ORIGIN, "http://tauri.localhost")
                .header(http::header::AUTHORIZATION, format!("Bearer {secret}"))
                .header("x-catalyst-request-id", "file-import-1")
                .header("x-catalyst-file-name-base64", "YnJpZWYucGRm")
                .header(http::header::CONTENT_TYPE, "application/octet-stream")
                .body(Body::from("evidence"))
                .unwrap(),
        )
        .await
        .unwrap();
    let (status, body_text) = body(response).await;

    assert_eq!(status, StatusCode::CREATED);
    let resource: serde_json::Value = serde_json::from_str(&body_text).unwrap();
    assert_eq!(resource["name"], "brief.pdf");
    assert!(resource["id"].as_str().unwrap().starts_with("file-"));
    assert!(resource.get("path").is_none());
    assert_eq!(port.calls.lock().unwrap().as_slice(), ["file:brief.pdf:8"]);

    let file_id = resource["id"].as_str().unwrap();
    let released = router
        .oneshot(request(
            Method::DELETE,
            &format!("/v1/ppt-pro/files/{file_id}"),
            &secret,
            Some("file-release-1"),
            "",
        ))
        .await
        .unwrap();
    assert_eq!(released.status(), StatusCode::NO_CONTENT);
    assert!(
        port.calls
            .lock()
            .unwrap()
            .contains(&format!("file-remove:{file_id}"))
    );
}

#[tokio::test]
async fn file_ingress_reports_storage_capacity_as_a_terminal_507() {
    let (state, secret, _) = state();
    let response = build_router(state)
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/v1/ppt-pro/files")
                .header(http::header::ORIGIN, "http://tauri.localhost")
                .header(http::header::AUTHORIZATION, format!("Bearer {secret}"))
                .header("x-catalyst-request-id", "file-import-storage-full")
                .header("x-catalyst-file-name-base64", "c3RvcmFnZS1mdWxsLnBkZg==")
                .header(http::header::CONTENT_TYPE, "application/octet-stream")
                .body(Body::from("evidence"))
                .unwrap(),
        )
        .await
        .unwrap();
    let (status, body_text) = body(response).await;

    assert_eq!(status, StatusCode::INSUFFICIENT_STORAGE);
    assert!(body_text.contains("ppt_pro_storage_full"));
    assert!(body_text.contains("Free local disk space"));
}

#[tokio::test]
async fn conversation_start_returns_actionable_source_errors() {
    for (error, code, action) in [
        (
            PptProApiError::SourceNotLocal,
            "ppt_pro_source_not_local",
            "Download the file locally in the system file manager, then retry.",
        ),
        (
            PptProApiError::SourceInvalid,
            "ppt_pro_source_invalid",
            "Choose the file again and retry.",
        ),
    ] {
        let (state, secret, port) = state();
        *port.start_error.lock().unwrap() = Some(error);
        let response = build_router(state)
            .oneshot(request(
                Method::POST,
                "/v1/ppt-pro/conversations",
                &secret,
                Some(code),
                r#"{
                    "intake": {
                        "mode":"reviseExisting",
                        "sourcePptxFileId":"file-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                        "referenceFileIds":[],
                        "otherRequirements":"修改第二页"
                    }
                }"#,
            ))
            .await
            .unwrap();
        let (status, body_text) = body(response).await;

        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        assert!(body_text.contains(code));
        assert!(body_text.contains(action));
    }
}

fn template(id: &str) -> PptProTemplateResource {
    PptProTemplateResource {
        id: id.to_owned(),
        kind: if id.starts_with("builtin-") {
            TemplateKind::Builtin
        } else {
            TemplateKind::Personal
        },
        display_name: "模板".to_owned(),
        source_sha256: "a".repeat(64),
        size_bytes: 42,
        preview_base64: None,
        preview_media_type: None,
        created_at: None,
        status: catalyst_ppt_pro::TemplateStatus::Ready,
        compiler_version: Some("1".to_owned()),
        available_roles: vec![
            catalyst_ppt_pro::TemplateRole::Cover,
            catalyst_ppt_pro::TemplateRole::Body,
        ],
        compiled_at: None,
    }
}

fn state() -> (ApiState, String, Arc<MemoryPort>) {
    state_at_epoch(0)
}

fn state_at_epoch(account_epoch: u64) -> (ApiState, String, Arc<MemoryPort>) {
    let token = CapabilityToken::generate().unwrap();
    let secret = token.bootstrap_secret();
    let port = Arc::new(MemoryPort::default());
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-ppt-pro", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active_account("account-a")
                .with_authority(account_epoch, AccountAuthoritySource::Live),
            RuntimeSnapshot::ready(36),
        ),
        EventJournal::new("service-ppt-pro", 64),
    )
    .with_ppt_pro_port(port.clone());
    (state, secret, port)
}

#[tokio::test]
async fn mutation_replay_is_scoped_by_product_account_epoch() {
    let (state, secret, port) = state_at_epoch(1);
    let router = build_router(state.clone());
    let body = r#"{"fileId":"file-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","displayName":"Owner template"}"#;
    let first = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/ppt-pro/templates?view=metadata",
            &secret,
            Some("same-request"),
            body,
        ))
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::CREATED);

    state.replace_snapshot(ProductSnapshot::new(
        2,
        ProductState::Ready,
        AccountSnapshot::active_account("account-a")
            .with_authority(2, AccountAuthoritySource::Live),
        RuntimeSnapshot::ready(36),
    ));
    let second = router
        .oneshot(request(
            Method::POST,
            "/v1/ppt-pro/templates?view=metadata",
            &secret,
            Some("same-request"),
            body,
        ))
        .await
        .unwrap();
    assert_eq!(second.status(), StatusCode::CREATED);
    assert_eq!(port.imports.load(Ordering::SeqCst), 2);
}

fn request(
    method: Method,
    uri: &str,
    secret: &str,
    request_id: Option<&str>,
    body: &str,
) -> Request<Body> {
    let mut request = Request::builder()
        .method(method)
        .uri(uri)
        .header(http::header::ORIGIN, "http://tauri.localhost")
        .header(http::header::AUTHORIZATION, format!("Bearer {secret}"));
    if let Some(request_id) = request_id {
        request = request.header("x-catalyst-request-id", request_id);
    }
    if !body.is_empty() {
        request = request.header(http::header::CONTENT_TYPE, "application/json");
    }
    request.body(Body::from(body.to_owned())).unwrap()
}

async fn body(response: axum::response::Response) -> (StatusCode, String) {
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 256 * 1024).await.unwrap();
    (status, String::from_utf8(bytes.to_vec()).unwrap())
}

#[tokio::test]
async fn routes_dispatch_exact_operations_and_replay_mutations_once() {
    let (state, secret, port) = state();
    let router = build_router(state);

    let (status, body_text) = body(
        router
            .clone()
            .oneshot(request(
                Method::GET,
                "/v1/ppt-pro/capability",
                &secret,
                None,
                "",
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body_text).unwrap(),
        serde_json::json!({"available":true,"reason":null})
    );

    let (status, body_text) = body(
        router
            .clone()
            .oneshot(request(
                Method::GET,
                "/v1/ppt-pro/templates?view=metadata",
                &secret,
                None,
                "",
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!body_text.contains("previewBase64"));
    assert!(!body_text.contains("previewMediaType"));

    let preview = router
        .clone()
        .oneshot(request(
            Method::GET,
            "/v1/ppt-pro/templates/builtin-white-light-v1/preview",
            &secret,
            None,
            "",
        ))
        .await
        .unwrap();
    assert_eq!(preview.status(), StatusCode::OK);
    assert_eq!(
        preview.headers().get(http::header::CONTENT_TYPE).unwrap(),
        "image/svg+xml"
    );
    assert_eq!(
        to_bytes(preview.into_body(), 2 * 1024 * 1024)
            .await
            .unwrap(),
        br#"<svg xmlns="http://www.w3.org/2000/svg"></svg>"#.as_slice()
    );

    let import = r#"{"fileId":"file-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","displayName":"我的模板"}"#;
    for _ in 0..2 {
        let (status, _) = body(
            router
                .clone()
                .oneshot(request(
                    Method::POST,
                    "/v1/ppt-pro/templates?view=metadata",
                    &secret,
                    Some("request-import"),
                    import,
                ))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
    }
    assert_eq!(port.imports.load(Ordering::SeqCst), 1);
    assert_eq!(
        router
            .clone()
            .oneshot(request(
                Method::POST,
                "/v1/ppt-pro/templates?view=metadata",
                &secret,
                Some("request-import"),
                r#"{"fileId":"file-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","displayName":"改过的名字"}"#,
            ))
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(port.imports.load(Ordering::SeqCst), 1);
    assert_eq!(
        port.calls.lock().unwrap().as_slice(),
        [
            "capability",
            "list",
            "preview:builtin-white-light-v1:account-a",
            "import:我的模板"
        ]
    );
}

#[tokio::test]
async fn preview_requires_a_ready_template_for_the_captured_account_owner() {
    let (state, secret, port) = state_at_epoch(7);
    let router = build_router(state.clone());
    let response = router
        .clone()
        .oneshot(request(
            Method::GET,
            "/v1/ppt-pro/templates/personal-compiling/preview",
            &secret,
            None,
            "",
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CONFLICT);

    state.replace_snapshot(ProductSnapshot::new(
        2,
        ProductState::Ready,
        AccountSnapshot::signed_out().with_authority(8, AccountAuthoritySource::Live),
        RuntimeSnapshot::ready(36),
    ));
    let response = router
        .oneshot(request(
            Method::GET,
            "/v1/ppt-pro/templates/personal-a/preview",
            &secret,
            None,
            "",
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        port.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|call| call.starts_with("preview:"))
            .count(),
        1
    );
}

#[tokio::test]
async fn legacy_template_list_keeps_inline_preview_during_the_metadata_rollout() {
    let (state, secret, _port) = state();
    let response = build_router(state)
        .oneshot(request(
            Method::GET,
            "/v1/ppt-pro/templates",
            &secret,
            None,
            "",
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let (_, body_text) = body(response).await;
    assert!(body_text.contains("previewBase64"));
    assert!(body_text.contains("previewMediaType"));
}

#[tokio::test]
async fn invalid_bodies_paths_and_missing_templates_return_safe_errors() {
    let (state, secret, port) = state();
    let router = build_router(state);

    let (status, body_text) = body(
        router
            .clone()
            .oneshot(request(
                Method::POST,
                "/v1/ppt-pro/templates",
                &secret,
                Some("request-invalid"),
                r#"{"fileId":"file-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","displayName":"X","status":"parse"}"#,
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(!body_text.contains("/Users/private"));

    assert_eq!(
        router
            .clone()
            .oneshot(request(
                Method::DELETE,
                "/v1/ppt-pro/templates/not%2Fsafe",
                &secret,
                Some("request-path"),
                "",
            ))
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    let (status, _) = body(
        router
            .clone()
            .oneshot(request(
                Method::DELETE,
                "/v1/ppt-pro/templates/personal-missing",
                &secret,
                Some("request-missing"),
                "",
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(
        port.calls.lock().unwrap().last().map(String::as_str),
        Some("remove:personal-missing")
    );
    assert!(!format!("{:?}", PptProApiError::StartFailed).contains('/'));
}

#[tokio::test]
async fn explicit_recompile_exists_without_a_generic_parse_api_and_start_rejects_runtime_injection()
{
    let (state, secret, port) = state();
    let router = build_router(state);
    assert_eq!(
        router
            .clone()
            .oneshot(request(
                Method::POST,
                "/v1/ppt-pro/templates/personal-a/parse",
                &secret,
                Some("request-parse"),
                "",
            ))
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    let response = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/ppt-pro/templates/personal-a/recompile?view=metadata",
            &secret,
            Some("request-recompile"),
            "",
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        port.calls.lock().unwrap().last().map(String::as_str),
        Some("recompile:personal-a")
    );
    let rename = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/ppt-pro/templates/personal-a/rename?view=metadata",
            &secret,
            Some("request-rename"),
            r#"{"displayName":"投行蓝模板"}"#,
        ))
        .await
        .unwrap();
    assert_eq!(rename.status(), StatusCode::OK);
    assert_eq!(
        port.calls.lock().unwrap().last().map(String::as_str),
        Some("rename:personal-a:投行蓝模板")
    );

    let injected = r#"{
      "intake": {
        "mode":"create",
        "scenario":"investmentCommittee",
        "pages":{"type":"adaptive"},
        "template":{"type":"smartDesign"},
        "referenceFileIds":["file-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
        "otherRequirements":""
      },
      "approvalPolicy":"never",
      "approvalsReviewer":"user",
      "sandbox":"dangerFullAccess",
      "model":"openai/forged"
    }"#;
    assert_eq!(
        router
            .clone()
            .oneshot(request(
                Method::POST,
                "/v1/ppt-pro/conversations",
                &secret,
                Some("request-start"),
                injected,
            ))
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert!(
        !port
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|call| call.starts_with("start:"))
    );
    assert_eq!(
        router
            .oneshot(request(
                Method::POST,
                "/v1/ppt-pro/threads/thread-ppt/prepare",
                &secret,
                Some("retired-prepare"),
                "{}",
            ))
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn starts_both_modes_atomically_and_replays_each_request_once() {
    let (state, secret, port) = state();
    let router = build_router(state);
    let intake = r#"{
      "intake": {
        "mode":"create",
        "scenario":"investmentCommittee",
        "focuses":["competitiveLandscape"],
        "pages":{"type":"adaptive"},
        "template":{"type":"smartDesign"},
        "referenceFileIds":[],
        "otherRequirements":"突出投资结论"
      }
    }"#;

    let mut body_text = String::new();
    for _ in 0..2 {
        let (status, response_body) = body(
            router
                .clone()
                .oneshot(request(
                    Method::POST,
                    "/v1/ppt-pro/conversations",
                    &secret,
                    Some("request-create"),
                    intake,
                ))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
        body_text = response_body;
    }

    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body_text).unwrap(),
        serde_json::json!({"threadId":"thread-ppt","turnId":"turn-ppt"})
    );

    let revision = r#"{
      "intake": {
        "mode":"reviseExisting",
        "sourcePptxFileId":"file-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "referenceFileIds":[],
        "otherRequirements":"只修改第 2 页"
      }
    }"#;
    let (status, _) = body(
        router
            .oneshot(request(
                Method::POST,
                "/v1/ppt-pro/conversations",
                &secret,
                Some("request-revision"),
                revision,
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(
        port.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|call| call.starts_with("start:"))
            .count(),
        2
    );
}

struct ChatCommands;
impl catalyst_local_api::ApiCommandPort for ChatCommands {
    fn execute(
        &self,
        _: catalyst_local_api::ApiCommand,
    ) -> catalyst_local_api::ApiCommandFuture<'_> {
        panic!("route must only authorize and delegate")
    }
    fn authorize_thread_read(
        &self,
        id: String,
        expected: catalyst_local_api::ExpectedAccountAuthority,
    ) -> catalyst_local_api::ApiCommandAuthorityValidationFuture<'_> {
        Box::pin(async move { id == "owned-thread" && expected.account_id() == "account-a" })
    }
}
#[tokio::test]
async fn chat_route_requires_desktop_host_and_owned_thread_before_ppt_service() {
    let (state, secret, port) = state();
    let host = CapabilityToken::generate().unwrap();
    let host_secret = host.bootstrap_secret();
    let state = state
        .with_desktop_host_authenticator(RequestAuthenticator::new(
            host,
            std::iter::empty::<String>(),
        ))
        .with_command_port(Arc::new(ChatCommands));
    for (thread, authorized, status) in [
        ("owned-thread", false, StatusCode::FORBIDDEN),
        ("foreign-thread", true, StatusCode::FORBIDDEN),
        ("owned-thread", true, StatusCode::OK),
    ] {
        let mut req = request(Method::POST, "/v1/desktop/ppt-pro/chat", &secret, None, &serde_json::json!({"threadId":thread,"turnId":"origin-turn","itemId":"call-1","operation":{"action":"status","requestId":"deck-1"}}).to_string());
        if authorized {
            req.headers_mut().insert(
                catalyst_local_api::DESKTOP_HOST_REQUEST_HEADER,
                host_secret.parse().unwrap(),
            );
        }
        assert_eq!(
            build_router(state.clone())
                .oneshot(req)
                .await
                .unwrap()
                .status(),
            status
        );
    }
    assert_eq!(
        *port.calls.lock().unwrap(),
        vec!["chat:account-a:owned-thread"]
    );
}

use std::sync::{Arc, Mutex, MutexGuard};

use axum::body::{Body, to_bytes};
use catalyst_local_api::{
    AccountSnapshot, ApiState, BootstrapSnapshot, CapabilityToken, EventJournal, ProductSnapshot,
    ProductState, RequestAuthenticator, RuntimeSnapshot, SandboxModeResource, SettingsPort,
    SettingsPortError, SettingsPortFuture, SettingsResource, SettingsUpdateRequest, ThemeResource,
    build_router,
};

#[test]
fn theme_contract_uses_only_the_four_canonical_ids() {
    for (theme, encoded) in [
        (ThemeResource::Professional, "professional"),
        (ThemeResource::Warm, "warm"),
        (ThemeResource::Clear, "clear"),
        (ThemeResource::Night, "night"),
    ] {
        assert_eq!(
            serde_json::to_value(theme).expect("serialize theme"),
            encoded
        );
    }
    assert!(serde_json::from_str::<ThemeResource>(r#""system""#).is_err());
    assert!(serde_json::from_str::<ThemeResource>(r#""dark""#).is_err());
}
use http::{Method, Request, StatusCode};
use tower::ServiceExt;

#[derive(Default)]
struct MemorySettingsPort {
    current: Mutex<SettingsResource>,
    updates: Mutex<usize>,
}

impl MemorySettingsPort {
    fn updates(&self) -> usize {
        *lock(&self.updates)
    }
}

impl SettingsPort for MemorySettingsPort {
    fn read(&self) -> SettingsPortFuture<'_, SettingsResource> {
        Box::pin(async move { Ok(lock(&self.current).clone()) })
    }

    fn update(&self, request: SettingsUpdateRequest) -> SettingsPortFuture<'_, SettingsResource> {
        Box::pin(async move {
            let mut current = lock(&self.current);
            if request.expected_revision != current.revision {
                return Err(SettingsPortError::revision_conflict());
            }
            if request.permissions.sandbox == SandboxModeResource::DangerFullAccess
                && !request.confirm_dangerous_access
            {
                return Err(SettingsPortError::dangerous_access_confirmation_required());
            }
            *lock(&self.updates) += 1;
            *current = SettingsResource {
                revision: current.revision + 1,
                appearance: request.appearance,
                privacy: request.privacy,
                permissions: request.permissions,
            };
            Ok(current.clone())
        })
    }
}

fn state() -> (ApiState, String, Arc<MemorySettingsPort>) {
    let token = CapabilityToken::generate().expect("token");
    let secret = token.bootstrap_secret();
    let port = Arc::new(MemorySettingsPort::default());
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-sensitive-marker", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active(),
            RuntimeSnapshot::ready(36),
        ),
        EventJournal::new("service-sensitive-marker", 32),
    )
    .with_settings_port(port.clone());
    (state, secret, port)
}

fn request(
    method: Method,
    uri: &str,
    secret: Option<&str>,
    request_id: Option<&str>,
    body: &str,
) -> Request<Body> {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(http::header::ORIGIN, "http://tauri.localhost");
    if let Some(secret) = secret {
        builder = builder.header(http::header::AUTHORIZATION, format!("Bearer {secret}"));
    }
    if let Some(request_id) = request_id {
        builder = builder.header("x-catalyst-request-id", request_id);
    }
    if !body.is_empty() {
        builder = builder.header(http::header::CONTENT_TYPE, "application/json");
    }
    builder.body(Body::from(body.to_owned())).expect("request")
}

async fn body(response: axum::response::Response) -> (StatusCode, String) {
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 64 * 1024)
        .await
        .expect("body");
    (status, String::from_utf8(bytes.to_vec()).expect("utf8"))
}

#[tokio::test]
async fn settings_are_authenticated_and_only_exact_replays_update_once() {
    let (state, secret, port) = state();
    let router = build_router(state);

    let unauthorized = router
        .clone()
        .oneshot(request(Method::GET, "/v1/settings", None, None, ""))
        .await
        .expect("unauthorized response");
    assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);

    let get = router
        .clone()
        .oneshot(request(
            Method::GET,
            "/v1/settings",
            Some(&secret),
            None,
            "",
        ))
        .await
        .expect("get response");
    let (status, get_body) = body(get).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&get_body).unwrap()["revision"],
        1
    );

    let update = r#"{
      "expectedRevision": 1,
      "appearance": {"theme":"night","language":"en-US"},
      "privacy": {"showReasoning":false},
      "permissions": {"approvalPolicy":"never","sandbox":"readOnly"}
    }"#;
    let missing_id = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/settings",
            Some(&secret),
            None,
            update,
        ))
        .await
        .expect("missing id response");
    assert_eq!(missing_id.status(), StatusCode::BAD_REQUEST);

    let mut responses = Vec::new();
    for _ in 0..2 {
        let response = router
            .clone()
            .oneshot(request(
                Method::POST,
                "/v1/settings",
                Some(&secret),
                Some("settings-1"),
                update,
            ))
            .await
            .expect("update response");
        responses.push(body(response).await);
    }
    assert_eq!(responses[0], responses[1]);
    assert_eq!(responses[0].0, StatusCode::OK);
    assert_eq!(port.updates(), 1);

    let changed_intent = r#"{
      "expectedRevision": 2,
      "appearance": {"theme":"professional","language":"zh-CN"},
      "privacy": {"showReasoning":true},
      "permissions": {"approvalPolicy":"onRequest","sandbox":"workspaceWrite"}
    }"#;
    let mismatched_replay = router
        .oneshot(request(
            Method::POST,
            "/v1/settings",
            Some(&secret),
            Some("settings-1"),
            changed_intent,
        ))
        .await
        .expect("mismatched replay response");
    let (status, mismatch_body) = body(mismatched_replay).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&mismatch_body).unwrap()["code"],
        "request_id_payload_mismatch"
    );
    assert_eq!(port.updates(), 1);
}

#[tokio::test]
async fn settings_fail_closed_for_stale_dangerous_and_unknown_requests() {
    let (state, secret, _port) = state();
    let router = build_router(state);
    let cases = [
        (
            r#"{"expectedRevision":0,"appearance":{"theme":"professional","language":"zh-CN"},"privacy":{"showReasoning":true},"permissions":{"approvalPolicy":"onRequest","sandbox":"workspaceWrite"}}"#,
            StatusCode::CONFLICT,
            "settings_revision_conflict",
        ),
        (
            r#"{"expectedRevision":1,"appearance":{"theme":"professional","language":"zh-CN"},"privacy":{"showReasoning":true},"permissions":{"approvalPolicy":"never","sandbox":"dangerFullAccess"}}"#,
            StatusCode::BAD_REQUEST,
            "dangerous_access_confirmation_required",
        ),
        (
            r#"{"expectedRevision":1,"appearance":{"theme":"professional","language":"zh-CN"},"privacy":{"showReasoning":true,"password":"DO_NOT_ECHO"},"permissions":{"approvalPolicy":"onRequest","sandbox":"workspaceWrite"}}"#,
            StatusCode::UNPROCESSABLE_ENTITY,
            "settings_request_invalid",
        ),
        (
            r#"{"expectedRevision":1,"appearance":{"theme":"DO_NOT_ECHO_INVALID_ENUM","language":"zh-CN"},"privacy":{"showReasoning":true},"permissions":{"approvalPolicy":"onRequest","sandbox":"workspaceWrite"}}"#,
            StatusCode::UNPROCESSABLE_ENTITY,
            "settings_request_invalid",
        ),
    ];
    for (index, (payload, expected_status, expected_code)) in cases.into_iter().enumerate() {
        let response = router
            .clone()
            .oneshot(request(
                Method::POST,
                "/v1/settings",
                Some(&secret),
                Some(&format!("settings-invalid-{index}")),
                payload,
            ))
            .await
            .expect("invalid response");
        let (status, body) = body(response).await;
        assert_eq!(status, expected_status);
        if !expected_code.is_empty() {
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&body).unwrap()["code"],
                expected_code
            );
        }
        assert!(!body.contains("DO_NOT_ECHO"));
        if expected_code == "settings_request_invalid" {
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&body).unwrap(),
                serde_json::json!({
                    "code": "settings_request_invalid",
                    "message": "Catalyst settings request is invalid.",
                    "action": "Review the supported settings values and retry."
                })
            );
        }
    }
}

#[tokio::test]
async fn settings_request_body_is_bounded_without_echoing_payload() {
    let (state, secret, port) = state();
    let marker = "DO_NOT_ECHO_OVERSIZED_SETTINGS";
    let oversized = format!(
        "{{\"expectedRevision\":1,\"appearance\":{{\"theme\":\"system\",\"language\":\"zh-CN\"}},\"privacy\":{{\"showReasoning\":true}},\"permissions\":{{\"approvalPolicy\":\"onRequest\",\"sandbox\":\"workspaceWrite\"}},\"padding\":\"{}{}\"}}",
        "x".repeat(20 * 1024),
        marker,
    );

    let response = build_router(state)
        .oneshot(request(
            Method::POST,
            "/v1/settings",
            Some(&secret),
            Some("settings-oversized"),
            &oversized,
        ))
        .await
        .expect("bounded response");
    let (status, response_body) = body(response).await;

    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&response_body).unwrap()["code"],
        "settings_request_invalid"
    );
    assert!(!response_body.contains(marker));
    assert_eq!(port.updates(), 0);
}

#[tokio::test]
async fn runtime_diagnostics_are_bounded_and_contain_no_bootstrap_or_raw_data() {
    let (state, secret, _port) = state();
    let response = build_router(state)
        .oneshot(request(
            Method::GET,
            "/v1/settings/runtime",
            Some(&secret),
            None,
            "",
        ))
        .await
        .expect("diagnostics response");
    let (status, body) = body(response).await;
    assert_eq!(status, StatusCode::OK);
    let value: serde_json::Value = serde_json::from_str(&body).expect("diagnostics json");
    assert_eq!(value["runtime"], "catalyst-app-server");
    assert_eq!(value["apiVersion"], "v1");
    assert_eq!(value["privateProtocolVersion"], 36);
    assert_eq!(value["productState"], "ready");
    assert!(
        value["checks"]
            .as_array()
            .is_some_and(|checks| checks.len() == 2)
    );
    for forbidden in [
        "service-sensitive-marker",
        "capabilityToken",
        "environment",
        "arguments",
        "password",
        "secret",
        "path",
    ] {
        assert!(!body.contains(forbidden), "diagnostics leaked {forbidden}");
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

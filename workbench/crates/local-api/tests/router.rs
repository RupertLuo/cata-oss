use axum::body::{Body, to_bytes};
use catalyst_local_api::{
    AccountAuthoritySource, AccountSnapshot, ApiCommandError, ApiState, BootstrapSnapshot,
    CapabilityToken, DESKTOP_HOST_REQUEST_HEADER, DesktopBrowserAuthorityPort, EventJournal,
    ProductSnapshot, ProductState, QccBrowserOwnerAuthority, RequestAuthenticator, RuntimeSnapshot,
    build_router,
};
use http::{Request, StatusCode};
use std::sync::Arc;
use tower::ServiceExt;

fn state() -> (ApiState, String) {
    let token = CapabilityToken::generate().unwrap();
    let secret = token.bootstrap_secret();
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-1", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active(),
            RuntimeSnapshot::ready(36),
        ),
        EventJournal::new("service-1", 32),
    );
    (state, secret)
}

fn request(uri: &str, secret: Option<&str>, origin: Option<&str>) -> Request<Body> {
    let mut builder = Request::builder().uri(uri);
    if let Some(secret) = secret {
        builder = builder.header(http::header::AUTHORIZATION, format!("Bearer {secret}"));
    }
    if let Some(origin) = origin {
        builder = builder.header(http::header::ORIGIN, origin);
    }
    builder.body(Body::empty()).unwrap()
}

async fn body_json(response: axum::response::Response) -> serde_json::Value {
    serde_json::from_slice(&to_bytes(response.into_body(), 64 * 1024).await.unwrap()).unwrap()
}

#[tokio::test]
async fn routes_require_capability_and_exact_origin() {
    let (state, secret) = state();
    let router = build_router(state);

    let unauthenticated = router
        .clone()
        .oneshot(request(
            "/v1/bootstrap",
            None,
            Some("http://tauri.localhost"),
        ))
        .await
        .unwrap();
    assert_eq!(unauthenticated.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        body_json(unauthenticated).await,
        serde_json::json!({
            "code": "unauthorized",
            "message": "request capability is invalid"
        })
    );

    let wrong_origin = router
        .clone()
        .oneshot(request(
            "/v1/bootstrap",
            Some(&secret),
            Some("http://evil.localhost"),
        ))
        .await
        .unwrap();
    assert_eq!(wrong_origin.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        body_json(wrong_origin).await,
        serde_json::json!({
            "code": "origin_denied",
            "message": "request origin is not allowed"
        })
    );
}

// Persistence/status regression: real isolated manifest and SQLite through the authenticated
// router. This does not qualify an old desktop binary or native recovery dialogs.
#[tokio::test]
async fn data_health_preserves_read_only_state_and_rejects_future_schema_purge() {
    use migration_support::manifest::{DatabaseState, SchemaManifest, write_manifest};
    let root = tempfile::tempdir().unwrap();
    let mut manifest = SchemaManifest::new("fixture");
    manifest.set_database("automations", 10, DatabaseState::ReadOnlyDegraded, None);
    write_manifest(root.path(), &manifest).unwrap();
    let database = root.path().join("automations-v1.sqlite3");
    let connection = rusqlite::Connection::open(&database).unwrap();
    connection.execute_batch("CREATE TABLE automation_runs (quarantined INTEGER); INSERT INTO automation_runs VALUES (1); PRAGMA user_version=10;").unwrap();
    let (state, secret) = state();
    let router = build_router(state.with_data_root(root.path().to_owned()));
    let response = router
        .clone()
        .oneshot(request(
            "/v1/system/data-health",
            Some(&secret),
            Some("http://tauri.localhost"),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = body_json(response).await;
    assert_eq!(body["databases"][0]["status"], "read_only_degraded");
    assert_eq!(body["databases"][0]["version"], 10);
    let mut purge = request(
        "/v1/system/data-health/automations/quarantine/purge",
        Some(&secret),
        Some("http://tauri.localhost"),
    );
    *purge.method_mut() = http::Method::POST;
    let response = router.oneshot(purge).await.unwrap();
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert_eq!(
        connection
            .query_row("SELECT COUNT(*) FROM automation_runs", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        connection
            .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        10
    );
}

#[tokio::test]
async fn qcc_browser_authority_requires_desktop_host_proof() {
    let (state, secret) = state();
    let host_token = CapabilityToken::generate().unwrap();
    let host_secret = host_token.bootstrap_secret();
    let router = build_router(
        state
            .with_desktop_host_authenticator(RequestAuthenticator::new(
                host_token,
                std::iter::empty::<String>(),
            ))
            .with_desktop_browser_authority_port(Arc::new(TestDesktopBrowserAuthority)),
    );

    let renderer = router
        .clone()
        .oneshot(request(
            "/v1/desktop/qcc-browser/authority",
            Some(&secret),
            Some("http://tauri.localhost"),
        ))
        .await
        .unwrap();
    assert_eq!(renderer.status(), StatusCode::FORBIDDEN);

    let repeated_renderer_capability = router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/v1/desktop/qcc-browser/authority")
                .header(http::header::AUTHORIZATION, format!("Bearer {secret}"))
                .header(http::header::ORIGIN, "http://tauri.localhost")
                .header(DESKTOP_HOST_REQUEST_HEADER, &secret)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(repeated_renderer_capability.status(), StatusCode::FORBIDDEN);

    let host = router
        .oneshot(
            Request::builder()
                .uri("/v1/desktop/qcc-browser/authority")
                .header(http::header::AUTHORIZATION, format!("Bearer {secret}"))
                .header(http::header::ORIGIN, "http://tauri.localhost")
                .header(DESKTOP_HOST_REQUEST_HEADER, &host_secret)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(host.status(), StatusCode::OK);
    assert_eq!(host.headers()[http::header::CACHE_CONTROL], "no-store");
    assert_eq!(
        body_json(host).await,
        serde_json::json!({
            "serviceInstanceId": "service-1",
            "accountEpoch": 7,
            "ownerNamespaceId": "opaque_owner_a"
        })
    );
}

#[tokio::test]
async fn qcc_browser_authority_fails_closed_for_every_non_ready_product_state() {
    let cases = [
        (ProductState::SignedOut, AccountSnapshot::signed_out()),
        (
            ProductState::InviteRequired,
            AccountSnapshot::invite_required(),
        ),
        (
            ProductState::Expired,
            AccountSnapshot::expired("opaque-account"),
        ),
        (
            ProductState::Revoked,
            AccountSnapshot::revoked("opaque-account"),
        ),
        (
            ProductState::Switching,
            AccountSnapshot::switching(Some("opaque-account".to_owned())),
        ),
        (
            ProductState::Degraded,
            AccountSnapshot::active_account("opaque-account"),
        ),
    ];
    for (product_state, account) in cases {
        let token = CapabilityToken::generate().unwrap();
        let secret = token.bootstrap_secret();
        let host_token = CapabilityToken::generate().unwrap();
        let host_secret = host_token.bootstrap_secret();
        let state = ApiState::new(
            RequestAuthenticator::new(token, ["http://tauri.localhost"]),
            BootstrapSnapshot::new("service-1", product_state, 36),
            ProductSnapshot::new(
                1,
                product_state,
                account.with_authority(9, AccountAuthoritySource::Live),
                RuntimeSnapshot::ready(36),
            ),
            EventJournal::new("service-1", 32),
        )
        .with_desktop_host_authenticator(RequestAuthenticator::new(
            host_token,
            std::iter::empty::<String>(),
        ))
        .with_desktop_browser_authority_port(Arc::new(TestDesktopBrowserAuthority));
        let response = build_router(state)
            .oneshot(
                Request::builder()
                    .uri("/v1/desktop/qcc-browser/authority")
                    .header(http::header::AUTHORIZATION, format!("Bearer {secret}"))
                    .header(http::header::ORIGIN, "http://tauri.localhost")
                    .header(DESKTOP_HOST_REQUEST_HEADER, &host_secret)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body = body_json(response).await;
        assert_eq!(body["code"], "qcc_browser_authority_unavailable");
        assert!(body.to_string().find("opaque-account").is_none());
    }
}

struct TestDesktopBrowserAuthority;

impl DesktopBrowserAuthorityPort for TestDesktopBrowserAuthority {
    fn qcc_browser_authority(&self) -> Result<QccBrowserOwnerAuthority, ApiCommandError> {
        Ok(QccBrowserOwnerAuthority {
            account_epoch: 7,
            owner_namespace_id: "opaque_owner_a".to_owned(),
        })
    }
}

#[tokio::test]
async fn opaque_electron_origin_accepts_missing_header_with_capability() {
    let token = CapabilityToken::generate().unwrap();
    let secret = token.bootstrap_secret();
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["null"]),
        BootstrapSnapshot::new("service-1", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active(),
            RuntimeSnapshot::ready(36),
        ),
        EventJournal::new("service-1", 32),
    );
    let router = build_router(state);

    let authenticated = router
        .clone()
        .oneshot(request("/v1/bootstrap", Some(&secret), None))
        .await
        .unwrap();
    assert_eq!(authenticated.status(), StatusCode::OK);

    let websocket_style_origin = router
        .clone()
        .oneshot(request("/v1/bootstrap", Some(&secret), Some("file://")))
        .await
        .unwrap();
    assert_eq!(websocket_style_origin.status(), StatusCode::OK);

    let unauthenticated = router
        .oneshot(request("/v1/bootstrap", None, None))
        .await
        .unwrap();
    assert_eq!(unauthenticated.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn bootstrap_and_snapshot_are_stable_authenticated_resources() {
    let (state, secret) = state();
    let router = build_router(state.clone());
    let bootstrap = router
        .clone()
        .oneshot(request(
            "/v1/bootstrap",
            Some(&secret),
            Some("http://tauri.localhost"),
        ))
        .await
        .unwrap();
    assert_eq!(bootstrap.status(), StatusCode::OK);
    let bootstrap = body_json(bootstrap).await;
    assert_eq!(bootstrap["privateProtocolVersion"], 36);
    assert!(bootstrap.get("capabilityToken").is_none());

    state.replace_snapshot(ProductSnapshot::new(
        2,
        ProductState::Degraded,
        AccountSnapshot::active(),
        RuntimeSnapshot::ready(36),
    ));
    let snapshot = router
        .clone()
        .oneshot(request(
            "/v1/snapshot",
            Some(&secret),
            Some("http://tauri.localhost"),
        ))
        .await
        .unwrap();
    assert_eq!(snapshot.status(), StatusCode::OK);
    assert_eq!(body_json(snapshot).await["revision"], 2);

    let missing = router
        .oneshot(request(
            "/v1/missing",
            Some(&secret),
            Some("http://tauri.localhost"),
        ))
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn stale_snapshot_revision_cannot_replace_newer_state() {
    let (state, secret) = state();
    let router = build_router(state.clone());
    state.replace_snapshot(ProductSnapshot::new(
        3,
        ProductState::Degraded,
        AccountSnapshot::active(),
        RuntimeSnapshot::ready(36),
    ));
    state.replace_snapshot(ProductSnapshot::new(
        2,
        ProductState::Ready,
        AccountSnapshot::active(),
        RuntimeSnapshot::ready(36),
    ));
    let snapshot = router
        .oneshot(request(
            "/v1/snapshot",
            Some(&secret),
            Some("http://tauri.localhost"),
        ))
        .await
        .unwrap();
    let snapshot = body_json(snapshot).await;
    assert_eq!(snapshot["revision"], 3);
    assert_eq!(snapshot["state"], "degraded");
}

#[tokio::test]
async fn exact_origin_cors_preflight_needs_no_bearer_but_business_requests_still_do() {
    let (state, secret) = state();
    let router = build_router(state);
    let preflight = router
        .clone()
        .oneshot(
            Request::builder()
                .method(http::Method::OPTIONS)
                .uri("/v1/threads")
                .header(http::header::ORIGIN, "http://tauri.localhost")
                .header(http::header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
                .header(
                    http::header::ACCESS_CONTROL_REQUEST_HEADERS,
                    "authorization,content-type,x-catalyst-request-id",
                )
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(preflight.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        preflight
            .headers()
            .get(http::header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .unwrap(),
        "http://tauri.localhost"
    );
    assert!(
        preflight
            .headers()
            .get(http::header::ACCESS_CONTROL_ALLOW_HEADERS)
            .unwrap()
            .to_str()
            .unwrap()
            .contains("authorization")
    );

    let denied = router
        .clone()
        .oneshot(
            Request::builder()
                .method(http::Method::OPTIONS)
                .uri("/v1/threads")
                .header(http::header::ORIGIN, "http://evil.localhost")
                .header(http::header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);

    let actual = router
        .oneshot(request(
            "/v1/bootstrap",
            Some(&secret),
            Some("http://tauri.localhost"),
        ))
        .await
        .unwrap();
    assert_eq!(actual.status(), StatusCode::OK);
    assert_eq!(
        actual
            .headers()
            .get(http::header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .unwrap(),
        "http://tauri.localhost"
    );
}

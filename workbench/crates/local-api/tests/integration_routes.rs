// Responsibility (core): curated plugin/MCP/skill command dispatch and secret-free request/response
// contracts; request-id replay, mutation exclusivity and one invalidation after applied refresh
// failure. Plugin exclusion and shared MCP inventory exclusion are distinct scope invariants.
// Fixture owner: this file's independent router/ApiState and recording or Notify-controlled ports;
// concurrency cases join request/release futures in a bounded scope, without installing plugins.
// Trigger: integration routes, mutation/replay scopes, curated resources or shared port fixtures.
// Minimum: cargo test --locked -p catalyst-local-api --test integration_routes <case> -- --exact
// Use a full case name and verify nonzero collection per 320; shared setup changes select target.
// Does not prove Runtime plugin execution, real MCP OAuth, credential storage or remote catalogs.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::body::{Body, to_bytes};
use catalyst_local_api::{
    AccountSnapshot, ApiCommand, ApiCommandError, ApiCommandFuture, ApiCommandPort,
    ApiCommandResult, ApiState, BootstrapSnapshot, CapabilityToken, EventJournal,
    IntegrationCatalogResource, IntegrationMcpResource, IntegrationPluginResource,
    IntegrationSkillResource, McpAuthStatusResource, McpOauthStartResource, McpServerResource,
    PluginTrustResource, ProductSnapshot, ProductState, Replay, RequestAuthenticator,
    RuntimeSnapshot, SkillReferenceResource, ThreadPluginGrantsResource,
    ThreadSkillDefaultsResource, build_router,
};
use http::{Method, Request, StatusCode};
use tokio::sync::Notify;
use tower::ServiceExt;

const FIXTURE_ACCOUNT_ID: &str = "fixture-owner";
const BLOCKING_PORT_START_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

#[derive(Default)]
struct RecordingPort {
    calls: Mutex<Vec<String>>,
}

impl RecordingPort {
    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }
}

impl ApiCommandPort for RecordingPort {
    fn execute(&self, command: ApiCommand) -> ApiCommandFuture<'_> {
        Box::pin(async move {
            let (call, result) = match command {
                ApiCommand::IntegrationCatalog => (
                    "integrations.catalog".to_string(),
                    ApiCommandResult::IntegrationCatalog(IntegrationCatalogResource {
                        local_skills_incomplete: false,
                        skills: vec![IntegrationSkillResource {
                            id: "market-report".into(),
                            version: "1.0.0".into(),
                            display_name: "Market Report".into(),
                            description: "Private research workflow".into(),
                            short_description: None,
                            source: "Catalyst".into(),
                            protected: true,
                            explicit_only: true,
                            enabled: true,
                        }],
                        plugins: vec![IntegrationPluginResource {
                            id: "drive".into(),
                            version: Some("1.2.3".into()),
                            available_version: None,
                            update_available: false,
                            display_name: "Drive".into(),
                            description: Some("Files".into()),
                            trust: PluginTrustResource::Reviewed,
                            installed: true,
                            enabled: true,
                            permissions: vec!["Read".into()],
                            capability_roots: Vec::new(),
                        }],
                    }),
                ),
                ApiCommand::IntegrationMcp => (
                    "integrations.mcp".to_string(),
                    ApiCommandResult::IntegrationMcp(IntegrationMcpResource {
                        servers: vec![McpServerResource {
                            name: "remote".into(),
                            enabled: Some(true),
                            required: Some(false),
                            transport: None,
                            server_name: Some("remote-server".into()),
                            server_version: Some("1.0.0".into()),
                            auth_status: Some(McpAuthStatusResource::OAuth),
                            tool_names: vec!["search".into()],
                            resource_count: 0,
                            resource_template_count: 0,
                        }],
                        stdio_recipes: Vec::new(),
                    }),
                ),
                ApiCommand::McpServerUpsert { name, request } => (
                    format!("mcp.upsert:{name}:{}", request.enabled),
                    ApiCommandResult::IntegrationMcp(IntegrationMcpResource {
                        servers: Vec::new(),
                        stdio_recipes: Vec::new(),
                    }),
                ),
                ApiCommand::McpServerRemove { name } => (
                    format!("mcp.remove:{name}"),
                    ApiCommandResult::IntegrationMcp(IntegrationMcpResource {
                        servers: Vec::new(),
                        stdio_recipes: Vec::new(),
                    }),
                ),
                ApiCommand::McpOauthStart { name } => (
                    format!("mcp.oauth:{name}"),
                    ApiCommandResult::McpOauthStart(McpOauthStartResource {
                        authorization_url: "https://login.example.test/authorize".into(),
                    }),
                ),
                ApiCommand::McpReload => (
                    "mcp.reload".into(),
                    ApiCommandResult::IntegrationMcp(IntegrationMcpResource {
                        servers: Vec::new(),
                        stdio_recipes: Vec::new(),
                    }),
                ),
                ApiCommand::PluginInstall { plugin_id } => (
                    format!("plugin.install:{plugin_id}"),
                    ApiCommandResult::IntegrationCatalog(IntegrationCatalogResource {
                        local_skills_incomplete: false,
                        skills: Vec::new(),
                        plugins: Vec::new(),
                    }),
                ),
                ApiCommand::PluginUninstall { plugin_id } => (
                    format!("plugin.uninstall:{plugin_id}"),
                    ApiCommandResult::IntegrationCatalog(IntegrationCatalogResource {
                        local_skills_incomplete: false,
                        skills: Vec::new(),
                        plugins: Vec::new(),
                    }),
                ),
                ApiCommand::SkillEnabled { name, request } => (
                    format!("skill.enabled:{name}:{}", request.enabled),
                    ApiCommandResult::IntegrationCatalog(IntegrationCatalogResource {
                        local_skills_incomplete: false,
                        skills: Vec::new(),
                        plugins: Vec::new(),
                    }),
                ),
                ApiCommand::ThreadSkillDefaultsRead { thread_id } => (
                    format!("skill-defaults.read:{thread_id}"),
                    ApiCommandResult::ThreadSkillDefaults(ThreadSkillDefaultsResource {
                        thread_id,
                        revision: 2,
                        skills: Vec::new(),
                    }),
                ),
                ApiCommand::ThreadSkillDefaultsUpdate { thread_id, request } => (
                    format!(
                        "skill-defaults.update:{thread_id}:{}:{}",
                        request.expected_revision, request.skills[0].id
                    ),
                    ApiCommandResult::ThreadSkillDefaults(ThreadSkillDefaultsResource {
                        thread_id,
                        revision: request.expected_revision + 1,
                        skills: request.skills,
                    }),
                ),
                ApiCommand::ThreadPluginGrantsRead { thread_id } => (
                    format!("plugin-grants.read:{thread_id}"),
                    ApiCommandResult::ThreadPluginGrants(ThreadPluginGrantsResource {
                        thread_id,
                        revision: 2,
                        grants: Vec::new(),
                    }),
                ),
                ApiCommand::ThreadPluginGrantsUpdate { thread_id, request } => (
                    format!(
                        "plugin-grants.update:{thread_id}:{}",
                        request.expected_revision
                    ),
                    ApiCommandResult::ThreadPluginGrants(ThreadPluginGrantsResource {
                        thread_id,
                        revision: request.expected_revision + 1,
                        grants: request.grants,
                    }),
                ),
                other => panic!("unexpected command: {other:?}"),
            };
            self.calls.lock().unwrap().push(call);
            Ok::<_, ApiCommandError>(result)
        })
    }
}

fn state() -> (ApiState, String, Arc<RecordingPort>, EventJournal) {
    let token = CapabilityToken::generate().unwrap();
    let secret = token.bootstrap_secret();
    let port = Arc::new(RecordingPort::default());
    let journal = EventJournal::new("service-1", 32);
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-1", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active_account(FIXTURE_ACCOUNT_ID),
            RuntimeSnapshot::ready(36),
        ),
        journal.clone(),
    )
    .with_command_port(port.clone());
    (state, secret, port, journal)
}

struct BlockingPort {
    calls: AtomicUsize,
    started: Notify,
    release: Notify,
}

impl BlockingPort {
    fn new() -> Self {
        Self {
            calls: AtomicUsize::new(0),
            started: Notify::new(),
            release: Notify::new(),
        }
    }
}

impl ApiCommandPort for BlockingPort {
    fn execute(&self, command: ApiCommand) -> ApiCommandFuture<'_> {
        Box::pin(async move {
            assert!(matches!(command, ApiCommand::PluginInstall { .. }));
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.started.notify_one();
            self.release.notified().await;
            Ok(ApiCommandResult::IntegrationCatalog(
                IntegrationCatalogResource {
                    local_skills_incomplete: false,
                    skills: Vec::new(),
                    plugins: Vec::new(),
                },
            ))
        })
    }
}

struct McpBlockingPort {
    calls: AtomicUsize,
    started: Notify,
    release: Notify,
}

impl McpBlockingPort {
    fn new() -> Self {
        Self {
            calls: AtomicUsize::new(0),
            started: Notify::new(),
            release: Notify::new(),
        }
    }
}

impl ApiCommandPort for McpBlockingPort {
    fn execute(&self, command: ApiCommand) -> ApiCommandFuture<'_> {
        Box::pin(async move {
            let call = self.calls.fetch_add(1, Ordering::SeqCst);
            if call == 0 {
                assert!(matches!(command, ApiCommand::McpServerUpsert { .. }));
                self.started.notify_one();
                self.release.notified().await;
            }
            Ok(ApiCommandResult::IntegrationMcp(IntegrationMcpResource {
                servers: Vec::new(),
                stdio_recipes: Vec::new(),
            }))
        })
    }
}

fn mcp_blocking_state() -> (ApiState, String, Arc<McpBlockingPort>) {
    let token = CapabilityToken::generate().unwrap();
    let secret = token.bootstrap_secret();
    let port = Arc::new(McpBlockingPort::new());
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-1", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active_account(FIXTURE_ACCOUNT_ID),
            RuntimeSnapshot::ready(36),
        ),
        EventJournal::new("service-1", 32),
    )
    .with_command_port(port.clone());
    (state, secret, port)
}

fn blocking_state() -> (ApiState, String, Arc<BlockingPort>) {
    let token = CapabilityToken::generate().unwrap();
    let secret = token.bootstrap_secret();
    let port = Arc::new(BlockingPort::new());
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-1", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active_account(FIXTURE_ACCOUNT_ID),
            RuntimeSnapshot::ready(36),
        ),
        EventJournal::new("service-1", 32),
    )
    .with_command_port(port.clone());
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
    builder.body(Body::from(body.to_owned())).unwrap()
}

async fn json(response: axum::response::Response) -> serde_json::Value {
    serde_json::from_slice(&to_bytes(response.into_body(), 128 * 1024).await.unwrap()).unwrap()
}

#[tokio::test]
async fn catalog_is_auth_gated_and_serializes_only_curated_fields() {
    let (state, secret, port, _) = state();
    let router = build_router(state);
    let denied = router
        .clone()
        .oneshot(request(
            Method::GET,
            "/v1/integrations/catalog",
            None,
            None,
            "",
        ))
        .await
        .unwrap();
    assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
    assert!(port.calls().is_empty());

    let response = router
        .oneshot(request(
            Method::GET,
            "/v1/integrations/catalog",
            Some(&secret),
            None,
            "",
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let public = json(response).await.to_string();
    assert!(public.contains("market-report"));
    assert!(public.contains("drive"));
    assert!(!public.contains("localSkillsIncomplete"));
    for forbidden in ["marketplacePath", "skillBody", "token", "authorization"] {
        assert!(!public.contains(forbidden));
    }
}

struct AppliedRefreshRequiredPort {
    calls: AtomicUsize,
}

impl ApiCommandPort for AppliedRefreshRequiredPort {
    fn execute(&self, command: ApiCommand) -> ApiCommandFuture<'_> {
        Box::pin(async move {
            assert!(matches!(command, ApiCommand::PluginInstall { .. }));
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(ApiCommandResult::MutationAppliedRefreshRequired)
        })
    }
}

fn applied_refresh_state() -> (
    ApiState,
    String,
    Arc<AppliedRefreshRequiredPort>,
    EventJournal,
) {
    let token = CapabilityToken::generate().unwrap();
    let secret = token.bootstrap_secret();
    let port = Arc::new(AppliedRefreshRequiredPort {
        calls: AtomicUsize::new(0),
    });
    let journal = EventJournal::new("service-1", 32);
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-1", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active_account(FIXTURE_ACCOUNT_ID),
            RuntimeSnapshot::ready(36),
        ),
        journal.clone(),
    )
    .with_command_port(port.clone());
    (state, secret, port, journal)
}

#[tokio::test]
async fn put_routes_are_allowed_by_exact_origin_cors_preflight() {
    let (state, _secret, port, _) = state();
    let response = build_router(state)
        .oneshot(
            Request::builder()
                .method(Method::OPTIONS)
                .uri("/v1/integrations/mcp/remote")
                .header(http::header::ORIGIN, "http://tauri.localhost")
                .header(http::header::ACCESS_CONTROL_REQUEST_METHOD, "PUT")
                .header(
                    http::header::ACCESS_CONTROL_REQUEST_HEADERS,
                    "authorization,content-type,x-catalyst-request-id",
                )
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert!(
        response
            .headers()
            .get(http::header::ACCESS_CONTROL_ALLOW_METHODS)
            .unwrap()
            .to_str()
            .unwrap()
            .split(',')
            .any(|method| method.trim() == "PUT")
    );
    assert!(port.calls().is_empty());
}

#[tokio::test]
async fn mcp_upsert_rejects_inline_secrets_and_invalid_identifiers() {
    let (state, secret, port, _) = state();
    let router = build_router(state);
    let inline_secret = serde_json::json!({
        "enabled": true,
        "required": false,
        "transport": {
            "type": "http",
            "url": "https://example.test/mcp",
            "bearerToken": "SECRET"
        }
    })
    .to_string();
    let response = router
        .clone()
        .oneshot(request(
            Method::PUT,
            "/v1/integrations/mcp/remote",
            Some(&secret),
            Some("mcp-1"),
            &inline_secret,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(json(response).await["code"], "integration_body_invalid");

    for (index, args) in [
        vec!["--token=SECRET"],
        vec!["--api-key", "SECRET"],
        vec!["Authorization=Bearer SECRET"],
        vec!["KEY=value"],
        vec![r#"{"credential":"SECRET"}"#],
        vec!["https://example.test/callback?access_token=SECRET"],
        vec!["sk-proj-7QmK4vN2xP9cR6tY3wL8hF5aD1sJ0zX"],
        vec!["ghp_7QmK4vN2xP9cR6tY3wL8hF5aD1sJ0zX"],
        vec!["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature"],
        vec!["7QmK4vN2xP9cR6tY3wL8hF5aD1sJ0zX8bC2eG6"],
        vec!["abc123secret"],
        vec!["purealphabeticsecret"],
        vec!["segment.one"],
    ]
    .into_iter()
    .enumerate()
    {
        let body = serde_json::json!({
            "enabled": true,
            "required": false,
            "transport": {
                "type": "stdio",
                "command": "node",
                "args": args,
                "envVars": []
            }
        })
        .to_string();
        let response = router
            .clone()
            .oneshot(request(
                Method::PUT,
                "/v1/integrations/mcp/unsafe",
                Some(&secret),
                Some(&format!("mcp-stdio-secret-{index}")),
                &body,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{args:?}");
        assert_eq!(json(response).await["code"], "integration_body_invalid");
    }

    for (index, args) in [
        serde_json::json!([{"type": "literal", "value": "secret"}]),
        serde_json::json!([{"type": "flag", "name": "--safe", "value": "secret"}]),
        serde_json::json!([{"value": {"nested": "secret"}}]),
    ]
    .into_iter()
    .enumerate()
    {
        let body = serde_json::json!({
            "transport": {
                "type": "stdio",
                "command": "node",
                "args": args,
                "envVars": []
            }
        })
        .to_string();
        let response = router
            .clone()
            .oneshot(request(
                Method::PUT,
                "/v1/integrations/mcp/unsafe",
                Some(&secret),
                Some(&format!("mcp-stdio-unknown-{index}")),
                &body,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    for (index, credential_url) in [
        "https://example.test/mcp?X-Amz-Credential=credential&X-Amz-Security-Token=token&X-Amz-Signature=signature",
        "https://example.test/mcp?client_secret=secret",
        "https://example.test/mcp#auth_token=token",
    ]
    .into_iter()
    .enumerate()
    {
        let body = serde_json::json!({
            "enabled": true,
            "required": false,
            "transport": {"type": "http", "url": credential_url, "envHttpHeaders": []}
        })
        .to_string();
        let response = router
            .clone()
            .oneshot(request(
                Method::PUT,
                "/v1/integrations/mcp/remote",
                Some(&secret),
                Some(&format!("mcp-credential-{index}")),
                &body,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{credential_url}");
        assert_eq!(json(response).await["code"], "integration_body_invalid");
    }

    let url_secret = serde_json::json!({
        "enabled": true,
        "required": false,
        "transport": {
            "type": "http",
            "url": "https://example.test/mcp?access_token=SECRET",
            "envHttpHeaders": []
        }
    })
    .to_string();
    let response = router
        .clone()
        .oneshot(request(
            Method::PUT,
            "/v1/integrations/mcp/remote",
            Some(&secret),
            Some("mcp-url-secret"),
            &url_secret,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(json(response).await["code"], "integration_body_invalid");

    let safe = serde_json::json!({
        "enabled": true,
        "required": false,
        "transport": {
            "type": "http",
            "url": "https://example.test/mcp",
            "bearerTokenEnvVar": "MCP_TOKEN",
            "envHttpHeaders": []
        }
    })
    .to_string();
    let response = router
        .oneshot(request(
            Method::PUT,
            "/v1/integrations/mcp/bad.name",
            Some(&secret),
            Some("mcp-2"),
            &safe,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(json(response).await["code"], "integration_id_invalid");
    assert!(port.calls().is_empty());
}

#[tokio::test]
async fn revisioned_skill_defaults_replay_once_and_publish_one_safe_event() {
    let (state, secret, port, journal) = state();
    let router = build_router(state);
    let body = serde_json::json!({
        "expectedRevision": 2,
        "skills": [{"id": "market-report", "version": "1.0.0"}]
    })
    .to_string();

    for _ in 0..2 {
        let response = router
            .clone()
            .oneshot(request(
                Method::PUT,
                "/v1/threads/thread-1/skill-defaults",
                Some(&secret),
                Some("defaults-1"),
                &body,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(json(response).await["revision"], 3);
    }
    assert_eq!(
        port.calls(),
        ["skill-defaults.update:thread-1:2:market-report"]
    );
    let Replay::Events(events) = journal.replay_after(0) else {
        panic!("expected event replay")
    };
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind(), "integrations.updated");
    assert_eq!(
        events[0].payload(),
        &serde_json::json!({"scope": "skillDefaults", "threadId": "thread-1"})
    );
}

#[tokio::test]
async fn distinct_request_ids_cannot_mutate_the_same_plugin_concurrently() {
    let (state, secret, port) = blocking_state();
    let router = build_router(state);
    let first = {
        let router = router.clone();
        let secret = secret.clone();
        async move {
            router
                .oneshot(request(
                    Method::POST,
                    "/v1/integrations/plugins/drive/install",
                    Some(&secret),
                    Some("plugin-1"),
                    "",
                ))
                .await
                .unwrap()
        }
    };
    let inspect = async {
        tokio::time::timeout(BLOCKING_PORT_START_TIMEOUT, port.started.notified())
            .await
            .expect("plugin mutation must reach the blocking command port");

        let second = tokio::time::timeout(
            std::time::Duration::from_millis(250),
            router.oneshot(request(
                Method::DELETE,
                "/v1/integrations/plugins/drive",
                Some(&secret),
                Some("plugin-2"),
                "",
            )),
        )
        .await
        .expect("a concurrent mutation must fail without waiting")
        .unwrap();
        assert_eq!(second.status(), StatusCode::CONFLICT);
        assert_eq!(json(second).await["code"], "resource_mutation_in_flight");
        assert_eq!(port.calls.load(Ordering::SeqCst), 1);

        port.release.notify_one();
    };
    // Both requests stay in this scope and are dropped together if inspection fails.
    let (response, ()) = tokio::time::timeout(BLOCKING_PORT_START_TIMEOUT * 2, async {
        tokio::join!(first, inspect)
    })
    .await
    .expect("concurrent mutation and its owner must finish within the deadline");
    assert_eq!(response.status(), StatusCode::OK);
}

#[tokio::test]
async fn all_mcp_inventory_mutations_share_one_exclusive_scope() {
    let (state, secret, port) = mcp_blocking_state();
    let router = build_router(state);
    let body = serde_json::json!({
        "enabled": true,
        "required": false,
        "transport": {
            "type": "stdioRecipe", "recipeId": "fetch-uvx", "recipeVersion": "1"
        }
    })
    .to_string();
    let first = {
        let router = router.clone();
        let secret = secret.clone();
        async move {
            router
                .oneshot(request(
                    Method::PUT,
                    "/v1/integrations/mcp/docs",
                    Some(&secret),
                    Some("mcp-first"),
                    &body,
                ))
                .await
                .unwrap()
        }
    };
    let inspect = async {
        tokio::time::timeout(BLOCKING_PORT_START_TIMEOUT, port.started.notified())
            .await
            .expect("MCP mutation must reach the blocking command port");

        let second = router
            .oneshot(request(
                Method::POST,
                "/v1/integrations/mcp/reload",
                Some(&secret),
                Some("mcp-second"),
                "",
            ))
            .await
            .unwrap();
        assert_eq!(second.status(), StatusCode::CONFLICT);
        assert_eq!(json(second).await["code"], "resource_mutation_in_flight");
        assert_eq!(port.calls.load(Ordering::SeqCst), 1);

        port.release.notify_one();
    };
    // Both requests stay in this scope and are dropped together if inspection fails.
    let (response, ()) = tokio::time::timeout(BLOCKING_PORT_START_TIMEOUT * 2, async {
        tokio::join!(first, inspect)
    })
    .await
    .expect("concurrent mutation and its owner must finish within the deadline");
    assert_eq!(response.status(), StatusCode::OK);
}

#[tokio::test]
async fn integration_body_limit_returns_a_stable_error_without_calling_core() {
    let (api_state, secret, port, _) = state();
    let oversized = serde_json::json!({
        "enabled": true,
        "required": false,
        "transport": {"type": "stdioRecipe", "recipeId": "x".repeat(70_000), "recipeVersion": "1"}
    })
    .to_string();
    let response = build_router(api_state)
        .oneshot(request(
            Method::PUT,
            "/v1/integrations/mcp/remote",
            Some(&secret),
            Some("mcp-large"),
            &oversized,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(json(response).await["code"], "integration_body_invalid");
    assert!(port.calls().is_empty());

    let (state, secret, port, _) = state();
    let response = build_router(state)
        .oneshot(request(
            Method::POST,
            "/v1/integrations/plugins/drive/install",
            Some(&secret),
            Some("plugin-large"),
            &"x".repeat(70_000),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(json(response).await["code"], "integration_body_invalid");
    assert!(port.calls().is_empty());
}

#[tokio::test]
async fn every_integration_route_dispatches_a_curated_command_contract() {
    let (state, secret, port, _) = state();
    let router = build_router(state);
    let mcp = serde_json::json!({
        "enabled": true,
        "required": false,
        "transport": {
            "type": "http", "url": "https://example.test/mcp",
            "bearerTokenEnvVar": "MCP_TOKEN",
            "envHttpHeaders": []
        }
    })
    .to_string();
    let skill = serde_json::json!({"enabled": false}).to_string();
    let grants = serde_json::json!({
        "expectedRevision": 2,
        "grants": [{
            "pluginId": "drive@openai-curated", "version": "1.2.3",
            "capabilityRootId": "drive", "scope": "threadDefault"
        }]
    })
    .to_string();
    let cases = vec![
        (Method::GET, "/v1/integrations/mcp", None, ""),
        (
            Method::PUT,
            "/v1/integrations/mcp/remote",
            Some("route-1"),
            mcp.as_str(),
        ),
        (
            Method::DELETE,
            "/v1/integrations/mcp/remote",
            Some("route-2"),
            "",
        ),
        (
            Method::POST,
            "/v1/integrations/mcp/remote/oauth",
            Some("route-3"),
            "",
        ),
        (
            Method::POST,
            "/v1/integrations/mcp/reload",
            Some("route-4"),
            "",
        ),
        (
            Method::POST,
            "/v1/integrations/plugins/drive/install",
            Some("route-5"),
            "",
        ),
        (
            Method::DELETE,
            "/v1/integrations/plugins/drive",
            Some("route-6"),
            "",
        ),
        (
            Method::POST,
            "/v1/integrations/skills/market-report/enabled",
            Some("route-7"),
            skill.as_str(),
        ),
        (Method::GET, "/v1/threads/thread-1/skill-defaults", None, ""),
        (Method::GET, "/v1/threads/thread-1/plugin-grants", None, ""),
        (
            Method::PUT,
            "/v1/threads/thread-1/plugin-grants",
            Some("route-8"),
            grants.as_str(),
        ),
    ];
    for (method, uri, request_id, body) in cases {
        let response = router
            .clone()
            .oneshot(request(method, uri, Some(&secret), request_id, body))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{uri}");
    }
    assert_eq!(
        port.calls(),
        [
            "integrations.mcp",
            "mcp.upsert:remote:true",
            "mcp.remove:remote",
            "mcp.oauth:remote",
            "mcp.reload",
            "plugin.install:drive",
            "plugin.uninstall:drive",
            "skill.enabled:market-report:false",
            "skill-defaults.read:thread-1",
            "plugin-grants.read:thread-1",
            "plugin-grants.update:thread-1:2",
        ]
    );
}

#[tokio::test]
async fn bodyless_lifecycle_routes_reject_nonempty_json() {
    let (state, secret, port, _) = state();
    let response = build_router(state)
        .oneshot(request(
            Method::POST,
            "/v1/integrations/plugins/drive/install",
            Some(&secret),
            Some("plugin-body"),
            "{\"source\":\"C:\\\\secret\\\\marketplace\"}",
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(json(response).await["code"], "integration_body_invalid");
    assert!(port.calls().is_empty());
}

#[tokio::test]
async fn plugin_lifecycle_accepts_catalog_qualified_ids() {
    let (state, secret, port, _) = state();
    let router = build_router(state);
    let plugin_id = "actively@openai-curated";

    let install = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/integrations/plugins/actively@openai-curated/install",
            Some(&secret),
            Some("qualified-plugin-install"),
            "",
        ))
        .await
        .unwrap();
    assert_eq!(install.status(), StatusCode::OK);

    let uninstall = router
        .oneshot(request(
            Method::DELETE,
            "/v1/integrations/plugins/actively@openai-curated",
            Some(&secret),
            Some("qualified-plugin-uninstall"),
            "",
        ))
        .await
        .unwrap();
    assert_eq!(uninstall.status(), StatusCode::OK);
    assert_eq!(
        port.calls(),
        [
            format!("plugin.install:{plugin_id}"),
            format!("plugin.uninstall:{plugin_id}"),
        ]
    );
}

#[tokio::test]
async fn plugin_lifecycle_rejects_malformed_qualified_ids() {
    let (state, secret, port, _) = state();
    let router = build_router(state);

    for (index, plugin_id) in [
        "@marketplace",
        "plugin@",
        "plugin@@marketplace",
        "plugin@bad.name",
    ]
    .into_iter()
    .enumerate()
    {
        let response = router
            .clone()
            .oneshot(request(
                Method::POST,
                &format!("/v1/integrations/plugins/{plugin_id}/install"),
                Some(&secret),
                Some(&format!("malformed-plugin-{index}")),
                "",
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{plugin_id}");
        assert_eq!(json(response).await["code"], "integration_id_invalid");
    }
    assert!(port.calls().is_empty());
}

#[tokio::test]
async fn same_request_id_does_not_replay_across_plugin_actions() {
    let (state, secret, port, _) = state();
    let router = build_router(state);
    let install = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/integrations/plugins/drive/install",
            Some(&secret),
            Some("shared-id"),
            "",
        ))
        .await
        .unwrap();
    assert_eq!(install.status(), StatusCode::OK);
    let uninstall = router
        .oneshot(request(
            Method::DELETE,
            "/v1/integrations/plugins/drive",
            Some(&secret),
            Some("shared-id"),
            "",
        ))
        .await
        .unwrap();
    assert_eq!(uninstall.status(), StatusCode::OK);
    assert_eq!(
        port.calls(),
        ["plugin.install:drive", "plugin.uninstall:drive"]
    );
}

#[tokio::test]
async fn applied_mutation_refresh_failure_is_cached_and_invalidates_once() {
    let (state, secret, port, journal) = applied_refresh_state();
    let router = build_router(state);
    for _ in 0..2 {
        let response = router
            .clone()
            .oneshot(request(
                Method::POST,
                "/v1/integrations/plugins/drive/install",
                Some(&secret),
                Some("applied-once"),
                "",
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            json(response).await,
            serde_json::json!({
                "code": "integration_refresh_required",
                "message": "The integration mutation was applied, but authoritative state could not be refreshed.",
                "action": "Refresh authoritative integration state before any new mutation."
            })
        );
    }
    assert_eq!(port.calls.load(Ordering::SeqCst), 1);
    let Replay::Events(events) = journal.replay_after(0) else {
        panic!("expected event replay")
    };
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind(), "integrations.updated");
}

#[test]
fn integration_request_resources_are_strict_and_secret_free() {
    let request = serde_json::json!({
        "expectedRevision": 4,
        "skills": [{"id": "market-report", "version": "1.0.0"}],
        "secret": "must-not-be-accepted"
    });
    assert!(
        serde_json::from_value::<catalyst_local_api::ThreadSkillDefaultsUpdateRequest>(request)
            .is_err()
    );
    let public = serde_json::to_string(&ThreadSkillDefaultsResource {
        thread_id: "thread-1".into(),
        revision: 4,
        skills: vec![SkillReferenceResource {
            id: "market-report".into(),
            version: "1.0.0".into(),
        }],
    })
    .unwrap();
    assert!(!public.contains("secret"));
}

// Responsibility (core): provider reads/credential mutations map to typed commands and actual
// HTTP bodies; account/capability checks precede secret extraction, and replay cannot cross epoch.
// Fixture owner: this file's fresh router/ApiState and RecordingPort; credential values are
// synthetic request inputs, and no keychain, real provider or remote verification is used.
// Trigger: provider routes, authority/replay middleware or credential request/response mapping.
// Minimum: cargo test --locked -p catalyst-local-api --test provider_routes <case> -- --exact
// Use a complete case name per 320; provider_contract separately owns resource/Debug contracts.
// Does not prove stored-secret protection, provider acceptance or business-port persistence.

use std::sync::{Arc, Mutex};

use axum::body::{Body, to_bytes};
use catalyst_local_api::{
    AccountSnapshot, ApiCommand, ApiCommandError, ApiCommandFuture, ApiCommandPort,
    ApiCommandResult, ApiState, BootstrapSnapshot, CapabilityToken, CredentialDeleteResource,
    CredentialEntryResource, CredentialGroupResource, CredentialListResource,
    CredentialMutationResource, CredentialStatusResource, EventJournal, ModelProviderResource,
    ModelResource, ProductSnapshot, ProviderCatalogResource, Replay, RequestAuthenticator,
    RuntimeSnapshot, SearchServiceResource, build_router,
};
use http::{Method, Request, StatusCode};
use tower::ServiceExt;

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
                ApiCommand::ProviderList => (
                    "provider.list".to_string(),
                    ApiCommandResult::Providers(providers()),
                ),
                ApiCommand::CredentialList => (
                    "credential.list".to_string(),
                    ApiCommandResult::Credentials(credentials()),
                ),
                ApiCommand::CredentialStore {
                    provider_id,
                    request,
                } => {
                    let value = request.into_value();
                    assert_eq!(value, "credential-sentinel");
                    (
                        format!("credential.store:{provider_id}"),
                        ApiCommandResult::CredentialMutation(CredentialMutationResource::Verified),
                    )
                }
                ApiCommand::CredentialRevalidate { provider_id } => (
                    format!("credential.revalidate:{provider_id}"),
                    ApiCommandResult::CredentialMutation(
                        CredentialMutationResource::SavedUnverified {
                            warning: "Retry later.".to_string(),
                        },
                    ),
                ),
                ApiCommand::CredentialDelete { provider_id } => (
                    format!("credential.delete:{provider_id}"),
                    ApiCommandResult::CredentialDeleted(CredentialDeleteResource { deleted: true }),
                ),
                _ => {
                    return Err(ApiCommandError::stable(
                        500,
                        "unexpected",
                        "unexpected",
                        None,
                    ));
                }
            };
            self.calls.lock().unwrap().push(call);
            Ok(result)
        })
    }
}

#[tokio::test]
async fn provider_queries_and_credential_mutations_use_the_stable_boundary() {
    let (state, secret, port, journal) = state();
    let router = build_router(state);

    let response = router
        .clone()
        .oneshot(request(Method::GET, "/v1/providers", &secret, None, ""))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        json(response).await["defaultModel"],
        "deepseek/deepseek-v4-pro"
    );
    let response = router
        .clone()
        .oneshot(request(Method::GET, "/v1/credentials", &secret, None, ""))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(json(response).await["data"][0]["status"], "missing");

    for _ in 0..2 {
        let response = router
            .clone()
            .oneshot(request(
                Method::POST,
                "/v1/credentials/deepseek/store",
                &secret,
                Some("store-1"),
                r#"{"value":"credential-sentinel"}"#,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(json(response).await["status"], "verified");
    }
    let response = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/credentials/deepseek/revalidate",
            &secret,
            Some("revalidate-1"),
            "",
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        json(response).await,
        serde_json::json!({"status": "savedUnverified", "warning": "Retry later."})
    );
    let response = router
        .clone()
        .oneshot(request(
            Method::DELETE,
            "/v1/credentials/deepseek",
            &secret,
            Some("delete-1"),
            "",
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(json(response).await["deleted"], true);

    assert_eq!(
        port.calls(),
        [
            "provider.list",
            "credential.list",
            "credential.store:deepseek",
            "credential.revalidate:deepseek",
            "credential.delete:deepseek"
        ]
    );
    let replay = journal.replay_after(0);
    let event_debug = format!("{replay:?}");
    assert!(!event_debug.contains("credential-sentinel"));
    let Replay::Events(events) = replay else {
        panic!("expected catalog events")
    };
    assert_eq!(
        events
            .iter()
            .filter(|event| event.kind() == "catalog.updated")
            .count(),
        3
    );
}

#[tokio::test]
async fn credential_request_id_is_scoped_by_product_account_epoch() {
    let (state, secret, port, _) = state_with_account(
        AccountSnapshot::active_account("account-a")
            .with_authority(1, catalyst_local_api::AccountAuthoritySource::Live),
    );
    let router = build_router(state.clone());
    let first = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/credentials/deepseek/store",
            &secret,
            Some("store-across-epochs"),
            r#"{"value":"credential-sentinel"}"#,
        ))
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::OK);

    let next_account = AccountSnapshot::active_account("account-a")
        .with_authority(2, catalyst_local_api::AccountAuthoritySource::Live);
    state.replace_snapshot(ProductSnapshot::new(
        2,
        next_account.product_state(),
        next_account,
        RuntimeSnapshot::ready(36),
    ));
    let second = router
        .oneshot(request(
            Method::POST,
            "/v1/credentials/deepseek/store",
            &secret,
            Some("store-across-epochs"),
            r#"{"value":"credential-sentinel"}"#,
        ))
        .await
        .unwrap();
    assert_eq!(second.status(), StatusCode::OK);
    assert_eq!(
        port.calls(),
        ["credential.store:deepseek", "credential.store:deepseek"],
        "the second Product Account epoch must not replay the first epoch's mutation"
    );
}

#[tokio::test]
async fn credential_store_requires_id_and_exact_secret_body() {
    let (state, secret, port, _) = state();
    let router = build_router(state);
    let missing = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/credentials/deepseek/store",
            &secret,
            None,
            r#"{"value":"credential-sentinel"}"#,
        ))
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::BAD_REQUEST);
    let extra = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/credentials/deepseek/store",
            &secret,
            Some("bad-1"),
            r#"{"value":"credential-sentinel","permissions":"bad"}"#,
        ))
        .await
        .unwrap();
    assert_eq!(extra.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert!(port.calls().is_empty());
}

#[tokio::test]
async fn credential_routes_reject_unsafe_identifiers_values_and_bodies_without_dispatch() {
    let (state, secret, port, _) = state();
    let router = build_router(state);

    let blank = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/credentials/deepseek/store",
            &secret,
            Some("blank-1"),
            r#"{"value":"   "}"#,
        ))
        .await
        .unwrap();
    assert_eq!(blank.status(), StatusCode::BAD_REQUEST);
    assert_eq!(json(blank).await["code"], "credential_value_invalid");

    let oversized_value = "x".repeat(16_385);
    let oversized_body = serde_json::json!({"value": oversized_value}).to_string();
    let oversized = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/credentials/deepseek/store",
            &secret,
            Some("oversized-1"),
            &oversized_body,
        ))
        .await
        .unwrap();
    assert_eq!(oversized.status(), StatusCode::BAD_REQUEST);
    assert_eq!(json(oversized).await["code"], "credential_value_invalid");

    let invalid_provider = router
        .clone()
        .oneshot(request(
            Method::DELETE,
            "/v1/credentials/%20",
            &secret,
            Some("invalid-provider-1"),
            "",
        ))
        .await
        .unwrap();
    assert_eq!(invalid_provider.status(), StatusCode::BAD_REQUEST);

    for (request_id, provider_id) in [
        ("upper-1", "Deepseek"),
        ("digit-1", "1deepseek"),
        ("suffix-dash-1", "deepseek-"),
        ("suffix-dot-1", "deepseek."),
        ("embedded-upper-1", "deepSeek"),
    ] {
        let response = router
            .clone()
            .oneshot(request(
                Method::DELETE,
                &format!("/v1/credentials/{provider_id}"),
                &secret,
                Some(request_id),
                "",
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{provider_id}");
        assert_eq!(json(response).await["code"], "provider_id_invalid");
    }

    let valid = router
        .clone()
        .oneshot(request(
            Method::DELETE,
            "/v1/credentials/d.e_e-p9",
            &secret,
            Some("valid-provider-1"),
            "",
        ))
        .await
        .unwrap();
    assert_eq!(valid.status(), StatusCode::OK);

    let unexpected_body = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/credentials/deepseek/revalidate",
            &secret,
            Some("body-1"),
            "{}",
        ))
        .await
        .unwrap();
    assert_eq!(unexpected_body.status(), StatusCode::BAD_REQUEST);
    assert_eq!(port.calls(), ["credential.delete:d.e_e-p9"]);
}

#[tokio::test]
async fn authorization_precedes_secret_body_extraction() {
    let (state, _, port, _) = state();
    let response = build_router(state)
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/v1/credentials/deepseek/store")
                .header(http::header::ORIGIN, "http://tauri.localhost")
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Body::from("not-json"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert!(port.calls().is_empty());
}

#[tokio::test]
async fn provider_and_credential_routes_require_an_active_account() {
    let (state, secret, port, _) = state_with_account(AccountSnapshot::signed_out());
    let router = build_router(state);

    let query_response = router
        .clone()
        .oneshot(request(Method::GET, "/v1/providers", &secret, None, ""))
        .await
        .unwrap();
    assert_eq!(query_response.status(), StatusCode::CONFLICT);
    assert_eq!(
        json(query_response).await["code"],
        "active_account_required"
    );

    let mutation_response = router
        .oneshot(request(
            Method::DELETE,
            "/v1/credentials/deepseek",
            &secret,
            Some("delete-signed-out"),
            "",
        ))
        .await
        .unwrap();
    assert_eq!(mutation_response.status(), StatusCode::CONFLICT);
    assert!(port.calls().is_empty());
}

fn providers() -> ProviderCatalogResource {
    ProviderCatalogResource {
        default_model: "deepseek/deepseek-v4-pro".to_string(),
        model_providers: vec![ModelProviderResource {
            id: "deepseek".to_string(),
            display_name: "DeepSeek".to_string(),
            selectable: true,
            credential_status: CredentialStatusResource::Missing,
            models: vec![ModelResource {
                id: "deepseek/deepseek-v4-pro".to_string(),
                display_name: "DeepSeek V4 Pro".to_string(),
                supported_reasoning_efforts: vec!["high".to_string()],
                default_reasoning_effort: Some("high".to_string()),
                reserved: false,
            }],
        }],
        search_services: vec![SearchServiceResource {
            id: "tavily".to_string(),
            display_name: "Tavily".to_string(),
            credential_status: CredentialStatusResource::Missing,
        }],
    }
}

fn credentials() -> CredentialListResource {
    CredentialListResource {
        data: vec![CredentialEntryResource {
            provider_id: "deepseek".to_string(),
            display_name: "DeepSeek".to_string(),
            group: CredentialGroupResource::ModelProviders,
            environment_variable: "CATALYST_DEEPSEEK_API_KEY".to_string(),
            status: CredentialStatusResource::Missing,
            base_url: None,
            default_base_url: Some("https://api.deepseek.com".to_string()),
        }],
    }
}

fn state() -> (ApiState, String, Arc<RecordingPort>, EventJournal) {
    state_with_account(
        AccountSnapshot::active_account("account-a")
            .with_authority(1, catalyst_local_api::AccountAuthoritySource::Live),
    )
}

fn state_with_account(
    account: AccountSnapshot,
) -> (ApiState, String, Arc<RecordingPort>, EventJournal) {
    let token = CapabilityToken::generate().unwrap();
    let secret = token.bootstrap_secret();
    let port = Arc::new(RecordingPort::default());
    let journal = EventJournal::new("service-1", 32);
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-1", account.product_state(), 36),
        ProductSnapshot::new(
            1,
            account.product_state(),
            account,
            RuntimeSnapshot::ready(36),
        ),
        journal.clone(),
    )
    .with_command_port(port.clone());
    (state, secret, port, journal)
}

fn request(
    method: Method,
    uri: &str,
    secret: &str,
    request_id: Option<&str>,
    body: &str,
) -> Request<Body> {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(http::header::AUTHORIZATION, format!("Bearer {secret}"))
        .header(http::header::ORIGIN, "http://tauri.localhost");
    if let Some(id) = request_id {
        builder = builder.header("x-catalyst-request-id", id);
    }
    if !body.is_empty() {
        builder = builder.header(http::header::CONTENT_TYPE, "application/json");
    }
    builder.body(Body::from(body.to_string())).unwrap()
}

async fn json(response: axum::response::Response) -> serde_json::Value {
    serde_json::from_slice(&to_bytes(response.into_body(), 128 * 1024).await.unwrap()).unwrap()
}

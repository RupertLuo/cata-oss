// Responsibility (core): typed conversation/account dispatch; capability and account authority
// before body parsing; request-id replay scoped to account/service and sensitive intent; response
// shape and safe errors. The in-flight no-content case proves authority is checked after work.
// Fixture owner: this file; each router has independent ApiState/EventJournal and recording or
// blocking command port. The blocking request/release futures join in one bounded test scope.
// Shared safe-error JSON is producer-owned wire evidence; hand-built command results are mocks.
// Trigger: conversation/account routes, replay/authority middleware, response schema or port fixture.
// Minimum: cargo test --locked -p catalyst-local-api --test conversation_routes <case> -- --exact
// Use the complete case name per 320; shared router/port changes may require the target.
// Does not prove command-domain persistence, real account recovery, socket transport or Desktop IPC.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::body::{Body, to_bytes};
use catalyst_local_api::{
    AccountAuthorityInvariant, AccountAuthoritySource, AccountCommandOutcome, AccountSnapshot,
    ApiCommand, ApiCommandAuthorityValidationFuture, ApiCommandError, ApiCommandFuture,
    ApiCommandPort, ApiCommandResult, ApiState, BootstrapSnapshot, CapabilityKindResource,
    CapabilityResource, CapabilityToken, ErrorDiagnosticResource, EventJournal, ProductSnapshot,
    ProductState, RequestAuthenticator, RuntimeSnapshot, ThreadDisplayMetadataResource,
    ThreadHistoryPageResource, ThreadHistoryRepresentationResource,
    ThreadListRepresentationResource, ThreadListResource, ThreadMetadataListResource,
    ThreadResource, ThreadSummaryListResource, ThreadSummaryResource, TurnInputResource,
    TurnPresentationResource, TurnStartResource, build_router,
};
use http::{Method, Request, StatusCode};
use tower::ServiceExt;

struct BlockingNoContentPort {
    started: tokio::sync::Notify,
    release: tokio::sync::Notify,
    authority: AccountAuthorityInvariant,
    calls: AtomicUsize,
}

impl ApiCommandPort for BlockingNoContentPort {
    fn execute(&self, command: ApiCommand) -> ApiCommandFuture<'_> {
        Box::pin(async move {
            assert!(matches!(command, ApiCommand::AccountPasswordResetStart(_)));
            self.calls.fetch_add(1, Ordering::Relaxed);
            self.started.notify_one();
            self.release.notified().await;
            Ok(ApiCommandResult::AccountNoContent(self.authority.clone()))
        })
    }
}

#[derive(Default)]
struct RecordingPort {
    calls: Mutex<Vec<String>>,
    claimed_thread_count: Mutex<Option<usize>>,
    login_results: Mutex<VecDeque<AccountSnapshot>>,
    no_content_authority: Mutex<Option<AccountAuthorityInvariant>>,
}

impl RecordingPort {
    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }

    fn with_login_results(results: impl IntoIterator<Item = AccountSnapshot>) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            claimed_thread_count: Mutex::new(None),
            login_results: Mutex::new(results.into_iter().collect()),
            no_content_authority: Mutex::new(None),
        }
    }

    fn with_legacy_claim(account: AccountSnapshot, claimed_thread_count: usize) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            claimed_thread_count: Mutex::new(Some(claimed_thread_count)),
            login_results: Mutex::new(VecDeque::from([account])),
            no_content_authority: Mutex::new(None),
        }
    }

    fn set_no_content_authority(&self, account: &AccountSnapshot) {
        *self.no_content_authority.lock().unwrap() =
            Some(AccountAuthorityInvariant::from_account(account));
    }

    fn no_content_result(&self) -> ApiCommandResult {
        ApiCommandResult::AccountNoContent(
            self.no_content_authority
                .lock()
                .unwrap()
                .clone()
                .expect("state_for must initialize the Core authority invariant"),
        )
    }
}

impl ApiCommandPort for RecordingPort {
    fn execute(&self, command: ApiCommand) -> ApiCommandFuture<'_> {
        Box::pin(async move {
            let (name, result) = match command {
                ApiCommand::AccountStatus => (
                    "account.status".to_string(),
                    match self.claimed_thread_count.lock().unwrap().take() {
                        Some(claimed_thread_count) => {
                            ApiCommandResult::AccountCommand(AccountCommandOutcome::new(
                                AccountSnapshot::active_account("fixture-owner")
                                    .with_authority(2, AccountAuthoritySource::Live),
                                claimed_thread_count,
                            ))
                        }
                        None => ApiCommandResult::AccountCommand(AccountCommandOutcome::new(
                            AccountSnapshot::active_account("fixture-owner")
                                .with_authority(1, AccountAuthoritySource::Live),
                            0,
                        )),
                    },
                ),
                ApiCommand::AccountLogin(_) => {
                    let account = self
                        .login_results
                        .lock()
                        .unwrap()
                        .pop_front()
                        .unwrap_or_else(|| AccountSnapshot::active_account("fixture-owner"));
                    let claimed_thread_count = self
                        .claimed_thread_count
                        .lock()
                        .unwrap()
                        .take()
                        .unwrap_or(0);
                    let result = ApiCommandResult::AccountCommand(AccountCommandOutcome::new(
                        account,
                        claimed_thread_count,
                    ));
                    ("account.login".to_string(), result)
                }
                ApiCommand::AccountRegister(_) => (
                    "account.register".to_string(),
                    ApiCommandResult::AccountCommand(AccountCommandOutcome::new(
                        AccountSnapshot::active_account("fixture-owner")
                            .with_authority(2, AccountAuthoritySource::Live),
                        0,
                    )),
                ),
                ApiCommand::AccountRedeem(_) => (
                    "account.redeem".to_string(),
                    ApiCommandResult::AccountCommand(AccountCommandOutcome::new(
                        AccountSnapshot::active_account("fixture-owner")
                            .with_authority(3, AccountAuthoritySource::Live),
                        0,
                    )),
                ),
                ApiCommand::AccountRegisterStart(_) => (
                    "account.register-start".to_string(),
                    self.no_content_result(),
                ),
                ApiCommand::AccountRegisterVerify(_) => (
                    "account.register-verify".to_string(),
                    self.no_content_result(),
                ),
                ApiCommand::AccountPasswordResetStart(_) => (
                    "account.password-reset-start".to_string(),
                    self.no_content_result(),
                ),
                ApiCommand::AccountPasswordResetComplete(_) => (
                    "account.password-reset-complete".to_string(),
                    self.no_content_result(),
                ),
                ApiCommand::AccountLoginV2(_) => (
                    "account.login-v2".to_string(),
                    ApiCommandResult::AccountCommand(AccountCommandOutcome::new(
                        AccountSnapshot::active_account("login-v2-owner")
                            .with_authority(2, AccountAuthoritySource::Live),
                        0,
                    )),
                ),
                ApiCommand::AccountLogout => (
                    "account.logout".to_string(),
                    ApiCommandResult::AccountCommand(AccountCommandOutcome::new(
                        AccountSnapshot::signed_out()
                            .with_authority(4, AccountAuthoritySource::Live),
                        0,
                    )),
                ),
                ApiCommand::AccountUsageRead => (
                    "account.usage".to_string(),
                    ApiCommandResult::AccountUsage(catalyst_local_api::AccountUsageResource {
                        rate_limits: catalyst_local_api::RateLimitStatusResource::Available {
                            primary: Some(catalyst_local_api::RateLimitWindowResource {
                                used_percent: 0.0,
                                window_duration_mins: Some(300),
                                resets_at: Some(1_783_651_200),
                            }),
                            secondary: None,
                        },
                        token_usage: catalyst_local_api::TokenUsageStatusResource::Available {
                            lifetime_tokens: Some(0),
                            daily_usage_buckets: None,
                        },
                        points: catalyst_local_api::PointsUsageStatusResource::Available {
                            remaining_points: 6_820.0,
                            granted_points: 10_000.0,
                            resets_at: Some(1_787_587_200_000),
                        },
                    }),
                ),
                ApiCommand::CapabilityCatalog => (
                    "capabilities".to_string(),
                    ApiCommandResult::Capabilities(vec![CapabilityResource {
                        id: "skill-1".to_string(),
                        version: "1.0.0".to_string(),
                        kind: CapabilityKindResource::Skill,
                    }]),
                ),
                ApiCommand::LauncherCatalog => (
                    "launchers".to_string(),
                    ApiCommandResult::Launchers(catalyst_local_api::LauncherListResource {
                        data: Vec::new(),
                    }),
                ),
                ApiCommand::ArtifactCatalog => (
                    "artifacts".to_string(),
                    ApiCommandResult::Artifacts(catalyst_local_api::ArtifactListResource {
                        data: Vec::new(),
                    }),
                ),
                ApiCommand::ArtifactContent { artifact_id } => (
                    format!("artifact.content:{artifact_id}"),
                    ApiCommandResult::ArtifactContent(
                        catalyst_local_api::ArtifactContentResource {
                            artifact_id,
                            digest: "a".repeat(64),
                            mime_type: "text/markdown".to_string(),
                            content_base64: "aGVsbG8=".to_string(),
                        },
                    ),
                ),
                ApiCommand::ArtifactExportSource { artifact_id } => (
                    format!("artifact.export:{artifact_id}"),
                    ApiCommandResult::ArtifactExportSource(
                        catalyst_local_api::ArtifactExportSourceResource {
                            artifact_id,
                            digest: "a".repeat(64),
                            name: "report.md".to_string(),
                            size: 5,
                            path: "/runtime/artifacts/report.md".to_string(),
                        },
                    ),
                ),
                ApiCommand::EvidenceReview {
                    thread_id,
                    artifact_id,
                    digest,
                    operation,
                } => {
                    let (revision, reviewed, updated_at) = match operation {
                        catalyst_local_api::EvidenceReviewOperation::Read => (0, false, None),
                        catalyst_local_api::EvidenceReviewOperation::Write { reviewed, .. } => {
                            (1, reviewed, Some(100))
                        }
                    };
                    (
                        format!("evidence.review:{thread_id}:{artifact_id}"),
                        ApiCommandResult::EvidenceReview(
                            catalyst_local_api::EvidenceReviewResource {
                                artifact_id,
                                digest,
                                revision,
                                reviewed,
                                updated_at,
                            },
                        ),
                    )
                }
                ApiCommand::CapabilityPrewarm(request) => (
                    "capabilities.prewarm".to_string(),
                    ApiCommandResult::CapabilityPrewarm(
                        catalyst_local_api::CapabilityPrewarmResource {
                            ready: request.releases,
                        },
                    ),
                ),
                ApiCommand::AutoCompactSettingsRead => (
                    "context-compaction.settings.read".to_string(),
                    ApiCommandResult::AutoCompactSettings(
                        catalyst_local_api::AutoCompactSettingsResource {
                            enabled: true,
                            threshold_tokens: Some(80_000),
                            scope: catalyst_local_api::AutoCompactScopeResource::BodyAfterPrefix,
                        },
                    ),
                ),
                ApiCommand::AutoCompactSettingsWrite(request) => (
                    "context-compaction.settings.write".to_string(),
                    ApiCommandResult::AutoCompactSettings(request.into()),
                ),
                ApiCommand::ThreadList { archived, .. } => (
                    format!("thread.list:{archived:?}"),
                    ApiCommandResult::Threads(ThreadListResource {
                        data: vec![thread("listed-thread")],
                        next_cursor: None,
                    }),
                ),
                ApiCommand::ThreadSummaryList { archived, .. } => (
                    format!("thread-summary.list:{archived:?}"),
                    ApiCommandResult::ThreadSummaries(ThreadSummaryListResource {
                        representation: ThreadListRepresentationResource::SummaryV1,
                        data: vec![thread_summary("listed-thread")],
                        next_cursor: None,
                    }),
                ),
                ApiCommand::ThreadStart(_) => (
                    "thread.start".to_string(),
                    ApiCommandResult::Thread(thread("thread-1")),
                ),
                ApiCommand::ThreadRead { thread_id } => (
                    format!("thread.read:{thread_id}"),
                    ApiCommandResult::Thread(thread(&thread_id)),
                ),
                ApiCommand::ThreadHistoryRead {
                    thread_id,
                    cursor,
                    limit,
                } => (
                    format!("thread.history:{thread_id}:{cursor:?}:{limit}"),
                    ApiCommandResult::ThreadHistory(ThreadHistoryPageResource {
                        representation: ThreadHistoryRepresentationResource::HistoryV1,
                        thread: thread(&thread_id),
                        next_cursor: Some("older".to_owned()),
                        active_turn_id: None,
                    }),
                ),
                ApiCommand::ThreadResume { thread_id } => (
                    format!("thread.resume:{thread_id}"),
                    ApiCommandResult::Thread(thread(&thread_id)),
                ),
                ApiCommand::ThreadDelete { thread_id } => (
                    format!("thread.delete:{thread_id}"),
                    ApiCommandResult::Empty,
                ),
                ApiCommand::ThreadCompact { thread_id } => (
                    format!("thread.compact:{thread_id}"),
                    ApiCommandResult::ThreadCompacted { thread_id },
                ),
                ApiCommand::ThreadName { thread_id, request } => (
                    format!("thread.name:{thread_id}:{}", request.name),
                    ApiCommandResult::NoContent,
                ),
                ApiCommand::ThreadModel { thread_id, request } => (
                    format!(
                        "thread.model:{thread_id}:{}:{}",
                        request.model,
                        request
                            .reasoning_effort
                            .map(|effort| effort.as_str())
                            .unwrap_or("default")
                    ),
                    ApiCommandResult::Thread(thread(&thread_id)),
                ),
                ApiCommand::ThreadReasoningEffort { thread_id, request } => (
                    format!(
                        "thread.reasoning-effort:{thread_id}:{}",
                        request.reasoning_effort.as_str()
                    ),
                    ApiCommandResult::Thread(thread(&thread_id)),
                ),
                ApiCommand::ThreadPin { thread_id, request } => (
                    format!("thread.pin:{thread_id}:{}", request.pinned),
                    ApiCommandResult::ThreadMetadata(ThreadDisplayMetadataResource {
                        thread_id,
                        pinned: request.pinned,
                    }),
                ),
                ApiCommand::ThreadArchive { thread_id } => (
                    format!("thread.archive:{thread_id}"),
                    ApiCommandResult::NoContent,
                ),
                ApiCommand::ThreadUnarchive { thread_id } => (
                    format!("thread.unarchive:{thread_id}"),
                    ApiCommandResult::Thread(thread(&thread_id)),
                ),
                ApiCommand::ThreadFork { thread_id, request } => (
                    format!("thread.fork:{thread_id}:{:?}", request.last_turn_id),
                    ApiCommandResult::Thread(thread("thread-fork")),
                ),
                ApiCommand::ThreadRollback { thread_id, request } => (
                    format!("thread.rollback:{thread_id}:{}", request.num_turns),
                    ApiCommandResult::Thread(thread(&thread_id)),
                ),
                ApiCommand::ThreadMetadataList(request) => (
                    format!("thread-metadata.list:{}", request.thread_ids.join(",")),
                    ApiCommandResult::ThreadMetadataList(ThreadMetadataListResource {
                        data: request
                            .thread_ids
                            .into_iter()
                            .map(|thread_id| ThreadDisplayMetadataResource {
                                thread_id,
                                pinned: false,
                            })
                            .collect(),
                    }),
                ),
                ApiCommand::TurnStart {
                    client_request_id,
                    thread_id,
                    ..
                } => {
                    let input_client_request_id = client_request_id.clone();
                    (
                        format!("turn.start:{thread_id}:{client_request_id}"),
                        ApiCommandResult::Turn(TurnStartResource {
                            client_request_id,
                            thread_id,
                            turn_id: "turn-1".to_string(),
                            presentation: TurnPresentationResource {
                                visible_skills: Vec::new(),
                                selected_skills: Vec::new(),
                            },
                            input: TurnInputResource {
                                client_request_id: input_client_request_id,
                                attachments: Vec::new(),
                            },
                        }),
                    )
                }
                ApiCommand::TurnSteer {
                    client_request_id,
                    thread_id,
                    turn_id,
                    ..
                } => (
                    format!("turn.steer:{thread_id}:{turn_id}:{client_request_id}"),
                    ApiCommandResult::Empty,
                ),
                ApiCommand::TurnInterrupt { thread_id, turn_id } => (
                    format!("turn.interrupt:{thread_id}:{turn_id}"),
                    ApiCommandResult::Empty,
                ),
                ApiCommand::InteractionList => (
                    "interaction.list".to_string(),
                    ApiCommandResult::Interactions(Vec::new()),
                ),
                ApiCommand::InteractionRespond { interaction_id, .. } => (
                    format!("interaction.respond:{interaction_id}"),
                    ApiCommandResult::Empty,
                ),
                other => panic!("unexpected workspace command in conversation test: {other:?}"),
            };
            if let ApiCommandResult::AccountCommand(outcome) = &result {
                *self.no_content_authority.lock().unwrap() =
                    Some(AccountAuthorityInvariant::from_account(outcome.account()));
            }
            self.calls.lock().unwrap().push(name);
            Ok::<_, ApiCommandError>(result)
        })
    }

    fn validate_account_authority_invariant(
        &self,
        expected: AccountAuthorityInvariant,
    ) -> ApiCommandAuthorityValidationFuture<'_> {
        Box::pin(
            async move { self.no_content_authority.lock().unwrap().as_ref() == Some(&expected) },
        )
    }
}

struct FailingCommandPort(ApiCommandError);

impl ApiCommandPort for FailingCommandPort {
    fn execute(&self, _command: ApiCommand) -> ApiCommandFuture<'_> {
        let error = self.0.clone();
        Box::pin(async move { Err(error) })
    }
}

#[tokio::test]
async fn thread_management_routes_dispatch_exact_commands_with_isolated_idempotency_scopes() {
    let (state, secret, port) = state();
    let router = build_router(state);
    let cases = [
        (
            "/v1/threads/thread-1/name",
            r#"{"name":" Research "}"#,
            StatusCode::NO_CONTENT,
        ),
        (
            "/v1/threads/thread-1/pin",
            r#"{"pinned":true}"#,
            StatusCode::OK,
        ),
        (
            "/v1/threads/thread-1/model",
            r#"{"model":"deepseek/deepseek-v4-pro","reasoningEffort":"max"}"#,
            StatusCode::OK,
        ),
        (
            "/v1/threads/thread-1/reasoning-effort",
            r#"{"reasoningEffort":"max"}"#,
            StatusCode::OK,
        ),
        ("/v1/threads/thread-1/archive", "{}", StatusCode::NO_CONTENT),
        ("/v1/threads/thread-1/unarchive", "{}", StatusCode::OK),
        (
            "/v1/threads/thread-1/fork",
            r#"{"lastTurnId":"turn-1"}"#,
            StatusCode::OK,
        ),
        (
            "/v1/threads/thread-1/rollback",
            r#"{"numTurns":1}"#,
            StatusCode::OK,
        ),
    ];

    for (uri, body, status) in cases {
        for _ in 0..2 {
            let response = router
                .clone()
                .oneshot(request(
                    Method::POST,
                    uri,
                    Some(&secret),
                    Some("shared-request"),
                    body,
                ))
                .await
                .unwrap();
            assert_eq!(response.status(), status, "{uri}");
        }
    }

    assert_eq!(
        port.calls(),
        [
            "thread.name:thread-1:Research",
            "thread.pin:thread-1:true",
            "thread.model:thread-1:deepseek/deepseek-v4-pro:max",
            "thread.reasoning-effort:thread-1:max",
            "thread.archive:thread-1",
            "thread.unarchive:thread-1",
            "thread.fork:thread-1:Some(\"turn-1\")",
            "thread.rollback:thread-1:1",
        ]
    );
}

#[tokio::test]
async fn thread_management_routes_validate_names_rollbacks_metadata_and_archived_filter() {
    let (state, secret, port) = state();
    let router = build_router(state);

    for (uri, body, code) in [
        (
            "/v1/threads/thread-1/name",
            r#"{"name":"   "}"#,
            "thread_name_blank",
        ),
        (
            "/v1/threads/thread-1/rollback",
            r#"{"numTurns":0}"#,
            "rollback_turn_count_invalid",
        ),
        (
            "/v1/threads/thread-1/model",
            r#"{"model":"unqualified"}"#,
            "thread_model_invalid",
        ),
        (
            "/v1/thread-metadata/list",
            r#"{"threadIds":["thread-1","thread-1"]}"#,
            "thread_metadata_duplicate_id",
        ),
    ] {
        let response = router
            .clone()
            .oneshot(request(
                Method::POST,
                uri,
                Some(&secret),
                Some("validation"),
                body,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{uri}");
        assert_eq!(json(response).await["code"], code);
    }

    let too_many = serde_json::json!({
        "threadIds": (0..101).map(|index| format!("thread-{index}")).collect::<Vec<_>>()
    })
    .to_string();
    let response = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/thread-metadata/list",
            Some(&secret),
            None,
            &too_many,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(json(response).await["code"], "thread_metadata_too_many_ids");

    let response = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/thread-metadata/list",
            Some(&secret),
            None,
            r#"{"threadIds":["thread-1","thread-2"]}"#,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(json(response).await["data"].as_array().unwrap().len(), 2);

    let response = router
        .clone()
        .oneshot(request(
            Method::GET,
            "/v1/threads?archived=true",
            Some(&secret),
            None,
            "",
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let legacy = json(response).await;
    assert!(legacy["data"][0].get("turns").is_some());

    let response = router
        .oneshot(request(
            Method::GET,
            "/v1/threads?archived=true&representation=summary.v1",
            Some(&secret),
            None,
            "",
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let summary = json(response).await;
    assert_eq!(summary["representation"], "summary.v1");
    assert!(summary["data"][0].get("turns").is_none());
    assert_eq!(
        port.calls(),
        [
            "thread-metadata.list:thread-1,thread-2",
            "thread.list:Some(true)",
            "thread-summary.list:Some(true)"
        ]
    );
}

fn thread(id: &str) -> ThreadResource {
    ThreadResource {
        id: id.to_string(),
        name: None,
        preview: String::new(),
        ephemeral: false,
        model_provider: "deepseek".to_string(),
        model: None,
        reasoning_effort: None,
        cwd: "D:\\workspace".to_string(),
        thread_source: None,
        updated_at: None,
        recency_at: None,
        turns: Vec::new(),
    }
}

fn thread_summary(id: &str) -> ThreadSummaryResource {
    ThreadSummaryResource {
        id: id.to_string(),
        name: None,
        preview: String::new(),
        ephemeral: false,
        model_provider: "deepseek".to_string(),
        model: None,
        reasoning_effort: None,
        cwd: "D:\\workspace".to_string(),
        thread_source: None,
        updated_at: None,
        recency_at: None,
    }
}

fn state() -> (ApiState, String, Arc<RecordingPort>) {
    state_for(
        "service-1",
        AccountSnapshot::active_account("fixture-owner"),
        Arc::new(RecordingPort::default()),
    )
}

fn state_for(
    service_instance_id: &str,
    account: AccountSnapshot,
    port: Arc<RecordingPort>,
) -> (ApiState, String, Arc<RecordingPort>) {
    port.set_no_content_authority(&account);
    let token = CapabilityToken::generate().unwrap();
    let secret = token.bootstrap_secret();
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new(service_instance_id, ProductState::Ready, 36),
        ProductSnapshot::new(1, ProductState::Ready, account, RuntimeSnapshot::ready(36)),
        EventJournal::new(service_instance_id, 32),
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
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(secret) = secret {
        builder = builder
            .header(http::header::AUTHORIZATION, format!("Bearer {secret}"))
            .header(http::header::ORIGIN, "http://tauri.localhost");
    } else {
        builder = builder.header(http::header::ORIGIN, "http://tauri.localhost");
    }
    if let Some(request_id) = request_id {
        builder = builder.header("x-catalyst-request-id", request_id);
    }
    if !body.is_empty() {
        builder = builder.header(http::header::CONTENT_TYPE, "application/json");
    }
    builder.body(Body::from(body.to_string())).unwrap()
}

async fn json(response: axum::response::Response) -> serde_json::Value {
    serde_json::from_slice(&to_bytes(response.into_body(), 128 * 1024).await.unwrap()).unwrap()
}

#[tokio::test]
async fn authorization_runs_before_json_body_extraction() {
    let (state, _secret, port) = state();
    let response = build_router(state)
        .oneshot(request(
            Method::POST,
            "/v1/account/login",
            None,
            Some("request-1"),
            "{not-json",
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert!(port.calls().is_empty());
}

#[tokio::test]
async fn evidence_reviews_require_desktop_host_and_replay_only_the_same_human_intent() {
    let (state, secret, port) = state();
    let host = CapabilityToken::generate().unwrap();
    let host_secret = host.bootstrap_secret();
    let state = state.with_desktop_host_authenticator(RequestAuthenticator::new(
        host,
        std::iter::empty::<String>(),
    ));
    let route = "/v1/desktop/threads/thread-a/artifacts/artifact-a/review";
    let payload = serde_json::json!({"digest":"a".repeat(64),"reviewed":true,"expectedRevision":0})
        .to_string();
    let denied = build_router(state.clone())
        .oneshot(request(
            Method::POST,
            route,
            Some(&secret),
            Some("review-1"),
            &payload,
        ))
        .await
        .unwrap();
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    assert!(port.calls().is_empty());
    for _ in 0..2 {
        let mut req = request(
            Method::POST,
            route,
            Some(&secret),
            Some("review-1"),
            &payload,
        );
        req.headers_mut().insert(
            catalyst_local_api::DESKTOP_HOST_REQUEST_HEADER,
            host_secret.parse().unwrap(),
        );
        let response = build_router(state.clone()).oneshot(req).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(json(response).await["reviewed"], true);
    }
    assert_eq!(port.calls(), vec!["evidence.review:thread-a:artifact-a"]);
    let changed =
        serde_json::json!({"digest":"a".repeat(64),"reviewed":false,"expectedRevision":0})
            .to_string();
    let mut req = request(
        Method::POST,
        route,
        Some(&secret),
        Some("review-1"),
        &changed,
    );
    req.headers_mut().insert(
        catalyst_local_api::DESKTOP_HOST_REQUEST_HEADER,
        host_secret.parse().unwrap(),
    );
    assert_eq!(
        build_router(state.clone())
            .oneshot(req)
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    let injected = serde_json::json!({"digest":"a".repeat(64),"reviewed":true,"expectedRevision":0,"modelVerified":true}).to_string();
    let mut req = request(
        Method::POST,
        route,
        Some(&secret),
        Some("review-2"),
        &injected,
    );
    req.headers_mut().insert(
        catalyst_local_api::DESKTOP_HOST_REQUEST_HEADER,
        host_secret.parse().unwrap(),
    );
    assert!(
        !build_router(state)
            .oneshot(req)
            .await
            .unwrap()
            .status()
            .is_success()
    );
    assert_eq!(port.calls().len(), 1);
}

#[tokio::test]
async fn mutations_require_request_id_and_replay_completed_response() {
    let (state, secret, port) = state();
    let router = build_router(state);
    let body = r#"{"email":"user@example.com","password":"secret"}"#;

    let missing = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/account/login",
            Some(&secret),
            None,
            body,
        ))
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::BAD_REQUEST);
    assert_eq!(json(missing).await["code"], "request_id_required");
    assert!(port.calls().is_empty());

    for _ in 0..2 {
        let response = router
            .clone()
            .oneshot(request(
                Method::POST,
                "/v1/account/login",
                Some(&secret),
                Some("request-login"),
                body,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(json(response).await["access"], "active");
    }
    assert_eq!(port.calls(), ["account.login"]);
    let snapshot = router
        .oneshot(request(
            Method::GET,
            "/v1/snapshot",
            Some(&secret),
            None,
            "",
        ))
        .await
        .unwrap();
    let snapshot = json(snapshot).await;
    assert_eq!(snapshot["revision"], 2);
    assert_eq!(snapshot["account"]["access"], "active");
}

#[tokio::test]
async fn no_content_account_routes_replay_204_and_fail_closed_on_mismatch_or_authority_change() {
    for (operation, uri, body, changed_body) in [
        (
            "account.register-start",
            "/v1/account/register-start",
            r#"{"name":"User","email":"user@example.invalid","password":"secret-a"}"#,
            r#"{"name":"User","email":"user@example.invalid","password":"secret-b"}"#,
        ),
        (
            "account.register-verify",
            "/v1/account/register-verify",
            r#"{"email":"user@example.invalid","otp":"111111"}"#,
            r#"{"email":"user@example.invalid","otp":"222222"}"#,
        ),
        (
            "account.password-reset-start",
            "/v1/account/password-reset-start",
            r#"{"email":"user@example.invalid"}"#,
            r#"{"email":"other@example.invalid"}"#,
        ),
        (
            "account.password-reset-complete",
            "/v1/account/password-reset-complete",
            r#"{"email":"user@example.invalid","otp":"111111","password":"secret-a"}"#,
            r#"{"email":"user@example.invalid","otp":"222222","password":"secret-b"}"#,
        ),
    ] {
        let owner_a = AccountSnapshot::active_account("fixture-owner-a")
            .with_authority(1, AccountAuthoritySource::Live);
        let (state, secret, port) =
            state_for("service-1", owner_a, Arc::new(RecordingPort::default()));
        let router = build_router(state.clone());

        for attempt in 0..2 {
            let response = router
                .clone()
                .oneshot(request(
                    Method::POST,
                    uri,
                    Some(&secret),
                    Some("no-content-account-mutation"),
                    body,
                ))
                .await
                .unwrap();
            assert_eq!(
                response.status(),
                StatusCode::NO_CONTENT,
                "{operation} attempt {attempt}"
            );
            assert!(
                to_bytes(response.into_body(), 1).await.unwrap().is_empty(),
                "{operation} attempt {attempt} returned a body",
            );
        }

        let mismatch = router
            .clone()
            .oneshot(request(
                Method::POST,
                uri,
                Some(&secret),
                Some("no-content-account-mutation"),
                changed_body,
            ))
            .await
            .unwrap();
        assert_eq!(mismatch.status(), StatusCode::CONFLICT, "{operation}");
        assert_eq!(
            json(mismatch).await["code"],
            "idempotency_fingerprint_mismatch",
            "{operation}",
        );

        state.replace_snapshot(ProductSnapshot::new(
            2,
            ProductState::Ready,
            AccountSnapshot::active_account("fixture-owner-b")
                .with_authority(2, AccountAuthoritySource::Live),
            RuntimeSnapshot::ready(36),
        ));
        let changed_authority = router
            .oneshot(request(
                Method::POST,
                uri,
                Some(&secret),
                Some("no-content-account-mutation"),
                body,
            ))
            .await
            .unwrap();
        assert_eq!(
            changed_authority.status(),
            StatusCode::CONFLICT,
            "{operation}"
        );
        assert_eq!(
            json(changed_authority).await["code"],
            "account_changed",
            "{operation}"
        );
        assert_eq!(port.calls(), [operation], "{operation}");
    }
}

#[tokio::test]
async fn no_content_account_route_fails_closed_when_authority_changes_in_flight() {
    let owner_a = AccountSnapshot::active_account("fixture-owner-a")
        .with_authority(1, AccountAuthoritySource::Live);
    let port = Arc::new(BlockingNoContentPort {
        started: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
        authority: AccountAuthorityInvariant::from_account(&owner_a),
        calls: AtomicUsize::new(0),
    });
    let token = CapabilityToken::generate().unwrap();
    let secret = token.bootstrap_secret();
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-1", ProductState::Ready, 36),
        ProductSnapshot::new(1, ProductState::Ready, owner_a, RuntimeSnapshot::ready(36)),
        EventJournal::new("service-1", 32),
    )
    .with_command_port(port.clone());
    let router = build_router(state.clone());
    let mutation_secret = secret.clone();
    let mutation = async move {
        router
            .oneshot(request(
                Method::POST,
                "/v1/account/password-reset-start",
                Some(&mutation_secret),
                Some("in-flight-authority-change"),
                r#"{"email":"user@example.invalid"}"#,
            ))
            .await
            .unwrap()
    };

    let change_account = async {
        port.started.notified().await;
        state.replace_snapshot(ProductSnapshot::new(
            2,
            ProductState::Ready,
            AccountSnapshot::active_account("fixture-owner-b")
                .with_authority(2, AccountAuthoritySource::Live),
            RuntimeSnapshot::ready(36),
        ));
        port.release.notify_one();
    };

    let (response, ()) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        tokio::join!(mutation, change_account)
    })
    .await
    .expect("account mutation must finish after its authority changes");
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert_eq!(json(response).await["code"], "account_changed");

    let replay = build_router(state)
        .oneshot(request(
            Method::POST,
            "/v1/account/password-reset-start",
            Some(&secret),
            Some("in-flight-authority-change"),
            r#"{"email":"user@example.invalid"}"#,
        ))
        .await
        .unwrap();
    assert_eq!(replay.status(), StatusCode::CONFLICT);
    assert_eq!(json(replay).await["code"], "account_changed");
    assert_eq!(port.calls.load(Ordering::Relaxed), 1);
}

#[tokio::test]
async fn completed_account_recovery_is_not_reported_failed_for_a_stale_local_projection() {
    let owner_a = AccountSnapshot::active_account("fixture-owner-a")
        .with_authority(1, AccountAuthoritySource::Live);
    let owner_b = AccountSnapshot::active_account("fixture-owner-b")
        .with_authority(2, AccountAuthoritySource::Live);
    let (state, secret, port) = state_for("service-1", owner_a, Arc::new(RecordingPort::default()));
    port.set_no_content_authority(&owner_b);
    let router = build_router(state.clone());
    let send = || {
        request(
            Method::POST,
            "/v1/account/password-reset-start",
            Some(&secret),
            Some("core-authority-mismatch"),
            r#"{"email":"user@example.invalid"}"#,
        )
    };

    for attempt in 0..2 {
        let response = router.clone().oneshot(send()).await.unwrap();
        assert_eq!(
            response.status(),
            StatusCode::NO_CONTENT,
            "attempt {attempt}"
        );
        assert!(
            to_bytes(response.into_body(), 1).await.unwrap().is_empty(),
            "attempt {attempt} returned a body",
        );
    }

    state.replace_snapshot(ProductSnapshot::new(
        2,
        ProductState::Ready,
        owner_b,
        RuntimeSnapshot::ready(36),
    ));
    let replay = router.oneshot(send()).await.unwrap();
    assert_eq!(replay.status(), StatusCode::CONFLICT);
    assert_eq!(json(replay).await["code"], "account_changed");
    assert_eq!(port.calls(), ["account.password-reset-start"]);
}

#[tokio::test]
async fn login_v2_returns_and_applies_the_authoritative_account_snapshot() {
    let (state, secret, port) = state();
    let response = build_router(state.clone())
        .oneshot(request(
            Method::POST,
            "/v1/account/login-v2",
            Some(&secret),
            Some("login-v2-authority"),
            r#"{"email":"user@example.invalid","password":"secret"}"#,
        ))
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);
    let body = json(response).await;
    assert_eq!(body["accountId"], "login-v2-owner");
    assert_eq!(body["accountEpoch"], 2);
    assert_eq!(body["authoritySource"], "live");
    assert_eq!(
        serde_json::to_value(state.snapshot().account()).unwrap(),
        body,
    );
    assert_eq!(port.calls(), ["account.login-v2"]);
}

#[tokio::test]
async fn account_login_rejects_changed_sensitive_intent_without_echoing_it() {
    let (state, secret, port) = state();
    let router = build_router(state);

    let first = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/account/login",
            Some(&secret),
            Some("login-sensitive-intent"),
            r#"{"email":"first-fixture@example.invalid","password":"first-fixture-credential"}"#,
        ))
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::OK);

    let changed = router
        .oneshot(request(
            Method::POST,
            "/v1/account/login",
            Some(&secret),
            Some("login-sensitive-intent"),
            r#"{"email":"second-fixture@example.invalid","password":"second-fixture-credential"}"#,
        ))
        .await
        .unwrap();
    assert_eq!(changed.status(), StatusCode::CONFLICT);
    let error = json(changed).await;
    assert_eq!(error["code"], "idempotency_fingerprint_mismatch");
    let serialized_error = error.to_string();
    for sensitive_value in [
        "first-fixture@example.invalid",
        "first-fixture-credential",
        "second-fixture@example.invalid",
        "second-fixture-credential",
    ] {
        assert!(!serialized_error.contains(sensitive_value));
    }
    assert_eq!(port.calls(), ["account.login"]);
}

#[tokio::test]
async fn login_legacy_claim_response_is_replayed_without_polluting_the_journal() {
    let body = r#"{"email":"fixture@example.invalid","password":"fixture-credential"}"#;

    for (case, claimed_thread_count, legacy_history_recovered) in
        [("claimed", 7, true), ("not-claimed", 0, false)]
    {
        let account = AccountSnapshot::active_account("fixture-owner")
            .with_authority(2, AccountAuthoritySource::Live);
        let port = Arc::new(RecordingPort::with_legacy_claim(
            account.clone(),
            claimed_thread_count,
        ));
        let (state, secret, port) = state_for("service-1", account, port);
        let journal = state.event_journal();
        let router = build_router(state);
        let idempotency_key = format!("legacy-claim-login-{case}");

        for _ in 0..2 {
            let response = router
                .clone()
                .oneshot(request(
                    Method::POST,
                    "/v1/account/login",
                    Some(&secret),
                    Some(&idempotency_key),
                    body,
                ))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK, "case: {case}");
            let response = json(response).await;
            assert_eq!(response["access"], "active", "case: {case}");
            if legacy_history_recovered {
                assert_eq!(response["legacyHistoryRecovered"], true, "case: {case}");
            } else {
                assert!(
                    response.get("legacyHistoryRecovered").is_none(),
                    "case: {case}"
                );
            }
        }

        assert_eq!(port.calls(), ["account.login"], "case: {case}");
        let catalyst_local_api::Replay::Events(events) = journal.replay_after(0) else {
            panic!("expected account event for case: {case}")
        };
        assert_eq!(events.len(), 1, "case: {case}");
        assert_eq!(events[0].kind(), "account.updated", "case: {case}");
        assert!(
            events[0].payload().get("legacyHistoryRecovered").is_none(),
            "case: {case}"
        );
    }
}

#[tokio::test]
async fn incremental_refresh_publishes_added_legacy_history_once() {
    let account = AccountSnapshot::active_account("fixture-owner")
        .with_authority(1, AccountAuthoritySource::Live);
    let port = Arc::new(RecordingPort::with_legacy_claim(account.clone(), 2));
    let (state, secret, port) = state_for("service-1", account, port);
    let journal = state.event_journal();
    let router = build_router(state);

    for _ in 0..2 {
        let response = router
            .clone()
            .oneshot(request(
                Method::POST,
                "/v1/account/refresh",
                Some(&secret),
                Some("incremental-legacy-refresh"),
                "{}",
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let response = json(response).await;
        assert_eq!(response["legacyHistoryRecovered"], true);
    }

    assert_eq!(port.calls(), ["account.status"]);
    let catalyst_local_api::Replay::Events(events) = journal.replay_after(0) else {
        panic!("expected account and legacy claim events")
    };
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].kind(), "account.updated");
    assert_eq!(events[1].kind(), "legacyHistory.claimed");
    assert_eq!(
        events[1].payload(),
        &serde_json::json!({"schemaVersion": 1, "resourceCount": 2})
    );
}

#[tokio::test]
async fn completed_account_login_does_not_replay_under_another_authority() {
    let owner_a = AccountSnapshot::active_account("fixture-owner-a")
        .with_authority(1, AccountAuthoritySource::Live);
    let owner_b = AccountSnapshot::active_account("fixture-owner-b")
        .with_authority(2, AccountAuthoritySource::Live);
    let port = Arc::new(RecordingPort::with_login_results([owner_a.clone()]));
    let (state, secret, port) = state_for("service-1", owner_a, port);
    let router = build_router(state.clone());
    let body = r#"{"email":"fixture@example.invalid","password":"fixture-credential"}"#;

    let first = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/account/login",
            Some(&secret),
            Some("completed-account-login"),
            body,
        ))
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::OK);
    assert_eq!(json(first).await["accountId"], "fixture-owner-a");

    state.replace_snapshot(ProductSnapshot::new(
        3,
        ProductState::Ready,
        owner_b,
        RuntimeSnapshot::ready(36),
    ));

    let second = router
        .oneshot(request(
            Method::POST,
            "/v1/account/login",
            Some(&secret),
            Some("completed-account-login"),
            body,
        ))
        .await
        .unwrap();
    assert_eq!(second.status(), StatusCode::CONFLICT);
    assert_eq!(json(second).await["code"], "account_changed");
    assert_eq!(port.calls(), ["account.login"]);
}

#[tokio::test]
async fn main_conversation_mutations_do_not_replay_across_account_or_service_authority() {
    let owner_a = AccountSnapshot::active_account("fixture-owner-a")
        .with_authority(1, AccountAuthoritySource::Live);
    let owner_b = AccountSnapshot::active_account("fixture-owner-b")
        .with_authority(2, AccountAuthoritySource::Live);
    let (state, secret, port) = state_for("service-1", owner_a, Arc::new(RecordingPort::default()));
    let router = build_router(state.clone());

    let first = router
        .clone()
        .oneshot(request(
            Method::DELETE,
            "/v1/threads/thread-1",
            Some(&secret),
            Some("shared-across-accounts"),
            "",
        ))
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::OK);
    state.replace_snapshot(ProductSnapshot::new(
        2,
        ProductState::Ready,
        owner_b.clone(),
        RuntimeSnapshot::ready(36),
    ));
    assert_eq!(state.snapshot().account_epoch(), 2);

    let second = router
        .oneshot(request(
            Method::DELETE,
            "/v1/threads/thread-1",
            Some(&secret),
            Some("shared-across-accounts"),
            "",
        ))
        .await
        .unwrap();
    assert_eq!(second.status(), StatusCode::OK);
    assert_eq!(
        port.calls(),
        ["thread.delete:thread-1", "thread.delete:thread-1"]
    );

    // A service instance owns a fresh in-memory ledger, so a restarted instance must execute the
    // same request ID under its own captured authority instead of treating another instance's
    // response as replayable.
    let (restarted_state, restarted_secret, restarted_port) =
        state_for("service-2", owner_b, Arc::new(RecordingPort::default()));
    let restarted = build_router(restarted_state)
        .oneshot(request(
            Method::DELETE,
            "/v1/threads/thread-1",
            Some(&restarted_secret),
            Some("shared-across-accounts"),
            "",
        ))
        .await
        .unwrap();
    assert_eq!(restarted.status(), StatusCode::OK);
    assert_eq!(restarted_port.calls(), ["thread.delete:thread-1"]);
}

#[tokio::test]
async fn capability_prewarm_requires_and_replays_one_stable_mutation_id() {
    let (state, secret, port) = state();
    let router = build_router(state);
    let body = r#"{"releases":[{"id":"market-report","version":"1.0.0"}]}"#;

    let missing = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/capabilities/prewarm",
            Some(&secret),
            None,
            body,
        ))
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::BAD_REQUEST);
    assert_eq!(json(missing).await["code"], "request_id_required");

    for _ in 0..2 {
        let response = router
            .clone()
            .oneshot(request(
                Method::POST,
                "/v1/capabilities/prewarm",
                Some(&secret),
                Some("prewarm-1"),
                body,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            json(response).await,
            serde_json::json!({
                "ready": [{"id": "market-report", "version": "1.0.0"}]
            })
        );
    }
    assert_eq!(port.calls(), ["capabilities.prewarm"]);
}

#[tokio::test]
async fn compact_requires_a_request_id_and_replays_one_empty_response() {
    let (state, secret, port) = state();
    let router = build_router(state);

    let missing = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/threads/thread-1/compact",
            Some(&secret),
            None,
            "",
        ))
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::BAD_REQUEST);

    for _ in 0..2 {
        let response = router
            .clone()
            .oneshot(request(
                Method::POST,
                "/v1/threads/thread-1/compact",
                Some(&secret),
                Some("compact-1"),
                "",
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(json(response).await, serde_json::json!({}));
    }
    assert_eq!(port.calls(), ["thread.compact:thread-1"]);
}

#[tokio::test]
async fn turn_start_replays_the_same_message_and_rejects_a_reused_id_for_a_different_one() {
    let (state, secret, port) = state();
    let router = build_router(state);
    for _ in 0..2 {
        let response = router
            .clone()
            .oneshot(request(
                Method::POST,
                "/v1/threads/thread-1/turns",
                Some(&secret),
                Some("start-1"),
                r#"{"prompt":"first instruction"}"#,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }
    assert_eq!(port.calls(), ["turn.start:thread-1:start-1"]);

    // Without a fingerprint this returned the first turn's response and dropped the new message.
    let changed = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/threads/thread-1/turns",
            Some(&secret),
            Some("start-1"),
            r#"{"prompt":"second instruction"}"#,
        ))
        .await
        .unwrap();
    assert_eq!(changed.status(), StatusCode::CONFLICT);
    assert_eq!(
        json(changed).await["code"],
        "idempotency_fingerprint_mismatch"
    );

    // Attachments and Skills carry instructions too, so the same prompt with different ones
    // must not replay either.
    let same_prompt_new_skill = router
        .oneshot(request(
            Method::POST,
            "/v1/threads/thread-1/turns",
            Some(&secret),
            Some("start-1"),
            r#"{"prompt":"first instruction","explicitSkills":[{"id":"ppt-pro","version":"1.0.1"}]}"#,
        ))
        .await
        .unwrap();
    assert_eq!(same_prompt_new_skill.status(), StatusCode::CONFLICT);
    assert_eq!(port.calls(), ["turn.start:thread-1:start-1"]);
}

#[tokio::test]
async fn active_turn_steer_requires_a_request_id_and_dispatches_the_exact_turn() {
    let (state, secret, port) = state();
    let router = build_router(state);
    for _ in 0..2 {
        let response = router
            .clone()
            .oneshot(request(
                Method::POST,
                "/v1/threads/thread-1/turns/turn-active/steer",
                Some(&secret),
                Some("steer-1"),
                r#"{"prompt":"updated input"}"#,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }
    assert_eq!(port.calls(), ["turn.steer:thread-1:turn-active:steer-1"]);

    let changed = router
        .oneshot(request(
            Method::POST,
            "/v1/threads/thread-1/turns/turn-active/steer",
            Some(&secret),
            Some("steer-1"),
            r#"{"prompt":"different input"}"#,
        ))
        .await
        .unwrap();
    assert_eq!(changed.status(), StatusCode::CONFLICT);
    assert_eq!(
        json(changed).await["code"],
        "idempotency_fingerprint_mismatch"
    );
}

#[tokio::test]
async fn auto_compact_settings_read_and_persistent_write_use_the_stable_boundary() {
    let (state, secret, port) = state();
    let router = build_router(state);

    let response = router
        .clone()
        .oneshot(request(
            Method::GET,
            "/v1/context-compaction/settings",
            Some(&secret),
            None,
            "",
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(json(response).await["scope"], "bodyAfterPrefix");

    for _ in 0..2 {
        let response = router
            .clone()
            .oneshot(request(
                Method::POST,
                "/v1/context-compaction/settings",
                Some(&secret),
                Some("settings-1"),
                r#"{"enabled":false,"scope":"total"}"#,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(json(response).await["enabled"], false);
    }
    assert_eq!(
        port.calls(),
        [
            "context-compaction.settings.read",
            "context-compaction.settings.write",
        ]
    );
}

#[tokio::test]
async fn thread_read_preserves_legacy_shape_and_dispatches_history_v1() {
    let (state, secret, port) = state();
    let router = build_router(state);

    let legacy = router
        .clone()
        .oneshot(request(
            Method::GET,
            "/v1/threads/thread-1",
            Some(&secret),
            None,
            "",
        ))
        .await
        .unwrap();
    assert_eq!(legacy.status(), StatusCode::OK);
    assert!(json(legacy).await.get("representation").is_none());

    let history = router
        .clone()
        .oneshot(request(
            Method::GET,
            "/v1/threads/thread-1?representation=history.v1&limit=50",
            Some(&secret),
            None,
            "",
        ))
        .await
        .unwrap();
    assert_eq!(history.status(), StatusCode::OK);
    let body = json(history).await;
    assert_eq!(body["representation"], "history.v1");
    assert_eq!(body["nextCursor"], "older");

    let oversized = "x".repeat(4097);
    for uri in [
        "/v1/threads/thread-1?representation=unknown".to_owned(),
        "/v1/threads/thread-1?representation=".to_owned(),
        "/v1/threads/thread-1?representation=history.v1&limit=abc".to_owned(),
        "/v1/threads/thread-1?representation=history.v1&limit=0".to_owned(),
        "/v1/threads/thread-1?representation=history.v1&limit=101".to_owned(),
        "/v1/threads/thread-1?representation=history.v1&cursor=&limit=50".to_owned(),
        format!("/v1/threads/thread-1?representation=history.v1&cursor={oversized}"),
    ] {
        let invalid = router
            .clone()
            .oneshot(request(Method::GET, &uri, Some(&secret), None, ""))
            .await
            .unwrap();
        assert_eq!(invalid.status(), StatusCode::BAD_REQUEST, "{uri}");
        assert_eq!(
            json(invalid).await["code"],
            "thread_history_request_invalid",
            "{uri}"
        );
    }
    assert_eq!(
        port.calls(),
        ["thread.read:thread-1", "thread.history:thread-1:None:50",]
    );
}

#[tokio::test]
async fn thread_list_rejects_malformed_queries_with_a_stable_error() {
    let (state, secret, port) = state();
    let router = build_router(state);
    let oversized = "x".repeat(4097);
    for uri in [
        "/v1/threads?representation=unknown".to_owned(),
        "/v1/threads?representation=".to_owned(),
        "/v1/threads?representation=summary.v1&limit=abc".to_owned(),
        "/v1/threads?representation=summary.v1&limit=0".to_owned(),
        "/v1/threads?representation=summary.v1&limit=101".to_owned(),
        "/v1/threads?representation=summary.v1&cursor=".to_owned(),
        format!("/v1/threads?representation=summary.v1&cursor={oversized}"),
    ] {
        let invalid = router
            .clone()
            .oneshot(request(Method::GET, &uri, Some(&secret), None, ""))
            .await
            .unwrap();
        assert_eq!(invalid.status(), StatusCode::BAD_REQUEST, "{uri}");
        assert_eq!(
            json(invalid).await["code"],
            "thread_list_request_invalid",
            "{uri}"
        );
    }
    assert!(port.calls().is_empty());
}

#[tokio::test]
async fn account_capability_thread_turn_and_interaction_routes_dispatch_typed_commands() {
    let (state, secret, port) = state();
    let router = build_router(state);
    let cases = [
        (Method::GET, "/v1/account/status", None, ""),
        (
            Method::POST,
            "/v1/account/refresh",
            Some("request-refresh"),
            "",
        ),
        (Method::GET, "/v1/account/usage", None, ""),
        (Method::GET, "/v1/capabilities", None, ""),
        (Method::GET, "/v1/launchers", None, ""),
        (Method::GET, "/v1/artifacts", None, ""),
        (Method::GET, "/v1/artifacts/artifact-1/content", None, ""),
        (
            Method::POST,
            "/v1/account/register",
            Some("request-register"),
            r#"{"name":"User","email":"user@example.com","password":"secret","inviteCode":"invite"}"#,
        ),
        (
            Method::POST,
            "/v1/account/redeem",
            Some("request-redeem"),
            r#"{"inviteCode":"invite"}"#,
        ),
        (Method::GET, "/v1/threads?limit=20", None, ""),
        (
            Method::POST,
            "/v1/threads",
            Some("request-thread"),
            r#"{"ephemeral":false,"initialPlacement":{"type":"temporary"}}"#,
        ),
        (Method::GET, "/v1/threads/thread-1", None, ""),
        (
            Method::POST,
            "/v1/threads/thread-1/resume",
            Some("request-resume"),
            "",
        ),
        (
            Method::POST,
            "/v1/threads/thread-1/compact",
            Some("request-compact"),
            "",
        ),
        (
            Method::POST,
            "/v1/threads/thread-1/turns",
            Some("request-turn"),
            r#"{"prompt":"hello","explicitSkills":[],"externalCapabilities":[]}"#,
        ),
        (
            Method::POST,
            "/v1/threads/thread-1/turns/turn-1/interrupt",
            Some("request-interrupt"),
            "",
        ),
        (Method::GET, "/v1/interactions", None, ""),
        (
            Method::POST,
            "/v1/interactions/interaction-1/respond",
            Some("request-interaction"),
            r#"{"type":"approval","decision":"decline"}"#,
        ),
        (
            Method::DELETE,
            "/v1/threads/thread-1",
            Some("request-delete"),
            "",
        ),
        (
            Method::POST,
            "/v1/account/logout",
            Some("request-logout"),
            "",
        ),
    ];

    for (method, uri, request_id, body) in cases {
        let response = router
            .clone()
            .oneshot(request(method, uri, Some(&secret), request_id, body))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{uri}");
        if uri == "/v1/threads/thread-1/turns" {
            let body = json(response).await;
            assert_eq!(body["clientRequestId"], "request-turn");
            assert_eq!(body["input"]["clientRequestId"], "request-turn");
        }
    }
    assert_eq!(
        port.calls(),
        [
            "account.status",
            "account.usage",
            "capabilities",
            "launchers",
            "artifacts",
            "artifact.content:artifact-1",
            "account.register",
            "account.redeem",
            "thread.list:None",
            "thread.start",
            "thread.read:thread-1",
            "thread.resume:thread-1",
            "thread.compact:thread-1",
            "turn.start:thread-1:request-turn",
            "turn.interrupt:thread-1:turn-1",
            "interaction.list",
            "interaction.respond:interaction-1",
            "thread.delete:thread-1",
            "account.logout",
        ]
    );
}

#[tokio::test]
async fn artifact_export_source_requires_the_private_desktop_host_capability() {
    let (state, secret, port) = state();
    let host = CapabilityToken::generate().unwrap();
    let host_secret = host.bootstrap_secret();
    let router = build_router(
        state.with_desktop_host_authenticator(RequestAuthenticator::new(
            host,
            std::iter::empty::<String>(),
        )),
    );
    let uri = "/v1/desktop/artifacts/artifact-1/export-source";

    let denied = router
        .clone()
        .oneshot(request(Method::GET, uri, Some(&secret), None, ""))
        .await
        .unwrap();
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    assert!(port.calls().is_empty());

    let mut authorized = request(Method::GET, uri, Some(&secret), None, "");
    authorized.headers_mut().insert(
        "x-catalyst-desktop-host-capability-token",
        host_secret.parse().unwrap(),
    );
    let response = router.oneshot(authorized).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        json(response).await,
        serde_json::json!({
            "artifactId": "artifact-1",
            "digest": "a".repeat(64),
            "name": "report.md",
            "size": 5,
            "path": "/runtime/artifacts/report.md",
        })
    );
    assert_eq!(port.calls(), ["artifact.export:artifact-1"]);
}

#[tokio::test]
async fn degraded_authority_dispatches_only_owner_scoped_history_reads_and_account_recovery() {
    let (state, secret, port) = state();
    let state = state.with_product_authority_degraded(Arc::new(AtomicBool::new(true)));
    let router = build_router(state);

    for (method, uri, request_id) in [
        (Method::GET, "/v1/threads", None),
        (Method::GET, "/v1/threads/thread-a", None),
        (Method::GET, "/v1/artifacts", None),
        (Method::POST, "/v1/account/refresh", Some("refresh-1")),
    ] {
        let response = router
            .clone()
            .oneshot(request(method, uri, Some(&secret), request_id, ""))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }

    for (method, uri, request_id, body) in [
        (Method::GET, "/v1/capabilities", None, ""),
        (Method::DELETE, "/v1/threads/thread-a", Some("delete-1"), ""),
        (
            Method::POST,
            "/v1/threads/thread-a/archive",
            Some("archive-1"),
            "",
        ),
        (
            Method::POST,
            "/v1/threads/thread-a/turns",
            Some("turn-1"),
            r#"{"prompt":"must not dispatch","explicitSkills":[],"externalCapabilities":[]}"#,
        ),
    ] {
        let response = router
            .clone()
            .oneshot(request(method, uri, Some(&secret), request_id, body))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            json(response).await["code"],
            "product_account_authority_unavailable"
        );
    }

    assert_eq!(
        port.calls(),
        [
            "thread.list:None",
            "thread.read:thread-a",
            "artifacts",
            "account.status",
        ]
    );
}

#[tokio::test]
async fn account_status_is_a_read_only_snapshot_and_refresh_is_an_idempotent_mutation() {
    let token = CapabilityToken::generate().unwrap();
    let secret = token.bootstrap_secret();
    let port = Arc::new(RecordingPort::default());
    let journal = EventJournal::new("service-1", 32);
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-1", ProductState::SignedOut, 36),
        ProductSnapshot::new(
            1,
            ProductState::SignedOut,
            AccountSnapshot::signed_out(),
            RuntimeSnapshot::ready(36),
        ),
        journal.clone(),
    )
    .with_command_port(port.clone());
    let router = build_router(state.clone());

    let status = router
        .clone()
        .oneshot(request(
            Method::GET,
            "/v1/account/status",
            Some(&secret),
            None,
            "",
        ))
        .await
        .unwrap();
    assert_eq!(status.status(), StatusCode::OK);
    assert_eq!(
        json(status).await,
        serde_json::json!({
            "authenticated": false,
            "access": "signedOut",
            "accountEpoch": 0,
            "authoritySource": "live",
            "capabilities": []
        })
    );
    assert!(port.calls().is_empty());
    assert_eq!(state.snapshot().revision(), 1);
    assert_eq!(
        journal.replay_after(0),
        catalyst_local_api::Replay::Events(Vec::new())
    );

    let missing_request_id = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/account/refresh",
            Some(&secret),
            None,
            "",
        ))
        .await
        .unwrap();
    assert_eq!(missing_request_id.status(), StatusCode::BAD_REQUEST);
    assert!(port.calls().is_empty());

    for _ in 0..2 {
        let refreshed = router
            .clone()
            .oneshot(request(
                Method::POST,
                "/v1/account/refresh",
                Some(&secret),
                Some("account-refresh-1"),
                "",
            ))
            .await
            .unwrap();
        assert_eq!(refreshed.status(), StatusCode::OK);
        assert_eq!(json(refreshed).await["access"], "active");
    }

    assert_eq!(port.calls(), ["account.status"]);
    assert_eq!(state.snapshot().revision(), 2);
    let catalyst_local_api::Replay::Events(events) = journal.replay_after(0) else {
        panic!("expected account refresh event")
    };
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind(), "account.updated");
    assert_eq!(events[0].revision(), 2);
}

#[tokio::test]
async fn command_errors_use_the_diagnostic_capable_stable_contract() {
    let error = ApiCommandError {
        code: "invalid_credentials".to_owned(),
        status: 401,
        message: "The email or password is incorrect.".to_owned(),
        action: Some("Check the email and password, then retry.".to_owned()),
        retryable: Some(true),
        diagnostic: Some(ErrorDiagnosticResource {
            source: "runtime",
            raw_code: Some("INVALID_CREDENTIALS".to_owned()),
            raw_message: Some("Catalyst account request failed.".to_owned()),
            raw_action: Some("Review the account details and try again.".to_owned()),
        }),
    };
    let (status, body) = command_error_response(error).await;

    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        body,
        serde_json::json!({
            "code": "invalid_credentials",
            "message": "The email or password is incorrect.",
            "action": "Check the email and password, then retry.",
            "retryable": true,
            "diagnostic": {
                "source": "runtime",
                "rawCode": "INVALID_CREDENTIALS",
                "rawMessage": "Catalyst account request failed.",
                "rawAction": "Review the account details and try again."
            }
        })
    );
}

#[tokio::test]
async fn shared_safe_error_fixture_serializes_the_exact_wire_contract() {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/safe-error-contract.json")).unwrap();
    let remote = &fixture["remoteDiagnostic"];
    let expected = &fixture["expectedStableBody"];
    let error = ApiCommandError {
        code: expected["code"].as_str().unwrap().to_owned(),
        status: expected["status"].as_u64().unwrap() as u16,
        message: expected["message"].as_str().unwrap().to_owned(),
        action: expected["action"].as_str().map(str::to_owned),
        retryable: expected["retryable"].as_bool(),
        diagnostic: Some(ErrorDiagnosticResource {
            source: "runtime",
            raw_code: remote["code"].as_str().map(str::to_owned),
            raw_message: remote["message"].as_str().map(str::to_owned),
            raw_action: remote["action"].as_str().map(str::to_owned),
        }),
    };
    let (status, body) = command_error_response(error).await;
    let mut expected_body = expected.clone();
    expected_body.as_object_mut().unwrap().remove("status");

    assert_eq!(status.as_u16(), expected["status"].as_u64().unwrap() as u16);
    assert_eq!(body, expected_body);
}

#[tokio::test]
async fn terminal_account_errors_serialize_retryable_false() {
    let error = ApiCommandError {
        code: "account_revoked".to_owned(),
        status: 403,
        message: "This account or device has been revoked.".to_owned(),
        action: Some("Contact your Catalyst administrator.".to_owned()),
        retryable: Some(false),
        diagnostic: Some(ErrorDiagnosticResource {
            source: "runtime",
            raw_code: Some("ACCOUNT_REVOKED".to_owned()),
            raw_message: Some("Catalyst account request failed.".to_owned()),
            raw_action: None,
        }),
    };
    let (status, body) = command_error_response(error).await;

    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["retryable"], false);
    assert_eq!(body["diagnostic"]["rawCode"], "ACCOUNT_REVOKED");
}

#[tokio::test]
async fn static_command_errors_omit_unmodeled_retryability() {
    let error = ApiCommandError::stable(
        400,
        "invalid_request",
        "The request is invalid.",
        Some("Correct the request and retry."),
    );
    let (status, body) = command_error_response(error).await;

    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        body,
        serde_json::json!({
            "code": "invalid_request",
            "message": "The request is invalid.",
            "action": "Correct the request and retry."
        })
    );
}

#[tokio::test]
async fn unknown_safe_remote_errors_omit_unmodeled_retryability() {
    let error = ApiCommandError {
        code: "artifact_not_found".to_owned(),
        status: 502,
        message: "The requested artifact is unavailable.".to_owned(),
        action: Some("Refresh the artifact catalog.".to_owned()),
        retryable: None,
        diagnostic: Some(ErrorDiagnosticResource {
            source: "runtime",
            raw_code: Some("artifact_not_found".to_owned()),
            raw_message: Some("The requested artifact is unavailable.".to_owned()),
            raw_action: Some("Refresh the artifact catalog.".to_owned()),
        }),
    };
    let (status, body) = command_error_response(error).await;

    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert!(body.get("retryable").is_none());
    assert_eq!(body["diagnostic"]["rawCode"], "artifact_not_found");
}

async fn command_error_response(error: ApiCommandError) -> (StatusCode, serde_json::Value) {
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
    )
    .with_command_port(Arc::new(FailingCommandPort(error)));

    let response = build_router(state)
        .oneshot(request(
            Method::POST,
            "/v1/account/refresh",
            Some(&secret),
            Some("account-refresh-error"),
            "",
        ))
        .await
        .unwrap();

    let status = response.status();
    (status, json(response).await)
}

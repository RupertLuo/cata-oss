use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::body::{Body, to_bytes};
use catalyst_local_api::{
    AccountAuthoritySource, AccountSnapshot, ApiCommand, ApiCommandError, ApiCommandFuture,
    ApiCommandPort, ApiCommandResult, ApiState, BootstrapSnapshot, CapabilityToken, EventJournal,
    EventJournalLimits, ExpectedAccountAuthority, FileEntryKindResource, FileEntryResource,
    FileInvalidationResource, FilePageResource, FileRootHostResource, FileSearchMatchResource,
    FileSearchResource, PlacementResource, PlacementTargetResource, ProductSnapshot, ProductState,
    ProjectResource, Replay, RequestAuthenticator, RuntimeSnapshot, TaskResource, build_router,
};
use http::{Method, Request, StatusCode};
use tower::ServiceExt;

#[derive(Default)]
struct RecordingPort {
    calls: Mutex<Vec<String>>,
    authorities: Mutex<Vec<ExpectedAccountAuthority>>,
    after_commit: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl RecordingPort {
    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }

    fn authorities(&self) -> Vec<ExpectedAccountAuthority> {
        self.authorities.lock().unwrap().clone()
    }

    fn set_after_commit(&self, callback: impl Fn() + Send + Sync + 'static) {
        *self.after_commit.lock().unwrap() = Some(Arc::new(callback));
    }
}

impl ApiCommandPort for RecordingPort {
    fn execute(&self, command: ApiCommand) -> ApiCommandFuture<'_> {
        Box::pin(async move {
            let (call, result) = match command {
                ApiCommand::ProjectOpen {
                    client_request_id,
                    intent_fingerprint,
                    request,
                } => (
                    format!("project.open:{client_request_id}:{intent_fingerprint}"),
                    ApiCommandResult::Project(ProjectResource {
                        id: request.id,
                        name: request.name,
                        root: request.root,
                        created_at: 10,
                        updated_at: 11,
                    }),
                ),
                ApiCommand::ProjectList => (
                    "project.list".to_string(),
                    ApiCommandResult::Projects(vec![ProjectResource {
                        id: "project-1".into(),
                        name: "Alpha".into(),
                        root: "D:\\work\\alpha".into(),
                        created_at: 10,
                        updated_at: 11,
                    }]),
                ),
                ApiCommand::ProjectRemove {
                    client_request_id,
                    intent_fingerprint,
                    project_id,
                } => (
                    format!("project.remove:{client_request_id}:{intent_fingerprint}:{project_id}"),
                    ApiCommandResult::Empty,
                ),
                ApiCommand::ProjectFileList {
                    project_id,
                    directory,
                    offset,
                    limit,
                } => (
                    format!("files:{project_id}:{directory}:{offset}:{limit}"),
                    ApiCommandResult::FilePage(FilePageResource {
                        root_key: format!("project:{project_id}"),
                        directory,
                        entries: vec![FileEntryResource {
                            root_key: format!("project:{project_id}"),
                            relative_path: "src/lib.rs".into(),
                            name: "lib.rs".into(),
                            kind: FileEntryKindResource::File,
                            size: 9,
                            modified_at: Some(10),
                        }],
                        new_entries: vec!["src/lib.rs".into()],
                        next_offset: None,
                        revision: "rev-1".into(),
                    }),
                ),
                ApiCommand::ProjectFileInvalidations { project_id } => (
                    format!("invalidations:{project_id}"),
                    ApiCommandResult::FileInvalidations(FileInvalidationResource {
                        root_key: format!("project:{project_id}"),
                        revision: 2,
                        changed_paths: vec!["src/lib.rs".into()],
                        full_rescan: false,
                    }),
                ),
                ApiCommand::ProjectFileSearch {
                    project_id,
                    query,
                    limit,
                } => (
                    format!("search:{project_id}:{query}:{limit}"),
                    ApiCommandResult::FileSearch(FileSearchResource {
                        query,
                        matches: vec![FileSearchMatchResource {
                            root_key: format!("project:{project_id}"),
                            relative_path: "src/lib.rs".into(),
                            name: "lib.rs".into(),
                            kind: FileEntryKindResource::File,
                            score: 1.0,
                            indices: Some(vec![0, 1, 2]),
                        }],
                    }),
                ),
                ApiCommand::FileRootList {
                    target,
                    directory,
                    offset,
                    limit,
                } => {
                    let root_key = target.root_key();
                    (
                        format!("root.files:{root_key}:{directory}:{offset}:{limit}"),
                        ApiCommandResult::FilePage(FilePageResource {
                            root_key: root_key.clone(),
                            directory,
                            entries: vec![FileEntryResource {
                                root_key,
                                relative_path: "src/lib.rs".into(),
                                name: "lib.rs".into(),
                                kind: FileEntryKindResource::File,
                                size: 9,
                                modified_at: Some(10),
                            }],
                            new_entries: vec!["src/lib.rs".into()],
                            next_offset: None,
                            revision: "rev-1".into(),
                        }),
                    )
                }
                ApiCommand::FileRootInvalidations { target } => {
                    let root_key = target.root_key();
                    (
                        format!("root.invalidations:{root_key}"),
                        ApiCommandResult::FileInvalidations(FileInvalidationResource {
                            root_key,
                            revision: 2,
                            changed_paths: vec!["src/lib.rs".into()],
                            full_rescan: false,
                        }),
                    )
                }
                ApiCommand::FileRootSearch {
                    target,
                    query,
                    limit,
                } => {
                    let root_key = target.root_key();
                    (
                        format!("root.search:{root_key}:{query}:{limit}"),
                        ApiCommandResult::FileSearch(FileSearchResource {
                            query,
                            matches: vec![FileSearchMatchResource {
                                root_key,
                                relative_path: "src/lib.rs".into(),
                                name: "lib.rs".into(),
                                kind: FileEntryKindResource::File,
                                score: 1.0,
                                indices: Some(vec![0, 1, 2]),
                            }],
                        }),
                    )
                }
                ApiCommand::ResolveFileRootHost { target } => {
                    let root_key = target.root_key();
                    (
                        format!("root.host:{root_key}"),
                        ApiCommandResult::FileRootHost(FileRootHostResource {
                            root_key,
                            canonical_root: "D:\\work\\alpha".into(),
                        }),
                    )
                }
                ApiCommand::TaskCreate {
                    client_request_id,
                    intent_fingerprint,
                    project_id,
                    request,
                } => (
                    format!("task.create:{client_request_id}:{intent_fingerprint}"),
                    ApiCommandResult::Task(TaskResource {
                        id: request.id,
                        project_id,
                        parent_task_id: request.parent_task_id,
                        title: request.title,
                        archived_at: None,
                        created_at: 10,
                        updated_at: 11,
                    }),
                ),
                ApiCommand::PlacementMove {
                    client_request_id,
                    thread_id,
                    request,
                } => (
                    format!(
                        "placement.move:{client_request_id}:{thread_id}:{}",
                        request.expected_revision
                    ),
                    ApiCommandResult::Placement(PlacementResource {
                        thread_id,
                        target: request.target,
                        revision: request.expected_revision + 1,
                        updated_at: 12,
                    }),
                ),
                other => panic!("unexpected command: {other:?}"),
            };
            self.calls.lock().unwrap().push(call);
            if let Some(callback) = self.after_commit.lock().unwrap().take() {
                callback();
            }
            Ok::<_, ApiCommandError>(result)
        })
    }

    fn execute_for_account_authority(
        &self,
        command: ApiCommand,
        expected: ExpectedAccountAuthority,
    ) -> ApiCommandFuture<'_> {
        self.authorities.lock().unwrap().push(expected);
        self.execute(command)
    }
}

#[derive(Default)]
struct ReceiptLossPort {
    calls: AtomicUsize,
}

#[derive(Default)]
struct RemoveReceiptLossPort {
    calls: AtomicUsize,
}

impl ApiCommandPort for RemoveReceiptLossPort {
    fn execute(&self, command: ApiCommand) -> ApiCommandFuture<'_> {
        Box::pin(async move {
            let ApiCommand::ProjectRemove { .. } = command else {
                panic!("unexpected command");
            };
            if self.calls.fetch_add(1, Ordering::SeqCst) == 0 {
                Ok(ApiCommandResult::Empty)
            } else {
                Err(ApiCommandError::stable(
                    500,
                    "idempotency_state_lost",
                    "Mutation idempotency state was lost.",
                    Some("Refresh authoritative state before retrying."),
                ))
            }
        })
    }
}

impl ApiCommandPort for ReceiptLossPort {
    fn execute(&self, command: ApiCommand) -> ApiCommandFuture<'_> {
        Box::pin(async move {
            let ApiCommand::ProjectOpen { request, .. } = command else {
                panic!("unexpected command");
            };
            if self.calls.fetch_add(1, Ordering::SeqCst) == 0 {
                Ok(ApiCommandResult::Project(ProjectResource {
                    id: request.id,
                    name: request.name,
                    root: request.root,
                    created_at: 10,
                    updated_at: 11,
                }))
            } else {
                Err(ApiCommandError::stable(
                    500,
                    "idempotency_state_lost",
                    "Mutation idempotency state was lost.",
                    Some("Refresh authoritative state before retrying."),
                ))
            }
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
            AccountSnapshot::active_account("account-a")
                .with_authority(7, AccountAuthoritySource::Live),
            RuntimeSnapshot::ready(36),
        ),
        journal.clone(),
    )
    .with_command_port(port.clone());
    (state, secret, port, journal)
}

fn state_with_port(port: Arc<dyn ApiCommandPort>) -> (ApiState, String, EventJournal) {
    let token = CapabilityToken::generate().unwrap();
    let secret = token.bootstrap_secret();
    let journal = EventJournal::new("service-1", 32);
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-1", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active_account("account-a")
                .with_authority(7, AccountAuthoritySource::Live),
            RuntimeSnapshot::ready(36),
        ),
        journal.clone(),
    )
    .with_command_port(port);
    (state, secret, journal)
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
async fn project_queries_return_stable_resources() {
    let (state, secret, port, _) = state();
    let response = build_router(state)
        .oneshot(request(
            Method::GET,
            "/v1/projects",
            Some(&secret),
            None,
            "",
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = json(response).await;
    assert_eq!(body["data"][0]["id"], "project-1");
    assert_eq!(body["data"][0]["root"], "D:\\work\\alpha");
    assert_eq!(port.calls(), ["project.list"]);
}

#[tokio::test]
async fn project_and_task_create_forward_fingerprints_without_changing_wire_shapes() {
    let (state, secret, port, _) = state();
    let router = build_router(state);
    let project_response = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/projects",
            Some(&secret),
            Some("project-open-request"),
            &serde_json::json!({
                "id": "project-1",
                "name": "Alpha",
                "root": "D:\\work\\alpha"
            })
            .to_string(),
        ))
        .await
        .unwrap();
    assert_eq!(project_response.status(), StatusCode::OK);
    assert_eq!(
        json(project_response).await,
        serde_json::json!({
            "id": "project-1",
            "name": "Alpha",
            "root": "D:\\work\\alpha",
            "createdAt": 10,
            "updatedAt": 11
        })
    );

    let task_response = router
        .oneshot(request(
            Method::POST,
            "/v1/projects/project-1/tasks",
            Some(&secret),
            Some("task-create-request"),
            &serde_json::json!({
                "id": "task-1",
                "parentTaskId": null,
                "title": "First task"
            })
            .to_string(),
        ))
        .await
        .unwrap();
    assert_eq!(task_response.status(), StatusCode::OK);
    assert_eq!(
        json(task_response).await,
        serde_json::json!({
            "id": "task-1",
            "projectId": "project-1",
            "parentTaskId": null,
            "title": "First task",
            "archivedAt": null,
            "createdAt": 10,
            "updatedAt": 11
        })
    );

    let calls = port.calls();
    assert_eq!(calls.len(), 2);
    assert!(calls[0].starts_with("project.open:project-open-request:sha256:"));
    assert!(calls[1].starts_with("task.create:task-create-request:sha256:"));
    assert_ne!(
        calls[0].rsplit_once(':').unwrap().1,
        calls[1].rsplit_once(':').unwrap().1
    );
}

#[tokio::test]
async fn committed_mutation_succeeds_when_its_event_is_replaced_by_resync() {
    let token = CapabilityToken::generate().unwrap();
    let secret = token.bootstrap_secret();
    let port = Arc::new(RecordingPort::default());
    let journal = EventJournal::with_limits("service-1", 32, EventJournalLimits::new(1, 1024));
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-1", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active_account("account-a")
                .with_authority(7, AccountAuthoritySource::Live),
            RuntimeSnapshot::ready(36),
        ),
        journal.clone(),
    )
    .with_command_port(port.clone());

    let response = build_router(state)
        .oneshot(request(
            Method::POST,
            "/v1/projects",
            Some(&secret),
            Some("oversized-event-project-open"),
            &serde_json::json!({
                "id": "project-1",
                "name": "Alpha",
                "root": "D:\\work\\alpha"
            })
            .to_string(),
        ))
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(port.calls().len(), 1);
    let Replay::Events(events) = journal.replay_after(0) else {
        panic!("expected the bounded replacement event")
    };
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind(), "runtime.resyncRequired");
    assert_eq!(events[0].payload()["reason"], "event_too_large");
}

#[tokio::test]
async fn project_remove_forwards_fingerprint_without_changing_empty_wire_shape() {
    let (state, secret, port, _) = state();
    let response = build_router(state)
        .oneshot(request(
            Method::DELETE,
            "/v1/projects/project-1",
            Some(&secret),
            Some("project-remove-request"),
            "",
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(json(response).await, serde_json::json!({}));

    let calls = port.calls();
    assert_eq!(calls.len(), 1);
    assert!(calls[0].starts_with("project.remove:project-remove-request:sha256:"));
    assert!(calls[0].ends_with(":project-1"));
}

#[tokio::test]
async fn durable_workspace_mutations_forward_the_captured_account_authority_only() {
    let (state, secret, port, _) = state();
    let router = build_router(state);
    let expected =
        ExpectedAccountAuthority::new("account-a", 7, AccountAuthoritySource::Live).unwrap();

    for (method, uri, request_id, body) in [
        (
            Method::POST,
            "/v1/projects",
            "authority-project-open",
            serde_json::json!({
                "id": "project-authority",
                "name": "Authority",
                "root": "D:\\work\\authority"
            })
            .to_string(),
        ),
        (
            Method::DELETE,
            "/v1/projects/project-authority",
            "authority-project-remove",
            String::new(),
        ),
        (
            Method::POST,
            "/v1/projects/project-authority/tasks",
            "authority-task-create",
            serde_json::json!({
                "id": "task-authority",
                "parentTaskId": null,
                "title": "Authority task"
            })
            .to_string(),
        ),
    ] {
        let response = router
            .clone()
            .oneshot(request(method, uri, Some(&secret), Some(request_id), &body))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{uri}");
    }

    let query = router
        .oneshot(request(
            Method::GET,
            "/v1/projects",
            Some(&secret),
            None,
            "",
        ))
        .await
        .unwrap();
    assert_eq!(query.status(), StatusCode::OK);
    assert_eq!(
        port.authorities(),
        [expected.clone(), expected.clone(), expected]
    );
    assert_eq!(port.calls().last().unwrap(), "project.list");
}

#[tokio::test]
async fn committed_durable_workspace_mutations_are_not_delivered_after_account_changes() {
    let cases = [
        (
            Method::POST,
            "/v1/projects",
            "switch-project-open",
            serde_json::json!({
                "id": "project-switch",
                "name": "Switch",
                "root": "D:\\work\\switch"
            })
            .to_string(),
        ),
        (
            Method::DELETE,
            "/v1/projects/project-switch",
            "switch-project-remove",
            String::new(),
        ),
        (
            Method::POST,
            "/v1/projects/project-switch/tasks",
            "switch-task-create",
            serde_json::json!({
                "id": "task-switch",
                "parentTaskId": null,
                "title": "Switch task"
            })
            .to_string(),
        ),
    ];

    for (method, uri, request_id, body) in cases {
        let (state, secret, port, journal) = state();
        let switched_state = state.clone();
        port.set_after_commit(move || {
            switched_state.replace_snapshot(ProductSnapshot::new(
                2,
                ProductState::Ready,
                AccountSnapshot::active_account("account-b")
                    .with_authority(8, AccountAuthoritySource::Live),
                RuntimeSnapshot::ready(36),
            ));
        });

        let response = build_router(state)
            .oneshot(request(method, uri, Some(&secret), Some(request_id), &body))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT, "{uri}");
        let response = json(response).await;
        assert_eq!(response["code"], "account_changed", "{uri}");
        assert!(response.get("id").is_none(), "{uri}");
        assert_eq!(port.calls().len(), 1, "{uri}");
        let Replay::Events(events) = journal.replay_after(0) else {
            panic!("fresh workspace journal unexpectedly requires resync")
        };
        assert!(events.is_empty(), "{uri}");
    }
}

#[tokio::test]
async fn durable_project_remove_revalidates_twice_without_republishing_event() {
    let (state, secret, port, journal) = state();
    let router = build_router(state);

    for _ in 0..2 {
        let response = router
            .clone()
            .oneshot(request(
                Method::DELETE,
                "/v1/projects/project-1",
                Some(&secret),
                Some("durable-project-remove-request"),
                "",
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(json(response).await, serde_json::json!({}));
    }

    assert_eq!(port.calls().len(), 2);
    assert_eq!(port.calls()[0], port.calls()[1]);
    let Replay::Events(events) = journal.replay_after(0) else {
        panic!("expected event replay");
    };
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind(), "workspace.updated");
}

#[tokio::test]
async fn durable_project_remove_receipt_loss_blocks_cached_success() {
    let port = Arc::new(RemoveReceiptLossPort::default());
    let (state, secret, journal) = state_with_port(port.clone());
    let router = build_router(state);
    let first = router
        .clone()
        .oneshot(request(
            Method::DELETE,
            "/v1/projects/project-1",
            Some(&secret),
            Some("lost-project-remove-receipt"),
            "",
        ))
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::OK);
    assert_eq!(json(first).await, serde_json::json!({}));

    let replay = router
        .oneshot(request(
            Method::DELETE,
            "/v1/projects/project-1",
            Some(&secret),
            Some("lost-project-remove-receipt"),
            "",
        ))
        .await
        .unwrap();
    assert_eq!(replay.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let replay = json(replay).await;
    assert_eq!(replay["code"], "idempotency_state_lost");
    assert_eq!(port.calls.load(Ordering::SeqCst), 2);

    let Replay::Events(events) = journal.replay_after(0) else {
        panic!("expected event replay");
    };
    assert_eq!(events.len(), 1);
}

#[tokio::test]
async fn durable_workspace_cached_replay_revalidates_core_without_republishing_event() {
    let (state, secret, port, journal) = state();
    let router = build_router(state);
    let body = serde_json::json!({
        "id": "project-1",
        "name": "Alpha",
        "root": "D:\\work\\alpha"
    })
    .to_string();

    for _ in 0..2 {
        let response = router
            .clone()
            .oneshot(request(
                Method::POST,
                "/v1/projects",
                Some(&secret),
                Some("durable-project-request"),
                &body,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(json(response).await["id"], "project-1");
    }

    assert_eq!(port.calls().len(), 2);
    assert_eq!(port.calls()[0], port.calls()[1]);
    let Replay::Events(events) = journal.replay_after(0) else {
        panic!("expected event replay");
    };
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind(), "workspace.updated");
}

#[tokio::test]
async fn durable_workspace_receipt_loss_blocks_cached_success() {
    let port = Arc::new(ReceiptLossPort::default());
    let (state, secret, journal) = state_with_port(port.clone());
    let router = build_router(state);
    let body = serde_json::json!({
        "id": "project-1",
        "name": "Alpha",
        "root": "D:\\work\\alpha"
    })
    .to_string();
    let first = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/projects",
            Some(&secret),
            Some("lost-project-receipt"),
            &body,
        ))
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::OK);

    let replay = router
        .oneshot(request(
            Method::POST,
            "/v1/projects",
            Some(&secret),
            Some("lost-project-receipt"),
            &body,
        ))
        .await
        .unwrap();
    assert_eq!(replay.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let replay = json(replay).await;
    assert_eq!(replay["code"], "idempotency_state_lost");
    assert!(replay.get("id").is_none());
    assert_eq!(port.calls.load(Ordering::SeqCst), 2);

    let Replay::Events(events) = journal.replay_after(0) else {
        panic!("expected event replay");
    };
    assert_eq!(events.len(), 1);
}

#[tokio::test]
async fn placement_mutation_replays_once_and_publishes_one_sanitized_event() {
    let (state, secret, port, journal) = state();
    let router = build_router(state);
    let body = serde_json::json!({
        "target": {"type": "task", "projectId": "project-1", "taskId": "task-1"},
        "expectedRevision": 3
    })
    .to_string();

    for _ in 0..2 {
        let response = router
            .clone()
            .oneshot(request(
                Method::POST,
                "/v1/threads/thread-1/placement",
                Some(&secret),
                Some("placement-request-1"),
                &body,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let response = json(response).await;
        assert_eq!(response["threadId"], "thread-1");
        assert_eq!(response["revision"], 4);
        assert_eq!(response["target"]["type"], "task");
    }

    assert_eq!(
        port.calls(),
        ["placement.move:placement-request-1:thread-1:3"]
    );
    let Replay::Events(events) = journal.replay_after(0) else {
        panic!("expected event replay");
    };
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind(), "workspace.updated");
    assert_eq!(
        events[0].payload(),
        &serde_json::json!({"scope": "placement", "threadId": "thread-1"})
    );
    assert_eq!(
        serde_json::to_value(PlacementTargetResource::Task {
            project_id: "project-1".into(),
            task_id: "task-1".into(),
        })
        .unwrap(),
        serde_json::json!({"type": "task", "projectId": "project-1", "taskId": "task-1"})
    );
}

#[tokio::test]
async fn workspace_mutation_request_id_is_scoped_by_account_epoch() {
    let (state, secret, port, _) = state();
    let router = build_router(state.clone());
    let body = serde_json::json!({
        "target": {"type": "temporary"},
        "expectedRevision": 3
    })
    .to_string();
    let first = router
        .clone()
        .oneshot(request(
            Method::POST,
            "/v1/threads/thread-1/placement",
            Some(&secret),
            Some("placement-across-epochs"),
            &body,
        ))
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::OK);

    let next_account = AccountSnapshot::active_account("account-a")
        .with_authority(8, catalyst_local_api::AccountAuthoritySource::Live);
    state.replace_snapshot(ProductSnapshot::new(
        2,
        next_account.product_state(),
        next_account,
        RuntimeSnapshot::ready(36),
    ));
    assert_eq!(state.snapshot().account_epoch(), 8);
    let second = router
        .oneshot(request(
            Method::POST,
            "/v1/threads/thread-1/placement",
            Some(&secret),
            Some("placement-across-epochs"),
            &body,
        ))
        .await
        .unwrap();
    assert_eq!(second.status(), StatusCode::OK);
    assert_eq!(
        port.calls(),
        [
            "placement.move:placement-across-epochs:thread-1:3",
            "placement.move:placement-across-epochs:thread-1:3"
        ]
    );
}

#[tokio::test]
async fn authorization_rejects_a_malformed_workspace_body_before_parsing() {
    let (state, _secret, port, _) = state();
    let response = build_router(state)
        .oneshot(request(
            Method::POST,
            "/v1/threads/thread-1/placement",
            None,
            Some("placement-request-1"),
            "{not-json",
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert!(port.calls().is_empty());
}

#[tokio::test]
async fn project_file_queries_reach_the_existing_command_port() {
    let (state, secret, port, _) = state();
    let router = build_router(state);
    for (uri, expected_call) in [
        (
            "/v1/projects/project-1/files?directory=src&offset=0&limit=20",
            "root.files:project:project-1:src:0:20",
        ),
        (
            "/v1/projects/project-1/file-invalidations",
            "root.invalidations:project:project-1",
        ),
        (
            "/v1/projects/project-1/file-search?q=lib&limit=20",
            "root.search:project:project-1:lib:20",
        ),
    ] {
        let response = router
            .clone()
            .oneshot(request(Method::GET, uri, Some(&secret), None, ""))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{uri}");
        let body = json(response).await;
        assert!(!body.to_string().contains("D:\\"));
        assert!(!body.to_string().contains("canonicalRoot"));
        assert_eq!(port.calls().last().unwrap(), expected_call);
    }
}

#[tokio::test]
async fn neutral_file_root_routes_preserve_typed_authority() {
    let (state, secret, port, _) = state();
    let router = build_router(state);
    for (uri, expected_call, expected_root_key) in [
        (
            "/v1/file-roots/thread/thread-1/files?directory=src&offset=0&limit=20",
            "root.files:thread:thread-1:src:0:20",
            "thread:thread-1",
        ),
        (
            "/v1/file-roots/project/project-1/file-invalidations",
            "root.invalidations:project:project-1",
            "project:project-1",
        ),
        (
            "/v1/file-roots/project/project-1/file-search?q=lib&limit=20",
            "root.search:project:project-1:lib:20",
            "project:project-1",
        ),
        (
            "/v1/file-roots/project/project-1/host-root",
            "root.host:project:project-1",
            "project:project-1",
        ),
    ] {
        let response = router
            .clone()
            .oneshot(request(Method::GET, uri, Some(&secret), None, ""))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{uri}");
        let body = json(response).await;
        let returned_root_key = body["rootKey"]
            .as_str()
            .or_else(|| body["matches"][0]["rootKey"].as_str());
        assert_eq!(returned_root_key, Some(expected_root_key), "{uri}");
        assert_eq!(port.calls().last().unwrap(), expected_call);
    }
}

#[tokio::test]
async fn neutral_file_root_routes_reject_unknown_kinds_and_traversal() {
    let (state, secret, port, _) = state();
    let router = build_router(state);
    for uri in [
        "/v1/file-roots/raw/root/files",
        "/v1/file-roots/thread/thread-1/files?directory=%2E%2E%2Fsecret",
        "/v1/file-roots/thread/thread%5C1/host-root",
    ] {
        let response = router
            .clone()
            .oneshot(request(Method::GET, uri, Some(&secret), None, ""))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{uri}");
    }
    assert!(port.calls().is_empty());
}

#[tokio::test]
async fn project_file_routes_reject_invalid_queries_before_the_command_port() {
    let (state, secret, port, _) = state();
    let router = build_router(state);
    let long_query = "x".repeat(257);
    let uris = [
        "/v1/projects/project-1/files?directory=src&offset=0&limit=0".to_string(),
        "/v1/projects/project-1/files?directory=%2E%2E%2Fsecret&offset=0&limit=20".to_string(),
        "/v1/projects/project%5C1/file-invalidations".to_string(),
        "/v1/projects/project-1/file-search?q=%20&limit=20".to_string(),
        "/v1/projects/project-1/file-search?q=x&limit=201".to_string(),
        format!("/v1/projects/project-1/file-search?q={long_query}&limit=20"),
        "/v1/projects/project-1/file-search?q=lib&limit=20&root=D%3A%5Csecret".to_string(),
    ];

    for uri in uris {
        let response = router
            .clone()
            .oneshot(request(Method::GET, &uri, Some(&secret), None, ""))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{uri}");
        let body = json(response).await;
        assert_eq!(body["code"], "invalid_request");
        assert!(!body.to_string().contains("secret"));
    }
    assert!(port.calls().is_empty());
}

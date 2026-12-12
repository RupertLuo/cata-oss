// Boundary: Local Backend event-projection integration tests; owns only Runtime/Local-API test fixtures.

use std::sync::Arc;
use std::time::Duration;

use catalyst_automation::{
    AutomationDraft, AutomationSchedule, AutomationStore, DefinitionMutationIntent, FailurePolicy,
    OverlapPolicy, ProviderModelRef,
};
use catalyst_codex_runtime_client::{CodexRuntimeSession, RpcConnection, SessionConfig};
use catalyst_core_service::{
    AccountOwnerRegistry, ApiAutomationEventSink, AutomationEventSink, CodexConversationRuntime,
    EventBridge, LocalBackendCommandPort, OwnerScope, ResourceOwnership,
};
use catalyst_local_api::{
    AccountAuthoritySource, AccountLoginRequest, AccountSnapshot, AccountUserResource, ApiCommand,
    ApiCommandPort, ApiCommandResult, ApiState, BootstrapSnapshot, CapabilityToken, EventJournal,
    EventJournalLimits, ExpectedAccountAuthority, ProductSnapshot, ProductState, Replay,
    RequestAuthenticator, RuntimeSnapshot,
};
use catalyst_protocol::{
    AccountAccessState, AccountRoleSnapshot, AccountStatusResponse, AccountUserSnapshot,
    DesktopArchitecture, DesktopPlatform, ProtocolIdentity,
};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};

const AUTOMATION_ACCOUNT: &str = "account-a";

#[test]
fn automation_event_sink_publishes_only_curated_run_metadata() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = AutomationStore::open(dir.path().join("automations.sqlite3")).unwrap();
    let due: chrono::DateTime<chrono::Utc> = "2026-07-11T00:00:00Z".parse().unwrap();
    store
        .create(
            AUTOMATION_ACCOUNT,
            "event-bridge-automation-create",
            1,
            DefinitionMutationIntent::ExecuteOrReplay,
            AutomationDraft {
                name: "Private report".into(),
                workspace: r"D:\secret-workspace".into(),
                prompt: "never publish this prompt".into(),
                model: ProviderModelRef {
                    provider_id: "deepseek".into(),
                    model_id: "deepseek-v4-pro".into(),
                },
                permission_profile_id: ":read-only".into(),
                private_skills: vec!["private-evidence".into()],
                timeout_seconds: 60,
                overlap_policy: OverlapPolicy::Skip,
                max_concurrency: 1,
                failure_policy: FailurePolicy::Stop,
                schedule: AutomationSchedule::Once { at: due },
            },
            0,
        )
        .unwrap();
    let run = store
        .claim_due(
            AUTOMATION_ACCOUNT,
            1_783_728_000_000,
            "core-test",
            60_000,
            1,
        )
        .unwrap()
        .remove(0);
    let token = CapabilityToken::generate().unwrap();
    let journal = EventJournal::new("service-automation", 16);
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-automation", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active(),
            RuntimeSnapshot::ready(36),
        ),
        journal.clone(),
    );

    ApiAutomationEventSink::new(state).publish_run(&run);
    let Replay::Events(mut events) = journal.replay_after(0) else {
        panic!("fresh automation journal unexpectedly requires resync");
    };
    let event = events.remove(0);
    assert_eq!(event.kind(), "automation.run.updated");
    let payload = serde_json::to_string(event.payload()).unwrap();
    assert!(payload.contains(run.id.as_str()));
    assert!(!payload.contains("never publish this prompt"));
    assert!(!payload.contains("secret-workspace"));
    assert!(!payload.contains("private-evidence"));
    assert!(!payload.contains("lease"));
}

type Lines = tokio::io::Lines<BufReader<tokio::io::ReadHalf<DuplexStream>>>;
type Writer = tokio::io::WriteHalf<DuplexStream>;

async fn read(lines: &mut Lines) -> Value {
    serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap()
}

async fn respond(writer: &mut Writer, id: &Value, result: Value) {
    writer
        .write_all(format!("{}\n", json!({"id": id, "result": result})).as_bytes())
        .await
        .unwrap();
}

async fn initialized_runtime() -> (CodexConversationRuntime, Writer, Lines) {
    let identity = ProtocolIdentity::pinned();
    let (client_io, server_io) = tokio::io::duplex(128 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (client, events) = RpcConnection::from_io(client_read, client_write);
    let task = tokio::spawn(CodexRuntimeSession::initialize(
        client,
        SessionConfig::new(
            "0.1.0",
            DesktopPlatform::Windows,
            DesktopArchitecture::X64,
            vec!["nativeCodexThreads".to_string()],
        ),
    ));
    let mut lines = BufReader::new(server_read).lines();
    let initialize = read(&mut lines).await;
    respond(
        &mut server_write,
        &initialize["id"],
        json!({"userAgent": "test"}),
    )
    .await;
    let _initialized = read(&mut lines).await;
    let handshake = read(&mut lines).await;
    respond(
        &mut server_write,
        &handshake["id"],
        json!({
            "appServerVersion": identity.catalyst_package_version,
            "codexRevision": identity.codex_revision,
            "minimumProtocolVersion": identity.private_protocol_version,
            "maximumProtocolVersion": identity.private_protocol_version,
            "capabilities": ["nativeCodexThreads", "catalystPrivateRpc"],
            "schemaDigest": identity.schema_digest
        }),
    )
    .await;
    (
        CodexConversationRuntime::new(task.await.unwrap().unwrap(), events),
        server_write,
        lines,
    )
}

fn thread(id: &str) -> Value {
    json!({
        "id": id, "preview": "hello", "ephemeral": false,
        "modelProvider": "deepseek", "cwd": "D:\\workspace", "turns": []
    })
}

fn active_account_snapshot(id: &str, email: &str, name: &str) -> AccountSnapshot {
    AccountSnapshot::active_user(
        AccountUserResource {
            id: id.into(),
            email: email.into(),
            name: name.into(),
            role: "user".into(),
        },
        Vec::new(),
    )
    .with_authority(0, AccountAuthoritySource::Live)
}

#[tokio::test]
async fn bridge_keeps_internal_threads_out_of_product_events() {
    let (runtime, mut writer, _lines) = initialized_runtime().await;
    let token = CapabilityToken::generate().unwrap();
    let journal = EventJournal::new("service-hidden-ppt-compiler", 32);
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-hidden-ppt-compiler", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active(),
            RuntimeSnapshot::ready(36),
        ),
        journal.clone(),
    );
    let mut events = journal.subscribe();
    let _bridge = EventBridge::spawn(runtime, state);

    for message in [
        json!({"method": "thread/started", "params": {"thread": {
            "id": "thread-template-compile", "preview": "", "ephemeral": true,
            "modelProvider": "catalyst", "cwd": "D:\\template-compile",
            "threadSource": "catalyst:internal:template-compile", "turns": []
        }}}),
        json!({"method": "turn/started", "params": {
            "threadId": "thread-template-compile",
            "turn": {"id": "turn-template-compile", "status": "inProgress", "error": null, "items": []}
        }}),
        json!({"method": "thread/name/updated", "params": {
            "threadId": "thread-template-compile", "threadName": "internal compiler"
        }}),
        json!({"method": "thread/archived", "params": {
            "threadId": "thread-template-compile"
        }}),
    ] {
        writer
            .write_all(format!("{message}\n").as_bytes())
            .await
            .unwrap();
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(100), events.recv())
            .await
            .is_err(),
        "an internal thread must not create a user-visible event"
    );

    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "thread/started", "params": {"thread": thread("visible-thread")}})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let visible = tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(visible.kind(), "thread.updated");
    assert_eq!(visible.payload()["id"], "visible-thread");
}

#[tokio::test]
async fn bridge_never_publishes_a_foreign_account_thread() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let owner_a = registry.resolve_or_create_owner("account-a", 1).unwrap();
    let owner_b = registry.resolve_or_create_owner("account-b", 1).unwrap();
    for (thread_id, owner) in [("thread-a", owner_a.clone()), ("thread-b", owner_b)] {
        registry
            .bind_new_resource(
                &ResourceOwnership::new(
                    "runtime_thread",
                    thread_id,
                    OwnerScope::account(owner),
                    1,
                    1,
                )
                .unwrap(),
            )
            .unwrap();
    }
    let (runtime, mut writer, _lines) = initialized_runtime().await;
    let port = Arc::new(
        LocalBackendCommandPort::new(
            runtime.clone(),
            AccountStatusResponse {
                authenticated: true,
                code: None,
                user: Some(AccountUserSnapshot {
                    id: "account-a".to_string(),
                    email: "fixture@example.invalid".to_string(),
                    name: "Fixture".to_string(),
                    role: AccountRoleSnapshot::User,
                }),
                device_id: Some("device-a".to_string()),
                access: Some(AccountAccessState::Active),
                capabilities: Vec::new(),
            },
        )
        .with_account_owner_registry(registry, Some(owner_a)),
    );
    let token = CapabilityToken::generate().unwrap();
    let journal = EventJournal::new("service-owner-events", 32);
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-owner-events", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            active_account_snapshot("account-a", "fixture@example.invalid", "Fixture"),
            RuntimeSnapshot::ready(36),
        ),
        journal.clone(),
    );
    let mut events = journal.subscribe();
    let _bridge = EventBridge::spawn_with_owner_guard(runtime, state, port);

    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "thread/started", "params": {"thread": thread("thread-b")}})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(100), events.recv())
            .await
            .is_err(),
        "a foreign account thread event must stay invisible"
    );

    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "thread/started", "params": {"thread": thread("thread-a")}})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.kind(), "thread.updated");
    assert_eq!(event.payload()["id"], "thread-a");
}

#[tokio::test]
async fn bridge_waits_for_an_owner_scoped_command_without_recording_a_gap() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let owner_a = registry.resolve_or_create_owner("account-a", 1).unwrap();
    for (kind, resource_id) in [
        ("runtime_project", "project-a"),
        ("runtime_thread", "thread-a"),
    ] {
        registry
            .bind_new_resource(
                &ResourceOwnership::new(
                    kind,
                    resource_id,
                    OwnerScope::account(owner_a.clone()),
                    1,
                    1,
                )
                .unwrap(),
            )
            .unwrap();
    }
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = Arc::new(
        LocalBackendCommandPort::new(
            runtime.clone(),
            AccountStatusResponse {
                authenticated: true,
                code: None,
                user: Some(AccountUserSnapshot {
                    id: "account-a".into(),
                    email: "a@example.invalid".into(),
                    name: "A".into(),
                    role: AccountRoleSnapshot::User,
                }),
                device_id: Some("device-a".into()),
                access: Some(AccountAccessState::Active),
                capabilities: Vec::new(),
            },
        )
        .with_account_owner_registry(registry, Some(owner_a)),
    );
    let token = CapabilityToken::generate().unwrap();
    let journal = EventJournal::new("service-owner-command-events", 512);
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-owner-command-events", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            active_account_snapshot("account-a", "a@example.invalid", "A"),
            RuntimeSnapshot::ready(36),
        ),
        journal.clone(),
    );
    let mut events = journal.subscribe();
    let _bridge = EventBridge::spawn_with_owner_guard(runtime, state, Arc::clone(&port));

    let read_thread = tokio::spawn({
        let port = Arc::clone(&port);
        async move {
            port.execute_for_account_authority(
                ApiCommand::ThreadRead {
                    thread_id: "thread-a".into(),
                },
                ExpectedAccountAuthority::new("account-a", 0, AccountAuthoritySource::Live)
                    .unwrap(),
            )
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/read");
    for _ in 0..300 {
        writer
            .write_all(
                format!(
                    "{}\n",
                    json!({"method": "turn/workspaceUpdated", "params": {
                        "threadId": "thread-a", "projectId": "project-a"
                    }})
                )
                .as_bytes(),
            )
            .await
            .unwrap();
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(100), events.recv())
            .await
            .is_err(),
        "the event must wait while the owner-scoped command holds the authority gate"
    );

    respond(
        &mut writer,
        &request["id"],
        json!({"thread": thread("thread-a")}),
    )
    .await;
    assert!(matches!(
        read_thread.await.unwrap().unwrap(),
        ApiCommandResult::Thread(_)
    ));
    for _ in 0..300 {
        let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.kind(), "turn/workspaceUpdated");
        assert_eq!(event.payload()["projectId"], "project-a");
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(100), events.recv())
            .await
            .is_err(),
        "a normal owner-scoped command must not create a publication gap"
    );
}

#[tokio::test]
async fn bridge_blocks_new_owner_events_until_account_transition_completes() {
    let directory = tempfile::tempdir().unwrap();
    let registry =
        Arc::new(AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap());
    let owner_a = registry.resolve_or_create_owner("account-a", 1).unwrap();
    let owner_b = registry.resolve_or_create_owner("account-b", 1).unwrap();
    for (kind, resource_id, owner) in [
        ("runtime_project", "project-a", owner_a.clone()),
        ("runtime_thread", "thread-a", owner_a.clone()),
        ("runtime_project", "project-b", owner_b.clone()),
        ("runtime_thread", "thread-b", owner_b),
    ] {
        registry
            .bind_new_resource(
                &ResourceOwnership::new(kind, resource_id, OwnerScope::account(owner), 1, 1)
                    .unwrap(),
            )
            .unwrap();
    }
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = Arc::new(LocalBackendCommandPort::new(
        runtime.clone(),
        AccountStatusResponse {
            authenticated: true,
            code: None,
            user: Some(AccountUserSnapshot {
                id: "account-a".into(),
                email: "a@example.invalid".into(),
                name: "A".into(),
                role: AccountRoleSnapshot::User,
            }),
            device_id: Some("device-a".into()),
            access: Some(AccountAccessState::Active),
            capabilities: Vec::new(),
        },
    ));
    let initialize_owner_registry = tokio::spawn({
        let port = Arc::clone(&port);
        async move { port.initialize_account_owner_registry(registry).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [], "nextCursor": null}),
    )
    .await;
    initialize_owner_registry.await.unwrap().unwrap();
    let token = CapabilityToken::generate().unwrap();
    let journal = EventJournal::new("service-workspace-owner-events", 32);
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-workspace-owner-events", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            active_account_snapshot("account-a", "a@example.invalid", "A"),
            RuntimeSnapshot::ready(36),
        ),
        journal.clone(),
    );
    let mut events = journal.subscribe();
    let _bridge = EventBridge::spawn_with_owner_guard(runtime, state.clone(), Arc::clone(&port));

    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "turn/workspaceUpdated", "params": {
                    "threadId": "thread-a", "projectId": "project-a"
                }})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.kind(), "turn/workspaceUpdated");

    let login: AccountLoginRequest = serde_json::from_value(json!({
        "email": "b@example.invalid", "password": "not-logged"
    }))
    .unwrap();
    let login = tokio::spawn({
        let port = Arc::clone(&port);
        async move { port.execute(ApiCommand::AccountLogin(login)).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/login");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "authenticated": true,
            "user": {"id": "account-b", "email": "b@example.invalid", "name": "B", "role": "user"},
            "deviceId": "device-b", "access": "active", "capabilities": []
        }),
    )
    .await;

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/list");
    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "turn/workspaceUpdated", "params": {
                    "threadId": "thread-b", "projectId": "project-b"
                }})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(100), events.recv())
            .await
            .is_err(),
        "an account B event must not reach account A's journal during transition"
    );
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [], "nextCursor": null}),
    )
    .await;
    let ApiCommandResult::AccountCommand(outcome) = login.await.unwrap().unwrap() else {
        panic!("expected account command outcome")
    };
    assert!(
        tokio::time::timeout(Duration::from_millis(100), events.recv())
            .await
            .is_err(),
        "the gap must not publish while command port B and Local API A disagree"
    );
    state.replace_snapshot(ProductSnapshot::new(
        2,
        ProductState::Ready,
        outcome.account().clone(),
        RuntimeSnapshot::ready(36),
    ));
    let resync = tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(resync.kind(), "runtime.resyncRequired");
    assert_eq!(resync.payload()["reason"], "event_publication_gap");

    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "turn/workspaceUpdated", "params": {
                    "threadId": "thread-a", "projectId": "project-a"
                }})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(100), events.recv())
            .await
            .is_err(),
        "an account A workspace event queued after epoch B must remain hidden"
    );
    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "turn/workspaceUpdated", "params": {
                    "threadId": "thread-b", "projectId": "project-b"
                }})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.payload()["projectId"], "project-b");
}

#[tokio::test]
async fn bridge_resyncs_once_after_a_same_account_transition_gap() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let account = AccountStatusResponse {
        authenticated: true,
        code: None,
        user: Some(AccountUserSnapshot {
            id: "account-a".into(),
            email: "a@example.invalid".into(),
            name: "A".into(),
            role: AccountRoleSnapshot::User,
        }),
        device_id: Some("device-a".into()),
        access: Some(AccountAccessState::Active),
        capabilities: Vec::new(),
    };
    let port = Arc::new(LocalBackendCommandPort::new(runtime.clone(), account));
    let token = CapabilityToken::generate().unwrap();
    let journal = EventJournal::new("service-same-account-events", 32);
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-same-account-events", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            active_account_snapshot("account-a", "a@example.invalid", "A"),
            RuntimeSnapshot::ready(36),
        ),
        journal.clone(),
    );
    let mut events = journal.subscribe();
    let _bridge = EventBridge::spawn_with_owner_guard(runtime, state, Arc::clone(&port));

    let login: AccountLoginRequest = serde_json::from_value(json!({
        "email": "a@example.invalid", "password": "not-logged"
    }))
    .unwrap();
    let login = tokio::spawn({
        let port = Arc::clone(&port);
        async move { port.execute(ApiCommand::AccountLogin(login)).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/login");
    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "turn/workspaceUpdated", "params": {
                    "threadId": "thread-a", "projectId": "project-a"
                }})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(100), events.recv())
            .await
            .is_err(),
        "an update received under the transition gate must not publish"
    );
    respond(
        &mut writer,
        &request["id"],
        json!({
            "authenticated": true,
            "user": {"id": "account-a", "email": "a@example.invalid", "name": "A", "role": "user"},
            "deviceId": "device-a", "access": "active", "capabilities": []
        }),
    )
    .await;
    assert!(matches!(
        login.await.unwrap().unwrap(),
        ApiCommandResult::AccountCommand(_)
    ));

    let resync = tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(resync.kind(), "runtime.resyncRequired");
    assert_eq!(resync.payload()["reason"], "event_publication_gap");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), events.recv())
            .await
            .is_err(),
        "one transition gap must publish exactly one resync"
    );

    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "turn/workspaceUpdated", "params": {
                    "threadId": "thread-a", "projectId": "project-a"
                }})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.kind(), "turn/workspaceUpdated");
}

#[tokio::test]
async fn oversized_raw_chat_resyncs_after_authoritative_projection_apply() {
    let (runtime, mut writer, _lines) = initialized_runtime().await;
    let token = CapabilityToken::generate().unwrap();
    let journal = EventJournal::with_limits(
        "service-oversized-chat",
        32,
        EventJournalLimits::new(2048, 64 * 1024),
    );
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-oversized-chat", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active(),
            RuntimeSnapshot::ready(36),
        ),
        journal.clone(),
    );
    let mut events = journal.subscribe();
    let _bridge = EventBridge::spawn(runtime.clone(), state);

    for (message, expected_kind) in [
        (
            json!({"method": "thread/started", "params": {"thread": thread("thread-1")}}),
            "thread.updated",
        ),
        (
            json!({"method": "turn/started", "params": {
                "threadId": "thread-1",
                "turn": {"id": "turn-1", "status": "inProgress", "error": null, "items": []}
            }}),
            "turn/started",
        ),
        (
            json!({"method": "item/started", "params": {
                "threadId": "thread-1", "turnId": "turn-1", "startedAtMs": 1,
                "item": {"type": "reasoning", "id": "reasoning-1", "summary": [], "content": []}
            }}),
            "item/started",
        ),
    ] {
        writer
            .write_all(format!("{message}\n").as_bytes())
            .await
            .unwrap();
        let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.kind(), expected_kind);
    }

    let delta = "x".repeat(8 * 1024);
    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "item/reasoning/summaryTextDelta", "params": {
                    "threadId": "thread-1", "turnId": "turn-1", "itemId": "reasoning-1",
                    "delta": delta.clone(), "summaryIndex": 0
                }})
            )
            .as_bytes(),
        )
        .await
        .unwrap();

    let marker = tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(marker.kind(), "runtime.resyncRequired");
    assert_eq!(marker.payload()["reason"], "event_too_large");
    assert_eq!(
        runtime.snapshot("thread-1").unwrap().turns[0].items[0].reasoning_summary,
        vec![delta],
        "resync hydrate must already include the dropped raw event"
    );
}

#[tokio::test]
async fn terminal_thread_update_publishes_only_identity_with_envelope_revision() {
    let (runtime, mut writer, _lines) = initialized_runtime().await;
    let token = CapabilityToken::generate().unwrap();
    let journal = EventJournal::new("service-terminal-identity", 32);
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-terminal-identity", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active(),
            RuntimeSnapshot::ready(36),
        ),
        journal.clone(),
    );
    let mut events = journal.subscribe();
    let _bridge = EventBridge::spawn(runtime, state);

    for (message, expected_kind) in [
        (
            json!({"method": "thread/started", "params": {"thread": thread("thread-1")}}),
            "thread.updated",
        ),
        (
            json!({"method": "turn/started", "params": {
                "threadId": "thread-1",
                "turn": {"id": "turn-1", "status": "inProgress", "error": null, "items": []}
            }}),
            "turn/started",
        ),
    ] {
        writer
            .write_all(format!("{message}\n").as_bytes())
            .await
            .unwrap();
        let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.kind(), expected_kind);
    }

    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "turn/completed", "params": {
                    "threadId": "thread-1",
                    "turn": {"id": "turn-1", "status": "completed", "error": null, "items": []}
                }})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let terminal_raw = tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(terminal_raw.kind(), "turn/completed");
    let terminal_checkpoint = tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(terminal_checkpoint.kind(), "thread.updated");
    assert_eq!(
        terminal_checkpoint.payload(),
        &json!({"threadId": "thread-1", "turnId": "turn-1"})
    );
    assert!(terminal_checkpoint.revision() > terminal_raw.revision());
}

#[tokio::test]
async fn bridge_publishes_stable_thread_interaction_and_state_events() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let token = CapabilityToken::generate().unwrap();
    let journal = EventJournal::new("service-1", 512);
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-1", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active(),
            RuntimeSnapshot::ready(36),
        ),
        journal.clone(),
    );
    let mut events = journal.subscribe();
    let _bridge = EventBridge::spawn(runtime.clone(), state);

    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "thread/started", "params": {"thread": thread("thread-1")}})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.sequence(), 1);
    assert_eq!(event.revision(), 2);
    assert_eq!(event.kind(), "thread.updated");
    assert_eq!(event.payload()["id"], "thread-1");

    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "thread/settings/updated", "params": {
                    "threadId": "thread-1",
                    "threadSettings": {
                        "cwd": "D:\\workspace",
                        "approvalPolicy": "on-request",
                        "approvalsReviewer": "user",
                        "sandboxPolicy": {"type": "readOnly"},
                        "activePermissionProfile": null,
                        "model": "deepseek/deepseek-v4-pro",
                        "modelProvider": "catalyst",
                        "serviceTier": null,
                        "effort": "high",
                        "summary": "auto",
                        "collaborationMode": {"mode": "default", "settings": {}},
                        "multiAgentMode": "explicitRequestOnly",
                        "personality": null
                    }
                }})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let settings_event = tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(settings_event.kind(), "thread.updated");
    assert_eq!(
        settings_event.payload()["model"],
        "deepseek/deepseek-v4-pro"
    );
    assert_eq!(settings_event.payload()["modelProvider"], "catalyst");

    for (method, kind) in [
        ("thread/archived", "thread.archived"),
        ("thread/unarchived", "thread.unarchived"),
    ] {
        writer
            .write_all(
                format!(
                    "{}\n",
                    json!({"method": method, "params": {"threadId": "thread-1"}})
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.kind(), kind);
        assert_eq!(event.payload(), &json!({"threadId": "thread-1"}));
    }

    writer
        .write_all(
            format!(
                "{}\n{}\n",
                json!({"method": "thread/name/updated", "params": {
                    "threadId": "thread-1", "threadName": "Research"
                }}),
                json!({"method": "thread/archived", "params": {"threadId": "thread-1"}}),
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    loop {
        let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        if event.kind() == "thread.archived" {
            break;
        }
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(50), events.recv())
            .await
            .is_err(),
        "archive must discard pending thread.updated snapshots"
    );
    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "thread/unarchived", "params": {"threadId": "thread-1"}})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.kind(), "thread.unarchived");

    let compact = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.compact_thread("thread-1").await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/compact/start");
    respond(&mut writer, &request["id"], json!({})).await;
    compact.await.unwrap().unwrap();
    let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.kind(), "thread.compactionChanged");
    assert_eq!(
        event.payload(),
        &json!({"threadId": "thread-1", "compacting": true})
    );

    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "thread/compacted", "params": {
                    "threadId": "thread-1", "turnId": "turn-compact"
                }})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.kind(), "thread.compactionChanged");
    assert_eq!(
        event.payload(),
        &json!({"threadId": "thread-1", "compacting": false})
    );

    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "thread/tokenUsage/updated", "params": {
                    "threadId": "thread-1", "turnId": "turn-1",
                    "tokenUsage": {
                        "total": {
                            "totalTokens": 120000, "inputTokens": 100000,
                            "cachedInputTokens": 30000, "outputTokens": 20000,
                            "reasoningOutputTokens": 5000
                        },
                        "last": {
                            "totalTokens": 90000, "inputTokens": 70000,
                            "cachedInputTokens": 20000, "outputTokens": 20000,
                            "reasoningOutputTokens": 5000
                        },
                        "modelContextWindow": 128000
                    }
                }})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.kind(), "thread.contextUsageUpdated");
    assert_eq!(
        event.payload(),
        &json!({
            "threadId": "thread-1",
            "usage": {
                "activeContextTokens": 90000,
                "autoCompactScopeTokens": 90000,
                "autoCompactScopeLimit": 115200,
                "fullContextWindowLimit": 128000,
                "tokensUntilCompaction": 25200
            }
        })
    );

    for message in [
        json!({"method": "turn/started", "params": {
            "threadId": "thread-1",
            "turn": {"id": "turn-1", "status": "inProgress", "error": null, "items": []}
        }}),
        json!({"method": "item/started", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "startedAtMs": 1,
            "item": {"type": "reasoning", "id": "reasoning-1", "summary": [], "content": []}
        }}),
        json!({"method": "item/reasoning/summaryTextDelta", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "reasoning-1",
            "delta": "unfiltered summary", "summaryIndex": 0
        }}),
        json!({"method": "item/reasoning/textDelta", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "reasoning-1",
            "delta": "unfiltered detail", "contentIndex": 0
        }}),
    ] {
        writer
            .write_all(format!("{message}\n").as_bytes())
            .await
            .unwrap();
    }
    // S5: chat notifications are forwarded verbatim (kind == the app-server method, payload == the raw
    // params), never coalesced into a full-thread `thread.updated` snapshot. The frontend folds them.
    let mut reasoning_revision = 0;
    for kind in [
        "turn/started",
        "item/started",
        "item/reasoning/summaryTextDelta",
        "item/reasoning/textDelta",
    ] {
        let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.kind(), kind);
        assert_eq!(event.payload()["threadId"], "thread-1");
        assert!(
            event.payload().get("turns").is_none(),
            "chat forward must carry only the increment, never a full snapshot"
        );
        reasoning_revision = event.revision();
    }

    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "item/agentMessage/delta", "params": {
                    "threadId": "thread-1", "turnId": "turn-1", "itemId": "reasoning-1",
                    "delta": "wrong item kind"
                }})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let resync_event = loop {
        let candidate = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        if candidate.kind() == "runtime.resyncRequired" {
            break candidate;
        }
    };
    assert_eq!(resync_event.kind(), "runtime.resyncRequired");
    assert_eq!(resync_event.payload()["reason"], "projection_gap");
    assert_eq!(resync_event.payload()["threadId"], "thread-1");

    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "item/reasoning/summaryTextDelta", "params": {
                    "threadId": "thread-1", "turnId": "turn-1", "itemId": "reasoning-1",
                    "delta": " continues", "summaryIndex": 0
                }})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let continued_event = loop {
        let candidate = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        if candidate.kind() == "item/reasoning/summaryTextDelta" {
            break candidate;
        }
    };
    assert_eq!(continued_event.payload()["delta"], " continues");
    assert!(continued_event.payload().get("turns").is_none());

    for _ in 0..200 {
        writer
            .write_all(
                format!(
                    "{}\n",
                    json!({"method": "item/reasoning/summaryTextDelta", "params": {
                        "threadId": "thread-1", "turnId": "turn-1", "itemId": "reasoning-1",
                        "delta": "x", "summaryIndex": 0
                    }})
                )
                .as_bytes(),
            )
            .await
            .unwrap();
    }
    // Each streaming delta is forwarded one-for-one as a tiny increment event — no full-thread
    // snapshot is re-serialized per delta (the S5 win over the old coalesced-snapshot pipeline).
    let mut forwarded_deltas = 0;
    let mut published_burst_snapshots = 0;
    while forwarded_deltas < 200 {
        let candidate = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        match candidate.kind() {
            "item/reasoning/summaryTextDelta" => {
                assert!(candidate.payload().get("turns").is_none());
                forwarded_deltas += 1;
            }
            "thread.updated" => published_burst_snapshots += 1,
            _ => {}
        }
    }
    assert_eq!(
        published_burst_snapshots, 0,
        "chat streaming must not publish full-thread snapshots under S5"
    );

    writer
        .write_all(
            format!(
                "{}\n",
                json!({"id": "approval-1", "method": "item/commandExecution/requestApproval", "params": {
                    "threadId": "thread-1", "turnId": "turn-1", "itemId": "command-1",
                    "startedAtMs": 1, "command": "cargo test", "cwd": "D:\\workspace"
                }})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let event = loop {
        let candidate = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        if candidate.kind() == "interaction.updated" {
            break candidate;
        }
    };
    assert!(event.revision() > reasoning_revision);
    assert_eq!(event.kind(), "interaction.updated");
    assert_eq!(event.payload()["data"][0]["kind"], "commandApproval");
    assert!(event.payload()["data"][0].get("rpcId").is_none());

    writer.shutdown().await.unwrap();
    let mut state_event = None;
    while state_event.is_none() {
        let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        if event.kind() == "runtime.stateChanged" {
            state_event = Some(event);
        }
    }
    let event = state_event.unwrap();
    assert_eq!(event.payload()["state"], "degraded");
}

#[tokio::test]
async fn bridge_publishes_one_authoritative_account_usage_snapshot() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let token = CapabilityToken::generate().unwrap();
    let journal = EventJournal::new("service-1", 32);
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-1", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active(),
            RuntimeSnapshot::ready(36),
        ),
        journal.clone(),
    );
    let mut events = journal.subscribe();
    let _bridge = EventBridge::spawn(runtime, state);

    writer
        .write_all(
            format!(
                "{}\n",
                json!({"method": "account/rateLimits/updated", "params": {
                    "rateLimits": {
                        "limitId": null, "limitName": null,
                        "primary": {"usedPercent": 75.0, "windowDurationMins": null, "resetsAt": null},
                        "secondary": null, "credits": null, "individualLimit": null,
                        "planType": null, "rateLimitReachedType": null
                    }
                }})
            )
            .as_bytes(),
        )
        .await
        .unwrap();

    for _ in 0..2 {
        let request = read(&mut lines).await;
        let result = match request["method"].as_str().unwrap() {
            "account/rateLimits/read" => json!({
                "rateLimits": {
                    "limitId": "codex", "limitName": "Codex",
                    "primary": {"usedPercent": 0.0, "windowDurationMins": 300, "resetsAt": 1783651200},
                    "secondary": null, "credits": null, "individualLimit": null,
                    "planType": null, "rateLimitReachedType": null
                },
                "rateLimitsByLimitId": null, "rateLimitResetCredits": null
            }),
            "account/usage/read" => json!({
                "summary": {"lifetimeTokens": 0, "peakDailyTokens": null, "longestRunningTurnSec": null, "currentStreakDays": null, "longestStreakDays": null},
                "dailyUsageBuckets": null
            }),
            method => panic!("unexpected method {method}"),
        };
        respond(&mut writer, &request["id"], result).await;
    }
    let quota = read(&mut lines).await;
    assert_eq!(quota["method"], "catalyst/account/quota");
    respond(
        &mut writer,
        &quota["id"],
        json!({
            "status": "available",
            "remainingPoints": 6820.0,
            "grantedPoints": 10000.0,
            "resetsAt": 1787587200000_i64
        }),
    )
    .await;

    let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.kind(), "account.usageUpdated");
    assert_eq!(event.payload()["accountEpoch"], 0);
    assert_eq!(
        event.payload()["usage"]["rateLimits"]["primary"]["usedPercent"],
        0.0
    );
    assert_eq!(event.payload()["usage"]["tokenUsage"]["lifetimeTokens"], 0);
    assert_eq!(
        event.payload()["usage"]["points"]["remainingPoints"],
        6820.0
    );
}

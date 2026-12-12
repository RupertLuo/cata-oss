use std::time::Duration;

use catalyst_codex_runtime_client::{CodexRuntimeSession, RpcConnection, SessionConfig};
use catalyst_core_service::{
    AccountOwnerRegistry, CodexConversationRuntime, ConversationWorkspaceStore,
    LocalBackendCommandPort, OwnerScope, ResourceOwnership, ThreadWorkspaceRootKind,
};
use catalyst_local_api::{
    AccountAuthoritySource, AccountLoginRequest, ApiCommand, ApiCommandPort, ApiCommandResult,
    ExpectedAccountAuthority, FileEntryKindResource, FileRootTargetResource, PlacementMoveRequest,
    PlacementTargetResource, TaskArchiveRequest, TaskCreateRequest, ThreadStartRequest,
};
use catalyst_protocol::{
    AccountAccessState, AccountRoleSnapshot, AccountStatusResponse, AccountUserSnapshot,
    DesktopArchitecture, DesktopPlatform, ProtocolIdentity,
};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};

type Lines = tokio::io::Lines<BufReader<tokio::io::ReadHalf<DuplexStream>>>;
type Writer = tokio::io::WriteHalf<DuplexStream>;

#[tokio::test]
async fn legacy_workspace_recovery_restores_receipt_owner_projects_groups_and_placement() {
    let directory = tempfile::tempdir().unwrap();
    let registry_path = directory.path().join("owners.sqlite3");
    let registry = std::sync::Arc::new(AccountOwnerRegistry::open(&registry_path).unwrap());
    let owner_a = registry.resolve_or_create_owner("account-a", 1).unwrap();
    let owner_b = registry.resolve_or_create_owner("account-b", 1).unwrap();
    registry
        .bind_new_resource(
            &ResourceOwnership::new(
                "runtime_thread",
                "thread-1",
                OwnerScope::account(owner_a.clone()),
                1,
                1,
            )
            .unwrap(),
        )
        .unwrap();
    registry
        .bind_new_resource(
            &ResourceOwnership::new(
                "runtime_project",
                "foreign",
                OwnerScope::account(owner_b.clone()),
                1,
                1,
            )
            .unwrap(),
        )
        .unwrap();
    registry
        .bind_new_resource(
            &ResourceOwnership::new(
                "runtime_task",
                "foreign-group",
                OwnerScope::account(owner_b.clone()),
                1,
                1,
            )
            .unwrap(),
        )
        .unwrap();
    // Synthetic upgrade state: chat was claimed but its project/group were omitted.
    rusqlite::Connection::open(&registry_path)
        .unwrap()
        .execute(
            "INSERT INTO legacy_claim_receipts VALUES ('unowned-legacy-v1', ?1, ?2, 1, 1, 100)",
            rusqlite::params![owner_a.account_id(), owner_a.owner_namespace_id()],
        )
        .unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let mut modern = project_with("modern-unowned", "Modern");
    modern["createdAt"] = json!(200);
    let projects = json!({"projects": [project(), project_with("foreign", "Foreign"), project_with("conflicted", "Conflicted"), modern]});
    let requests = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let observed = requests.clone();
    let responder = tokio::spawn(async move {
        let mut first_group_read = true;
        while let Ok(Some(line)) = lines.next_line().await {
            let request: Value = serde_json::from_str(&line).unwrap();
            let method = request["method"].as_str().unwrap();
            observed.lock().unwrap().push(method.to_string());
            let response = match method {
                "catalyst/project/list" => projects.clone(),
                "catalyst/task/list" => {
                    if request["params"]["projectId"] == "conflicted" {
                        json!({"tasks": [task_with("foreign-group", "conflicted")]})
                    } else {
                        assert_eq!(request["params"]["projectId"], "project-1");
                        if std::mem::take(&mut first_group_read) {
                            json!({"tasks": [task_with("task-1", "wrong-project")]})
                        } else {
                            json!({"tasks": [task()]})
                        }
                    }
                }
                "catalyst/placement/read" => json!({"placement": placement()}),
                other => panic!("unexpected RPC {other}"),
            };
            respond(&mut writer, &request["id"], response).await;
        }
    });
    // Foreign account cannot use the receipt, including before the actual owner returns.
    let foreign_port =
        LocalBackendCommandPort::new(runtime.clone(), identified_account("account-b", "device-b"))
            .with_account_owner_registry(registry.clone(), Some(owner_b));
    let ApiCommandResult::Projects(foreign_projects) =
        foreign_port.execute(ApiCommand::ProjectList).await.unwrap()
    else {
        panic!()
    };
    assert_eq!(
        foreign_projects
            .iter()
            .map(|p| p.id.as_str())
            .collect::<Vec<_>>(),
        vec!["foreign"]
    );
    assert!(
        registry
            .lookup("runtime_project", "project-1")
            .unwrap()
            .is_none()
    );
    assert_eq!(*requests.lock().unwrap(), vec!["catalyst/project/list"]);
    let port =
        LocalBackendCommandPort::new(runtime.clone(), identified_account("account-a", "device-a"))
            .with_account_owner_registry(registry.clone(), Some(owner_a.clone()));
    assert_eq!(
        port.execute(ApiCommand::ProjectList)
            .await
            .unwrap_err()
            .code,
        "runtime_response_invalid"
    );
    assert!(
        registry
            .lookup("runtime_project", "project-1")
            .unwrap()
            .is_none()
    );
    assert!(registry.lookup("runtime_task", "task-1").unwrap().is_none());
    for _restart in 0..2 {
        let port = if _restart == 0 {
            port.clone()
        } else {
            LocalBackendCommandPort::new(
                runtime.clone(),
                identified_account("account-a", "device-a"),
            )
            .with_account_owner_registry(registry.clone(), Some(owner_a.clone()))
        };
        // Opening the old conversation before the sidebar hydrates must also repair ownership.
        let result = port
            .execute(ApiCommand::PlacementRead {
                thread_id: "thread-1".into(),
            })
            .await
            .unwrap();
        assert!(matches!(result, ApiCommandResult::Placement(_)));
        let ApiCommandResult::Projects(visible) =
            port.execute(ApiCommand::ProjectList).await.unwrap()
        else {
            panic!()
        };
        assert_eq!(
            visible.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            vec!["project-1"]
        );
        let ApiCommandResult::Tasks(groups) = port
            .execute(ApiCommand::TaskList {
                project_id: "project-1".into(),
            })
            .await
            .unwrap()
        else {
            panic!()
        };
        assert_eq!(
            groups.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            vec!["task-1"]
        );
        assert!(
            registry
                .lookup("runtime_project", "modern-unowned")
                .unwrap()
                .is_none()
        );
        assert!(
            registry
                .lookup("runtime_project", "conflicted")
                .unwrap()
                .is_none()
        );
        let count: i64 = rusqlite::Connection::open(&registry_path)
            .unwrap()
            .query_row(
                "SELECT resource_count FROM legacy_claim_receipts",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            count, 3,
            "restart must not duplicate owner bindings or receipt counts"
        );
    }
    assert_eq!(
        foreign_port
            .execute(ApiCommand::TaskList {
                project_id: "project-1".into()
            })
            .await
            .unwrap_err()
            .code,
        "project_not_found"
    );
    responder.abort();
    let _ = responder.await;
}

fn test_project_root() -> &'static str {
    if cfg!(windows) {
        "D:\\work\\alpha"
    } else {
        "/tmp/work/alpha"
    }
}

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
    let (client_io, server_io) = tokio::io::duplex(64 * 1024);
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

fn account(active: bool) -> AccountStatusResponse {
    AccountStatusResponse {
        authenticated: active,
        code: None,
        user: None,
        device_id: None,
        access: active.then_some(AccountAccessState::Active),
        capabilities: Vec::new(),
    }
}

fn identified_account(account_id: &str, device_id: &str) -> AccountStatusResponse {
    AccountStatusResponse {
        authenticated: true,
        code: None,
        user: Some(AccountUserSnapshot {
            id: account_id.to_owned(),
            email: format!("{account_id}@example.invalid"),
            name: account_id.to_owned(),
            role: AccountRoleSnapshot::User,
        }),
        device_id: Some(device_id.to_owned()),
        access: Some(AccountAccessState::Active),
        capabilities: Vec::new(),
    }
}

async fn login_as(
    port: &LocalBackendCommandPort,
    writer: &mut Writer,
    lines: &mut Lines,
    account_id: &str,
    device_id: &str,
) {
    let login: AccountLoginRequest = serde_json::from_value(json!({
        "email": format!("{account_id}@example.invalid"),
        "password": "not-logged"
    }))
    .unwrap();
    let call = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountLogin(login)).await }
    });
    let request = read(lines).await;
    assert_eq!(request["method"], "catalyst/account/login");
    respond(
        writer,
        &request["id"],
        json!({
            "authenticated": true,
            "user": {
                "id": account_id,
                "email": format!("{account_id}@example.invalid"),
                "name": account_id,
                "role": "user"
            },
            "deviceId": device_id,
            "access": "active",
            "capabilities": []
        }),
    )
    .await;
    assert!(matches!(
        call.await.unwrap().unwrap(),
        ApiCommandResult::AccountCommand(_)
    ));
}

fn project() -> Value {
    json!({
        "id": "project-1", "name": "Alpha", "root": test_project_root(),
        "createdAt": 10, "updatedAt": 11
    })
}

fn project_with(id: &str, name: &str) -> Value {
    json!({
        "id": id, "name": name, "root": test_project_root(),
        "createdAt": 10, "updatedAt": 11
    })
}

fn task() -> Value {
    json!({
        "id": "task-1", "projectId": "project-1", "parentTaskId": null,
        "title": "Research", "archivedAt": null, "createdAt": 12, "updatedAt": 13
    })
}

fn task_with(id: &str, project_id: &str) -> Value {
    json!({
        "id": id, "projectId": project_id, "parentTaskId": null,
        "title": id, "archivedAt": null, "createdAt": 12, "updatedAt": 13
    })
}

fn placement() -> Value {
    json!({
        "threadId": "thread-1",
        "target": {"type": "task", "projectId": "project-1", "taskId": "task-1"},
        "revision": 4, "updatedAt": 14
    })
}

fn reject_workspace_receipt_commit(path: &std::path::Path) {
    rusqlite::Connection::open(path)
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER reject_workspace_receipt_commit
             BEFORE UPDATE OF state ON workspace_mutation_receipts
             WHEN NEW.state = 'committed'
             BEGIN SELECT RAISE(ABORT, 'injected workspace receipt commit failure'); END;",
        )
        .unwrap();
}

fn allow_workspace_receipt_commit(path: &std::path::Path) {
    rusqlite::Connection::open(path)
        .unwrap()
        .execute_batch("DROP TRIGGER reject_workspace_receipt_commit;")
        .unwrap();
}

fn workspace_receipt_state(
    path: &std::path::Path,
    resource_kind: &str,
    resource_id: &str,
) -> String {
    rusqlite::Connection::open(path)
        .unwrap()
        .query_row(
            "SELECT state FROM workspace_mutation_receipts
              WHERE resource_kind = ?1 AND resource_id = ?2",
            [resource_kind, resource_id],
            |row| row.get(0),
        )
        .unwrap()
}

#[tokio::test]
async fn inactive_account_blocks_workspace_before_rpc() {
    let (runtime, _writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, account(false));
    let error = port.execute(ApiCommand::ProjectList).await.unwrap_err();
    assert_eq!(error.code, "account_required");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn expected_account_authority_fences_workspace_mutations_before_receipt_or_runtime() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("owners.sqlite3");
    let registry = std::sync::Arc::new(AccountOwnerRegistry::open(&path).unwrap());
    let owner_b = registry.resolve_or_create_owner("account-b", 1).unwrap();
    for project_id in ["project-remove", "project-parent"] {
        registry
            .bind_new_resource(
                &ResourceOwnership::new(
                    "runtime_project",
                    project_id,
                    OwnerScope::account(owner_b.clone()),
                    1,
                    1,
                )
                .unwrap(),
            )
            .unwrap();
    }
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("account-b", "device-b"))
        .with_account_owner_registry(std::sync::Arc::clone(&registry), Some(owner_b));
    let expected_a =
        ExpectedAccountAuthority::new("account-a", 0, AccountAuthoritySource::Live).unwrap();

    for command in [
        ApiCommand::ProjectOpen {
            client_request_id: "authority-open-a".into(),
            intent_fingerprint: "sha256:authority-open-a".into(),
            request: catalyst_local_api::ProjectOpenRequest {
                id: "project-new".into(),
                name: "A".into(),
                root: test_project_root().into(),
            },
        },
        ApiCommand::ProjectRemove {
            client_request_id: "authority-remove-a".into(),
            intent_fingerprint: "sha256:authority-remove-a".into(),
            project_id: "project-remove".into(),
        },
        ApiCommand::TaskCreate {
            client_request_id: "authority-task-a".into(),
            intent_fingerprint: "sha256:authority-task-a".into(),
            project_id: "project-parent".into(),
            request: TaskCreateRequest {
                id: "task-new".into(),
                parent_task_id: None,
                title: "A task".into(),
            },
        },
    ] {
        let error = port
            .execute_for_account_authority(command, expected_a.clone())
            .await
            .unwrap_err();
        assert_eq!(error.code, "account_changed");
        assert!(
            tokio::time::timeout(Duration::from_millis(100), lines.next_line())
                .await
                .is_err(),
            "a stale captured authority must stop before every Runtime RPC"
        );
    }

    assert!(
        registry
            .lookup("runtime_project", "project-new")
            .unwrap()
            .is_none()
    );
    assert!(
        registry
            .lookup("runtime_task", "task-new")
            .unwrap()
            .is_none()
    );
    let connection = rusqlite::Connection::open(&path).unwrap();
    let receipt_count: i64 = connection
        .query_row(
            "SELECT count(*) FROM workspace_mutation_receipts",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        receipt_count, 0,
        "the authority fence must precede receipt prepare"
    );

    let success = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute_for_account_authority(
                ApiCommand::ProjectOpen {
                    client_request_id: "authority-open-b".into(),
                    intent_fingerprint: "sha256:authority-open-b".into(),
                    request: catalyst_local_api::ProjectOpenRequest {
                        id: "project-b-new".into(),
                        name: "B".into(),
                        root: test_project_root().into(),
                    },
                },
                ExpectedAccountAuthority::new("account-b", 0, AccountAuthoritySource::Live)
                    .unwrap(),
            )
            .await
        }
    });
    let list = read(&mut lines).await;
    assert_eq!(list["method"], "catalyst/project/list");
    respond(&mut writer, &list["id"], json!({"projects": []})).await;
    let open = read(&mut lines).await;
    assert_eq!(open["method"], "catalyst/project/open");
    respond(
        &mut writer,
        &open["id"],
        json!({"project": project_with("project-b-new", "B"), "eventSequence": 1}),
    )
    .await;
    assert!(matches!(
        success.await.unwrap().unwrap(),
        ApiCommandResult::Project(project) if project.id == "project-b-new"
    ));
    assert!(
        registry
            .lookup("runtime_project", "project-b-new")
            .unwrap()
            .is_some()
    );
}

#[tokio::test]
async fn core_maps_project_task_and_placement_commands_to_typed_rpc() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, account(true));

    let call = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::ProjectList).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/project/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"projects": [project()]}),
    )
    .await;
    let ApiCommandResult::Projects(projects) = call.await.unwrap().unwrap() else {
        panic!("expected projects")
    };
    assert_eq!(projects[0].root, test_project_root());

    let call = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::TaskCreate {
                client_request_id: "request-task".into(),
                intent_fingerprint: "sha256:test-task-create".into(),
                project_id: "project-1".into(),
                request: TaskCreateRequest {
                    id: "task-1".into(),
                    parent_task_id: None,
                    title: "Research".into(),
                },
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/task/create");
    assert_eq!(request["params"]["clientRequestId"], "request-task");
    assert_eq!(request["params"]["projectId"], "project-1");
    respond(
        &mut writer,
        &request["id"],
        json!({"task": task(), "eventSequence": 2}),
    )
    .await;
    let ApiCommandResult::Task(task) = call.await.unwrap().unwrap() else {
        panic!("expected task")
    };
    assert_eq!(task.id, "task-1");

    let call = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::PlacementMove {
                client_request_id: "request-placement".into(),
                thread_id: "thread-1".into(),
                request: PlacementMoveRequest {
                    target: PlacementTargetResource::Task {
                        project_id: "project-1".into(),
                        task_id: "task-1".into(),
                    },
                    expected_revision: 3,
                },
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/placement/move");
    assert_eq!(request["params"]["expectedRevision"], 3);
    respond(
        &mut writer,
        &request["id"],
        json!({"placement": placement(), "eventSequence": 3}),
    )
    .await;
    let ApiCommandResult::Placement(placement) = call.await.unwrap().unwrap() else {
        panic!("expected placement")
    };
    assert_eq!(placement.revision, 4);
}

#[tokio::test]
async fn project_task_file_and_placement_membership_follow_account_a_b_a() {
    let directory = tempfile::tempdir().unwrap();
    let registry = std::sync::Arc::new(
        AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap(),
    );
    let owner_a = registry.resolve_or_create_owner("account-a", 1).unwrap();
    let owner_b = registry.resolve_or_create_owner("account-b", 1).unwrap();
    for (kind, id, owner) in [
        ("runtime_project", "project-a", owner_a.clone()),
        ("runtime_task", "task-a", owner_a.clone()),
        ("runtime_thread", "thread-a", owner_a.clone()),
        ("runtime_project", "project-b", owner_b.clone()),
        ("runtime_task", "task-b", owner_b.clone()),
        ("runtime_thread", "thread-b", owner_b),
    ] {
        registry
            .bind_new_resource(
                &ResourceOwnership::new(kind, id, OwnerScope::account(owner), 1, 1).unwrap(),
            )
            .unwrap();
    }
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("account-a", "device-a"))
        .with_account_owner_registry(std::sync::Arc::clone(&registry), Some(owner_a));
    let projects = json!({"projects": [
        project_with("project-a", "A"),
        project_with("project-b", "B")
    ]});

    let list_a = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::ProjectList).await }
    });
    let request = read(&mut lines).await;
    respond(&mut writer, &request["id"], projects.clone()).await;
    let ApiCommandResult::Projects(result) = list_a.await.unwrap().unwrap() else {
        panic!("expected projects")
    };
    assert_eq!(
        result
            .iter()
            .map(|project| project.id.as_str())
            .collect::<Vec<_>>(),
        ["project-a"]
    );

    login_as(&port, &mut writer, &mut lines, "account-b", "device-b").await;
    let list_b = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::ProjectList).await }
    });
    let request = read(&mut lines).await;
    respond(&mut writer, &request["id"], projects.clone()).await;
    let ApiCommandResult::Projects(result) = list_b.await.unwrap().unwrap() else {
        panic!("expected projects")
    };
    assert_eq!(
        result
            .iter()
            .map(|project| project.id.as_str())
            .collect::<Vec<_>>(),
        ["project-b"]
    );

    let search_b = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::FileRootSearch {
                target: FileRootTargetResource::Project {
                    project_id: "project-b".into(),
                },
                query: "lib".into(),
                limit: 20,
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/project/list");
    respond(&mut writer, &request["id"], projects.clone()).await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "fuzzyFileSearch");
    respond(
        &mut writer,
        &request["id"],
        json!({"files": [{
            "root": test_project_root(), "path": "src/lib.rs", "match_type": "file",
            "file_name": "lib.rs", "score": 1.0, "indices": [4, 5, 6]
        }]}),
    )
    .await;
    assert!(matches!(
        search_b.await.unwrap().unwrap(),
        ApiCommandResult::FileSearch(_)
    ));

    for command in [
        ApiCommand::ProjectOpen {
            client_request_id: "open-a".into(),
            intent_fingerprint: "sha256:test-open-a".into(),
            request: catalyst_local_api::ProjectOpenRequest {
                id: "project-a".into(),
                name: "Foreign".into(),
                root: test_project_root().into(),
            },
        },
        ApiCommand::ProjectRemove {
            client_request_id: "remove-a".into(),
            intent_fingerprint: "sha256:test-remove-a".into(),
            project_id: "project-a".into(),
        },
        ApiCommand::TaskArchive {
            task_id: "task-a".into(),
            request: TaskArchiveRequest { strategy: None },
        },
        ApiCommand::TaskCreate {
            client_request_id: "create-task-a".into(),
            intent_fingerprint: "sha256:test-create-task-a".into(),
            project_id: "project-b".into(),
            request: TaskCreateRequest {
                id: "task-a".into(),
                parent_task_id: None,
                title: "Foreign".into(),
            },
        },
        ApiCommand::FileRootInvalidations {
            target: FileRootTargetResource::Project {
                project_id: "project-a".into(),
            },
        },
    ] {
        let error = port.execute(command).await.unwrap_err();
        assert!(matches!(
            error.code.as_str(),
            "project_not_found" | "task_not_found"
        ));
        assert!(
            tokio::time::timeout(Duration::from_millis(100), lines.next_line())
                .await
                .is_err(),
            "foreign workspace IDs must not reach a Runtime mutation or file RPC"
        );
    }

    let foreign_placement = port
        .execute(ApiCommand::PlacementMove {
            client_request_id: "placement-foreign".into(),
            thread_id: "thread-b".into(),
            request: PlacementMoveRequest {
                target: PlacementTargetResource::ProjectRoot {
                    project_id: "project-a".into(),
                },
                expected_revision: 0,
            },
        })
        .await
        .unwrap_err();
    assert_eq!(foreign_placement.code, "project_not_found");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );

    let move_owned = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::PlacementMove {
                client_request_id: "placement-owned".into(),
                thread_id: "thread-b".into(),
                request: PlacementMoveRequest {
                    target: PlacementTargetResource::Task {
                        project_id: "project-b".into(),
                        task_id: "task-b".into(),
                    },
                    expected_revision: 0,
                },
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/task/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"tasks": [task_with("task-b", "project-b")]}),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/placement/move");
    respond(
        &mut writer,
        &request["id"],
        json!({"placement": {
            "threadId": "thread-b",
            "target": {"type": "task", "projectId": "project-b", "taskId": "task-b"},
            "revision": 1, "updatedAt": 14
        }, "eventSequence": 1}),
    )
    .await;
    assert!(matches!(
        move_owned.await.unwrap().unwrap(),
        ApiCommandResult::Placement(_)
    ));

    login_as(&port, &mut writer, &mut lines, "account-a", "device-a").await;
    let list_a_again = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::ProjectList).await }
    });
    let request = read(&mut lines).await;
    respond(&mut writer, &request["id"], projects).await;
    let ApiCommandResult::Projects(result) = list_a_again.await.unwrap().unwrap() else {
        panic!("expected projects")
    };
    assert_eq!(result[0].id, "project-a");
}

#[tokio::test]
async fn thread_start_accepts_a_project_owned_by_the_thread_account() {
    let directory = tempfile::tempdir().unwrap();
    let registry = std::sync::Arc::new(
        AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap(),
    );
    let owner_a = registry.resolve_or_create_owner("account-a", 1).unwrap();
    registry
        .bind_new_resource(
            &ResourceOwnership::new(
                "runtime_project",
                "project-a",
                OwnerScope::account(owner_a.clone()),
                1,
                1,
            )
            .unwrap(),
        )
        .unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let project_directory = tempfile::tempdir().unwrap();
    let project_root = std::fs::canonicalize(project_directory.path()).unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new_with_workspace_store(
        runtime,
        identified_account("account-a", "device-a"),
        ConversationWorkspaceStore::new(workspace.path().join("conversation-workspaces-v1")),
    )
    .with_account_owner_registry(registry, Some(owner_a));
    let request: ThreadStartRequest = serde_json::from_value(json!({
        "ephemeral": false,
        "model": "deepseek/deepseek-v4-pro",
        "modelProvider": "catalyst",
        "initialPlacement": {"type": "projectRoot", "projectId": "project-a"},
        "skills": []
    }))
    .unwrap();
    let start = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::ThreadStart(request)).await }
    });
    let providers = read(&mut lines).await;
    assert_eq!(providers["method"], "catalyst/provider/list");
    respond(
        &mut writer,
        &providers["id"],
        json!({
            "defaultModel": "deepseek/deepseek-v4-pro",
            "modelProviders": [{
                "id": "deepseek", "displayName": "DeepSeek", "selectable": true,
                "credentialStatus": "managed",
                "models": [{"id": "deepseek/deepseek-v4-pro", "displayName": "DeepSeek", "supportedReasoningEfforts": ["high"], "defaultReasoningEffort": "high"}]
            }],
            "searchServices": []
        }),
    )
    .await;
    let projects = read(&mut lines).await;
    assert_eq!(projects["method"], "catalyst/project/list");
    respond(
        &mut writer,
        &projects["id"],
        json!({"projects": [{
            "id": "project-a", "name": "A", "root": project_root.to_string_lossy(),
            "createdAt": 10, "updatedAt": 11
        }]}),
    )
    .await;
    let native_start = read(&mut lines).await;
    assert_eq!(native_start["method"], "thread/start");
    respond(
        &mut writer,
        &native_start["id"],
        json!({
            "thread": {
                "id": "thread-project-a", "preview": "", "ephemeral": false,
                "modelProvider": "catalyst", "cwd": project_root.to_string_lossy(), "turns": []
            },
            "model": "deepseek/deepseek-v4-pro",
            "modelProvider": "catalyst"
        }),
    )
    .await;
    let placement = read(&mut lines).await;
    assert_eq!(placement["method"], "catalyst/placement/move");
    respond(
        &mut writer,
        &placement["id"],
        json!({
            "placement": {
                "threadId": "thread-project-a",
                "target": {"type": "projectRoot", "projectId": "project-a"},
                "revision": 1, "updatedAt": 14
            },
            "eventSequence": 1
        }),
    )
    .await;
    assert!(matches!(
        start.await.unwrap().unwrap(),
        ApiCommandResult::Thread(thread) if thread.id == "thread-project-a"
    ));
}

#[tokio::test]
async fn project_receipt_schema_failure_blocks_before_runtime_side_effect() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("owners.sqlite3");
    let owner_a = {
        let registry = AccountOwnerRegistry::open(&path).unwrap();
        registry.resolve_or_create_owner("account-a", 1).unwrap()
    };
    let registry = std::sync::Arc::new(AccountOwnerRegistry::open_read_only(&path).unwrap());
    let (runtime, _writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("account-a", "device-a"))
        .with_account_owner_registry(registry, Some(owner_a));
    let error = port
        .execute(ApiCommand::ProjectOpen {
            client_request_id: "project-open".into(),
            intent_fingerprint: "sha256:test-project-open".into(),
            request: catalyst_local_api::ProjectOpenRequest {
                id: "project-new".into(),
                name: "New".into(),
                root: test_project_root().into(),
            },
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, "account_owner_registry_unavailable");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err(),
        "a durable receipt must exist before Project open can reach Runtime"
    );
}

#[tokio::test]
async fn unowned_legacy_project_cannot_be_claimed_by_a_later_project_open() {
    let directory = tempfile::tempdir().unwrap();
    let registry = std::sync::Arc::new(
        AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap(),
    );
    let owner_b = registry.resolve_or_create_owner("account-b", 1).unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("account-b", "device-b"))
        .with_account_owner_registry(registry, Some(owner_b));
    let open = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ProjectOpen {
                client_request_id: "legacy-project-open".into(),
                intent_fingerprint: "sha256:test-legacy-project-open".into(),
                request: catalyst_local_api::ProjectOpenRequest {
                    id: "legacy-project-a".into(),
                    name: "Legacy".into(),
                    root: test_project_root().into(),
                },
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/project/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"projects": [project_with("legacy-project-a", "Legacy")]}),
    )
    .await;
    assert_eq!(open.await.unwrap().unwrap_err().code, "project_not_found");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err(),
        "a later account must not turn an unowned legacy membership into its own"
    );
}

#[tokio::test]
async fn project_open_commits_an_exact_same_owner_baseline_without_reopening_runtime() {
    let directory = tempfile::tempdir().unwrap();
    let registry = std::sync::Arc::new(
        AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap(),
    );
    let owner_a = registry.resolve_or_create_owner("account-a", 1).unwrap();
    registry
        .bind_new_resource(
            &ResourceOwnership::new(
                "runtime_project",
                "project-a",
                OwnerScope::account(owner_a.clone()),
                1,
                1,
            )
            .unwrap(),
        )
        .unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("account-a", "device-a"))
        .with_account_owner_registry(registry, Some(owner_a));
    let open = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ProjectOpen {
                client_request_id: "same-owner-project-open".into(),
                intent_fingerprint: "sha256:same-owner-project-open".into(),
                request: catalyst_local_api::ProjectOpenRequest {
                    id: "project-a".into(),
                    name: "A".into(),
                    root: test_project_root().into(),
                },
            })
            .await
        }
    });
    let list = read(&mut lines).await;
    assert_eq!(list["method"], "catalyst/project/list");
    respond(
        &mut writer,
        &list["id"],
        json!({"projects": [project_with("project-a", "A")]}),
    )
    .await;
    assert!(matches!(
        open.await.unwrap().unwrap(),
        ApiCommandResult::Project(project) if project.id == "project-a"
    ));
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err(),
        "an exact same-owner baseline must not repeat Project open"
    );
}

#[tokio::test]
async fn task_receipt_schema_failure_blocks_before_create_or_archive() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("owners.sqlite3");
    let owner_a = {
        let registry = AccountOwnerRegistry::open(&path).unwrap();
        let owner = registry.resolve_or_create_owner("account-a", 1).unwrap();
        registry
            .bind_new_resource(
                &ResourceOwnership::new(
                    "runtime_project",
                    "project-a",
                    OwnerScope::account(owner.clone()),
                    1,
                    1,
                )
                .unwrap(),
            )
            .unwrap();
        owner
    };
    let registry = std::sync::Arc::new(AccountOwnerRegistry::open_read_only(&path).unwrap());
    let (runtime, _writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("account-a", "device-a"))
        .with_account_owner_registry(registry, Some(owner_a));
    let error = port
        .execute(ApiCommand::TaskCreate {
            client_request_id: "task-create".into(),
            intent_fingerprint: "sha256:test-task-create-bind".into(),
            project_id: "project-a".into(),
            request: TaskCreateRequest {
                id: "task-new".into(),
                parent_task_id: None,
                title: "New".into(),
            },
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, "account_owner_registry_unavailable");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err(),
        "Task create must not dispatch or compensate without a durable receipt"
    );
}

#[tokio::test]
async fn project_open_reconciles_original_owner_across_crash_a_b_a_without_second_open() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("owners.sqlite3");
    let registry = std::sync::Arc::new(AccountOwnerRegistry::open(&path).unwrap());
    let owner_a = registry.resolve_or_create_owner("account-a", 1).unwrap();
    let (runtime, writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("account-a", "device-a"))
        .with_account_owner_registry(std::sync::Arc::clone(&registry), Some(owner_a));
    let request_id = "project-open-crash";
    let fingerprint = "sha256:project-open-crash";
    let open = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ProjectOpen {
                client_request_id: request_id.into(),
                intent_fingerprint: fingerprint.into(),
                request: catalyst_local_api::ProjectOpenRequest {
                    id: "project-new".into(),
                    name: "New".into(),
                    root: test_project_root().into(),
                },
            })
            .await
        }
    });
    let list = read(&mut lines).await;
    assert_eq!(list["method"], "catalyst/project/list");
    let mut writer = writer;
    respond(&mut writer, &list["id"], json!({"projects": []})).await;
    let mutation = read(&mut lines).await;
    assert_eq!(mutation["method"], "catalyst/project/open");
    assert_eq!(mutation["params"]["clientRequestId"], request_id);
    open.abort();
    assert!(open.await.unwrap_err().is_cancelled());
    drop(port);
    drop(registry);
    drop(writer);
    drop(lines);

    let registry_b = std::sync::Arc::new(AccountOwnerRegistry::open(&path).unwrap());
    let owner_b = registry_b.resolve_or_create_owner("account-b", 2).unwrap();
    let (runtime_b, _writer_b, mut lines_b) = initialized_runtime().await;
    let port_b =
        LocalBackendCommandPort::new(runtime_b, identified_account("account-b", "device-b"))
            .with_account_owner_registry(registry_b, Some(owner_b));
    let foreign = port_b
        .execute(ApiCommand::ProjectOpen {
            client_request_id: request_id.into(),
            intent_fingerprint: fingerprint.into(),
            request: catalyst_local_api::ProjectOpenRequest {
                id: "project-new".into(),
                name: "New".into(),
                root: test_project_root().into(),
            },
        })
        .await
        .unwrap_err();
    assert_eq!(foreign.code, "project_not_found");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines_b.next_line())
            .await
            .is_err(),
        "account B must not query or dispatch account A's prepared Project mutation"
    );
    drop(port_b);
    drop(lines_b);

    let registry_a = std::sync::Arc::new(AccountOwnerRegistry::open(&path).unwrap());
    let owner_a = registry_a.resolve_or_create_owner("account-a", 3).unwrap();
    let (runtime_a, mut writer_a, mut lines_a) = initialized_runtime().await;
    let port_a =
        LocalBackendCommandPort::new(runtime_a, identified_account("account-a", "device-a"))
            .with_account_owner_registry(std::sync::Arc::clone(&registry_a), Some(owner_a.clone()));
    let mismatch = port_a
        .execute(ApiCommand::ProjectOpen {
            client_request_id: request_id.into(),
            intent_fingerprint: "sha256:changed-project-intent".into(),
            request: catalyst_local_api::ProjectOpenRequest {
                id: "project-new".into(),
                name: "Changed".into(),
                root: test_project_root().into(),
            },
        })
        .await
        .unwrap_err();
    assert_eq!(mismatch.code, "idempotency_fingerprint_mismatch");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines_a.next_line())
            .await
            .is_err(),
        "a changed intent must not reach Runtime"
    );

    let reconcile = tokio::spawn({
        let port = port_a.clone();
        async move {
            port.execute(ApiCommand::ProjectOpen {
                client_request_id: request_id.into(),
                intent_fingerprint: fingerprint.into(),
                request: catalyst_local_api::ProjectOpenRequest {
                    id: "project-new".into(),
                    name: "New".into(),
                    root: test_project_root().into(),
                },
            })
            .await
        }
    });
    let list = read(&mut lines_a).await;
    assert_eq!(list["method"], "catalyst/project/list");
    respond(
        &mut writer_a,
        &list["id"],
        json!({"projects": [project_with("project-new", "New")]}),
    )
    .await;
    assert!(matches!(
        reconcile.await.unwrap().unwrap(),
        ApiCommandResult::Project(project) if project.id == "project-new"
    ));
    assert_eq!(
        registry_a
            .lookup("runtime_project", "project-new")
            .unwrap()
            .unwrap()
            .owner()
            .owner(),
        &owner_a
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines_a.next_line())
            .await
            .is_err(),
        "reconciliation must not dispatch Project open a second time"
    );

    let replay = tokio::spawn({
        let port = port_a.clone();
        async move {
            port.execute(ApiCommand::ProjectOpen {
                client_request_id: request_id.into(),
                intent_fingerprint: fingerprint.into(),
                request: catalyst_local_api::ProjectOpenRequest {
                    id: "project-new".into(),
                    name: "New".into(),
                    root: test_project_root().into(),
                },
            })
            .await
        }
    });
    let list = read(&mut lines_a).await;
    assert_eq!(list["method"], "catalyst/project/list");
    respond(&mut writer_a, &list["id"], json!({"projects": []})).await;
    assert_eq!(
        replay.await.unwrap().unwrap_err().code,
        "idempotency_state_lost"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines_a.next_line())
            .await
            .is_err(),
        "a committed receipt with missing business state must safely block"
    );
}

#[tokio::test]
async fn project_remove_reconciles_after_crash_and_never_removes_a_later_reopen() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("owners.sqlite3");
    let registry = std::sync::Arc::new(AccountOwnerRegistry::open(&path).unwrap());
    let owner_a = registry.resolve_or_create_owner("account-a", 1).unwrap();
    registry
        .bind_new_resource(
            &ResourceOwnership::new(
                "runtime_project",
                "project-a",
                OwnerScope::account(owner_a.clone()),
                1,
                1,
            )
            .unwrap(),
        )
        .unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("account-a", "device-a"))
        .with_account_owner_registry(std::sync::Arc::clone(&registry), Some(owner_a));
    let request_id = "project-remove-crash";
    let fingerprint = "sha256:project-remove-crash";
    let remove = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ProjectRemove {
                client_request_id: request_id.into(),
                intent_fingerprint: fingerprint.into(),
                project_id: "project-a".into(),
            })
            .await
        }
    });
    let list = read(&mut lines).await;
    assert_eq!(list["method"], "catalyst/project/list");
    respond(
        &mut writer,
        &list["id"],
        json!({"projects": [project_with("project-a", "A")]}),
    )
    .await;
    let mutation = read(&mut lines).await;
    assert_eq!(mutation["method"], "catalyst/project/remove");
    assert_eq!(mutation["params"]["clientRequestId"], request_id);
    remove.abort();
    assert!(remove.await.unwrap_err().is_cancelled());
    drop(port);
    drop(registry);
    drop(writer);
    drop(lines);

    let registry_b = std::sync::Arc::new(AccountOwnerRegistry::open(&path).unwrap());
    let owner_b = registry_b.resolve_or_create_owner("account-b", 2).unwrap();
    let (runtime_b, _writer_b, mut lines_b) = initialized_runtime().await;
    let port_b =
        LocalBackendCommandPort::new(runtime_b, identified_account("account-b", "device-b"))
            .with_account_owner_registry(registry_b, Some(owner_b));
    let foreign = port_b
        .execute(ApiCommand::ProjectRemove {
            client_request_id: request_id.into(),
            intent_fingerprint: fingerprint.into(),
            project_id: "project-a".into(),
        })
        .await
        .unwrap_err();
    assert_eq!(foreign.code, "project_not_found");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines_b.next_line())
            .await
            .is_err(),
        "account B must not inspect or continue account A's prepared removal"
    );
    drop(port_b);
    drop(lines_b);

    let registry_a = std::sync::Arc::new(AccountOwnerRegistry::open(&path).unwrap());
    let owner_a = registry_a.resolve_or_create_owner("account-a", 3).unwrap();
    let (runtime_a, mut writer_a, mut lines_a) = initialized_runtime().await;
    let port_a =
        LocalBackendCommandPort::new(runtime_a, identified_account("account-a", "device-a"))
            .with_account_owner_registry(std::sync::Arc::clone(&registry_a), Some(owner_a.clone()));
    let mismatch = port_a
        .execute(ApiCommand::ProjectRemove {
            client_request_id: request_id.into(),
            intent_fingerprint: "sha256:changed-project-remove".into(),
            project_id: "project-a".into(),
        })
        .await
        .unwrap_err();
    assert_eq!(mismatch.code, "idempotency_fingerprint_mismatch");
    let in_flight = port_a
        .execute(ApiCommand::ProjectRemove {
            client_request_id: "project-remove-other".into(),
            intent_fingerprint: "sha256:project-remove-other".into(),
            project_id: "project-a".into(),
        })
        .await
        .unwrap_err();
    assert_eq!(in_flight.code, "resource_mutation_in_flight");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines_a.next_line())
            .await
            .is_err(),
        "conflicting retries must fail from the durable receipt before Runtime"
    );
    let reconcile = tokio::spawn({
        let port = port_a.clone();
        async move {
            port.execute(ApiCommand::ProjectRemove {
                client_request_id: request_id.into(),
                intent_fingerprint: fingerprint.into(),
                project_id: "project-a".into(),
            })
            .await
        }
    });
    let list = read(&mut lines_a).await;
    assert_eq!(list["method"], "catalyst/project/list");
    respond(&mut writer_a, &list["id"], json!({"projects": []})).await;
    assert!(matches!(
        reconcile.await.unwrap().unwrap(),
        ApiCommandResult::Empty
    ));
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines_a.next_line())
            .await
            .is_err(),
        "an absent authoritative project commits the prepared removal without a second mutation"
    );
    assert_eq!(
        registry_a
            .lookup("runtime_project", "project-a")
            .unwrap()
            .unwrap()
            .owner()
            .owner(),
        &owner_a,
        "removal receipts retain the original owner row"
    );

    let reopen = tokio::spawn({
        let port = port_a.clone();
        async move {
            port.execute(ApiCommand::ProjectOpen {
                client_request_id: "project-reopen".into(),
                intent_fingerprint: "sha256:project-reopen".into(),
                request: catalyst_local_api::ProjectOpenRequest {
                    id: "project-a".into(),
                    name: "Reopened".into(),
                    root: test_project_root().into(),
                },
            })
            .await
        }
    });
    let list = read(&mut lines_a).await;
    assert_eq!(list["method"], "catalyst/project/list");
    respond(&mut writer_a, &list["id"], json!({"projects": []})).await;
    let open = read(&mut lines_a).await;
    assert_eq!(open["method"], "catalyst/project/open");
    respond(
        &mut writer_a,
        &open["id"],
        json!({"project": project_with("project-a", "Reopened"), "eventSequence": 2}),
    )
    .await;
    assert!(matches!(
        reopen.await.unwrap().unwrap(),
        ApiCommandResult::Project(project) if project.id == "project-a"
    ));

    assert!(matches!(
        port_a
            .execute(ApiCommand::ProjectRemove {
                client_request_id: request_id.into(),
                intent_fingerprint: fingerprint.into(),
                project_id: "project-a".into(),
            })
            .await
            .unwrap(),
        ApiCommandResult::Empty
    ));
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines_a.next_line())
            .await
            .is_err(),
        "a committed replay must not query or remove a project opened later"
    );
}

#[tokio::test]
async fn task_create_reconciles_after_crash_and_binds_without_archive_or_second_create() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("owners.sqlite3");
    let registry = std::sync::Arc::new(AccountOwnerRegistry::open(&path).unwrap());
    let owner_a = registry.resolve_or_create_owner("account-a", 1).unwrap();
    registry
        .bind_new_resource(
            &ResourceOwnership::new(
                "runtime_project",
                "project-a",
                OwnerScope::account(owner_a.clone()),
                1,
                1,
            )
            .unwrap(),
        )
        .unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("account-a", "device-a"))
        .with_account_owner_registry(std::sync::Arc::clone(&registry), Some(owner_a));
    let create = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::TaskCreate {
                client_request_id: "task-create-crash".into(),
                intent_fingerprint: "sha256:task-create-crash".into(),
                project_id: "project-a".into(),
                request: TaskCreateRequest {
                    id: "task-new".into(),
                    parent_task_id: None,
                    title: "task-new".into(),
                },
            })
            .await
        }
    });
    let list = read(&mut lines).await;
    assert_eq!(list["method"], "catalyst/task/list");
    respond(&mut writer, &list["id"], json!({"tasks": []})).await;
    let mutation = read(&mut lines).await;
    assert_eq!(mutation["method"], "catalyst/task/create");
    create.abort();
    assert!(create.await.unwrap_err().is_cancelled());
    drop(port);
    drop(registry);
    drop(writer);
    drop(lines);

    let registry = std::sync::Arc::new(AccountOwnerRegistry::open(&path).unwrap());
    let owner_a = registry.resolve_or_create_owner("account-a", 2).unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("account-a", "device-a"))
        .with_account_owner_registry(std::sync::Arc::clone(&registry), Some(owner_a.clone()));
    let reconcile = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::TaskCreate {
                client_request_id: "task-create-crash".into(),
                intent_fingerprint: "sha256:task-create-crash".into(),
                project_id: "project-a".into(),
                request: TaskCreateRequest {
                    id: "task-new".into(),
                    parent_task_id: None,
                    title: "task-new".into(),
                },
            })
            .await
        }
    });
    let list = read(&mut lines).await;
    assert_eq!(list["method"], "catalyst/task/list");
    respond(
        &mut writer,
        &list["id"],
        json!({"tasks": [task_with("task-new", "project-a")]}),
    )
    .await;
    assert!(matches!(
        reconcile.await.unwrap().unwrap(),
        ApiCommandResult::Task(task) if task.id == "task-new"
    ));
    assert_eq!(
        registry
            .lookup("runtime_task", "task-new")
            .unwrap()
            .unwrap()
            .owner()
            .owner(),
        &owner_a
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err(),
        "Task reconciliation must not create or archive after the committed Runtime result"
    );
}

#[tokio::test]
async fn project_open_runtime_success_before_owner_commit_reconciles_without_second_open() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("owners.sqlite3");
    let registry = std::sync::Arc::new(AccountOwnerRegistry::open(&path).unwrap());
    let owner_a = registry.resolve_or_create_owner("account-a", 1).unwrap();
    reject_workspace_receipt_commit(&path);
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("account-a", "device-a"))
        .with_account_owner_registry(std::sync::Arc::clone(&registry), Some(owner_a));
    let request_id = "project-open-commit-gap";
    let fingerprint = "sha256:project-open-commit-gap";
    let open = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ProjectOpen {
                client_request_id: request_id.into(),
                intent_fingerprint: fingerprint.into(),
                request: catalyst_local_api::ProjectOpenRequest {
                    id: "project-commit-gap".into(),
                    name: "Committed".into(),
                    root: test_project_root().into(),
                },
            })
            .await
        }
    });
    let list = read(&mut lines).await;
    assert_eq!(list["method"], "catalyst/project/list");
    respond(&mut writer, &list["id"], json!({"projects": []})).await;
    let mutation = read(&mut lines).await;
    assert_eq!(mutation["method"], "catalyst/project/open");
    respond(
        &mut writer,
        &mutation["id"],
        json!({
            "project": project_with("project-commit-gap", "Committed"),
            "eventSequence": 1
        }),
    )
    .await;
    assert_eq!(
        open.await.unwrap().unwrap_err().code,
        "workspace_owner_unavailable"
    );
    assert_eq!(
        workspace_receipt_state(&path, "runtime_project", "project-commit-gap"),
        "prepared"
    );
    assert!(
        registry
            .lookup("runtime_project", "project-commit-gap")
            .unwrap()
            .is_none(),
        "a failed owner transaction must not publish membership"
    );
    drop(port);
    drop(registry);
    drop(writer);
    drop(lines);
    allow_workspace_receipt_commit(&path);

    let registry = std::sync::Arc::new(AccountOwnerRegistry::open(&path).unwrap());
    let owner_a = registry.resolve_or_create_owner("account-a", 2).unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("account-a", "device-a"))
        .with_account_owner_registry(std::sync::Arc::clone(&registry), Some(owner_a.clone()));
    let reconcile = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ProjectOpen {
                client_request_id: request_id.into(),
                intent_fingerprint: fingerprint.into(),
                request: catalyst_local_api::ProjectOpenRequest {
                    id: "project-commit-gap".into(),
                    name: "Committed".into(),
                    root: test_project_root().into(),
                },
            })
            .await
        }
    });
    let list = read(&mut lines).await;
    assert_eq!(list["method"], "catalyst/project/list");
    respond(
        &mut writer,
        &list["id"],
        json!({"projects": [project_with("project-commit-gap", "Committed")]}),
    )
    .await;
    assert!(matches!(
        reconcile.await.unwrap().unwrap(),
        ApiCommandResult::Project(project) if project.id == "project-commit-gap"
    ));
    assert_eq!(
        registry
            .lookup("runtime_project", "project-commit-gap")
            .unwrap()
            .unwrap()
            .owner()
            .owner(),
        &owner_a
    );
    assert_eq!(
        workspace_receipt_state(&path, "runtime_project", "project-commit-gap"),
        "committed"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err(),
        "authoritative reconciliation must not dispatch Project open twice"
    );
}

#[tokio::test]
async fn project_remove_runtime_success_before_owner_commit_reconciles_without_second_remove() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("owners.sqlite3");
    let registry = std::sync::Arc::new(AccountOwnerRegistry::open(&path).unwrap());
    let owner_a = registry.resolve_or_create_owner("account-a", 1).unwrap();
    registry
        .bind_new_resource(
            &ResourceOwnership::new(
                "runtime_project",
                "project-remove-commit-gap",
                OwnerScope::account(owner_a.clone()),
                1,
                1,
            )
            .unwrap(),
        )
        .unwrap();
    reject_workspace_receipt_commit(&path);
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("account-a", "device-a"))
        .with_account_owner_registry(std::sync::Arc::clone(&registry), Some(owner_a));
    let request_id = "project-remove-commit-gap";
    let fingerprint = "sha256:project-remove-commit-gap";
    let remove = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ProjectRemove {
                client_request_id: request_id.into(),
                intent_fingerprint: fingerprint.into(),
                project_id: "project-remove-commit-gap".into(),
            })
            .await
        }
    });
    let list = read(&mut lines).await;
    assert_eq!(list["method"], "catalyst/project/list");
    respond(
        &mut writer,
        &list["id"],
        json!({"projects": [project_with("project-remove-commit-gap", "Remove")]}),
    )
    .await;
    let mutation = read(&mut lines).await;
    assert_eq!(mutation["method"], "catalyst/project/remove");
    respond(
        &mut writer,
        &mutation["id"],
        json!({
            "projectId": "project-remove-commit-gap",
            "eventSequence": 1
        }),
    )
    .await;
    assert_eq!(
        remove.await.unwrap().unwrap_err().code,
        "workspace_owner_unavailable"
    );
    assert_eq!(
        workspace_receipt_state(&path, "runtime_project", "project-remove-commit-gap"),
        "prepared"
    );
    assert!(
        registry
            .lookup("runtime_project", "project-remove-commit-gap")
            .unwrap()
            .is_some(),
        "a failed remove publication transaction must retain the owner row"
    );
    drop(port);
    drop(registry);
    drop(writer);
    drop(lines);
    allow_workspace_receipt_commit(&path);

    let registry = std::sync::Arc::new(AccountOwnerRegistry::open(&path).unwrap());
    let owner_a = registry.resolve_or_create_owner("account-a", 2).unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("account-a", "device-a"))
        .with_account_owner_registry(std::sync::Arc::clone(&registry), Some(owner_a.clone()));
    let reconcile = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ProjectRemove {
                client_request_id: request_id.into(),
                intent_fingerprint: fingerprint.into(),
                project_id: "project-remove-commit-gap".into(),
            })
            .await
        }
    });
    let list = read(&mut lines).await;
    assert_eq!(list["method"], "catalyst/project/list");
    respond(&mut writer, &list["id"], json!({"projects": []})).await;
    assert!(matches!(
        reconcile.await.unwrap().unwrap(),
        ApiCommandResult::Empty
    ));
    assert_eq!(
        registry
            .lookup("runtime_project", "project-remove-commit-gap")
            .unwrap()
            .unwrap()
            .owner()
            .owner(),
        &owner_a
    );
    assert_eq!(
        workspace_receipt_state(&path, "runtime_project", "project-remove-commit-gap"),
        "committed"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err(),
        "authoritative absence must not dispatch Project remove twice"
    );
}

#[tokio::test]
async fn task_create_runtime_success_before_owner_commit_reconciles_without_second_create() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("owners.sqlite3");
    let registry = std::sync::Arc::new(AccountOwnerRegistry::open(&path).unwrap());
    let owner_a = registry.resolve_or_create_owner("account-a", 1).unwrap();
    registry
        .bind_new_resource(
            &ResourceOwnership::new(
                "runtime_project",
                "project-task-commit-gap",
                OwnerScope::account(owner_a.clone()),
                1,
                1,
            )
            .unwrap(),
        )
        .unwrap();
    reject_workspace_receipt_commit(&path);
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("account-a", "device-a"))
        .with_account_owner_registry(std::sync::Arc::clone(&registry), Some(owner_a));
    let request_id = "task-create-commit-gap";
    let fingerprint = "sha256:task-create-commit-gap";
    let create = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::TaskCreate {
                client_request_id: request_id.into(),
                intent_fingerprint: fingerprint.into(),
                project_id: "project-task-commit-gap".into(),
                request: TaskCreateRequest {
                    id: "task-commit-gap".into(),
                    parent_task_id: None,
                    title: "task-commit-gap".into(),
                },
            })
            .await
        }
    });
    let list = read(&mut lines).await;
    assert_eq!(list["method"], "catalyst/task/list");
    respond(&mut writer, &list["id"], json!({"tasks": []})).await;
    let mutation = read(&mut lines).await;
    assert_eq!(mutation["method"], "catalyst/task/create");
    respond(
        &mut writer,
        &mutation["id"],
        json!({
            "task": task_with("task-commit-gap", "project-task-commit-gap"),
            "eventSequence": 1
        }),
    )
    .await;
    assert_eq!(
        create.await.unwrap().unwrap_err().code,
        "workspace_owner_unavailable"
    );
    assert_eq!(
        workspace_receipt_state(&path, "runtime_task", "task-commit-gap"),
        "prepared"
    );
    assert!(
        registry
            .lookup("runtime_task", "task-commit-gap")
            .unwrap()
            .is_none(),
        "a failed owner transaction must not publish Task membership"
    );
    drop(port);
    drop(registry);
    drop(writer);
    drop(lines);
    allow_workspace_receipt_commit(&path);

    let registry = std::sync::Arc::new(AccountOwnerRegistry::open(&path).unwrap());
    let owner_a = registry.resolve_or_create_owner("account-a", 2).unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, identified_account("account-a", "device-a"))
        .with_account_owner_registry(std::sync::Arc::clone(&registry), Some(owner_a.clone()));
    let reconcile = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::TaskCreate {
                client_request_id: request_id.into(),
                intent_fingerprint: fingerprint.into(),
                project_id: "project-task-commit-gap".into(),
                request: TaskCreateRequest {
                    id: "task-commit-gap".into(),
                    parent_task_id: None,
                    title: "task-commit-gap".into(),
                },
            })
            .await
        }
    });
    let list = read(&mut lines).await;
    assert_eq!(list["method"], "catalyst/task/list");
    respond(
        &mut writer,
        &list["id"],
        json!({"tasks": [task_with("task-commit-gap", "project-task-commit-gap")]}),
    )
    .await;
    assert!(matches!(
        reconcile.await.unwrap().unwrap(),
        ApiCommandResult::Task(task) if task.id == "task-commit-gap"
    ));
    assert_eq!(
        registry
            .lookup("runtime_task", "task-commit-gap")
            .unwrap()
            .unwrap()
            .owner()
            .owner(),
        &owner_a
    );
    assert_eq!(
        workspace_receipt_state(&path, "runtime_task", "task-commit-gap"),
        "committed"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err(),
        "authoritative reconciliation must not dispatch Task create twice"
    );
}

#[tokio::test]
async fn core_maps_file_list_and_invalidations_without_exposing_a_root() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, account(true));

    let call = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::FileRootList {
                target: FileRootTargetResource::Project {
                    project_id: "project-1".into(),
                },
                directory: "src".into(),
                offset: 0,
                limit: 20,
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/file/list");
    assert_eq!(
        request["params"],
        json!({"projectId":"project-1","relativeDirectory":"src","offset":0,"limit":20})
    );
    respond(
        &mut writer,
        &request["id"],
        json!({
            "entries":[{"relativePath":"src/lib.rs","name":"lib.rs","kind":"file","size":9,"modifiedAt":10}],
            "newEntries":["src/lib.rs"],"nextOffset":null,"revision":"rev-1"
        }),
    )
    .await;
    let ApiCommandResult::FilePage(page) = call.await.unwrap().unwrap() else {
        panic!("expected file page")
    };
    assert_eq!(page.root_key, "project:project-1");
    assert_eq!(page.entries[0].kind, FileEntryKindResource::File);
    assert_eq!(page.entries[0].relative_path, "src/lib.rs");
    assert_eq!(page.entries[0].modified_at, Some(10_000));

    let call = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::FileRootInvalidations {
                target: FileRootTargetResource::Project {
                    project_id: "project-1".into(),
                },
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/file/invalidation/read");
    assert_eq!(request["params"], json!({"projectId":"project-1"}));
    respond(
        &mut writer,
        &request["id"],
        json!({"revision":2,"changedPaths":["src/lib.rs"],"fullRescan":false}),
    )
    .await;
    let ApiCommandResult::FileInvalidations(invalidations) = call.await.unwrap().unwrap() else {
        panic!("expected invalidations")
    };
    assert_eq!(invalidations.root_key, "project:project-1");
    assert_eq!(invalidations.changed_paths, vec!["src/lib.rs"]);
}

#[tokio::test]
async fn managed_thread_file_root_uses_recorded_cwd_without_project_file_rpc() {
    let temporary = tempfile::tempdir().unwrap();
    let workspace_store =
        ConversationWorkspaceStore::new(temporary.path().join("conversation-workspaces-v1"));
    let prepared = workspace_store.prepare().unwrap();
    let cwd = prepared.cwd().to_path_buf();
    std::fs::write(cwd.join("report.md"), "report").unwrap();
    prepared.commit();
    workspace_store
        .record_thread_root("thread-1", &cwd, ThreadWorkspaceRootKind::ManagedWorkspace)
        .unwrap();

    let (runtime, _writer, mut lines) = initialized_runtime().await;
    let port =
        LocalBackendCommandPort::new_with_workspace_store(runtime, account(true), workspace_store);
    let call = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::FileRootList {
                target: FileRootTargetResource::ThreadWorkspace {
                    thread_id: "thread-1".into(),
                },
                directory: String::new(),
                offset: 0,
                limit: 20,
            })
            .await
        }
    });
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
    let ApiCommandResult::FilePage(page) = call.await.unwrap().unwrap() else {
        panic!("expected file page")
    };
    assert_eq!(page.root_key, "thread:thread-1");
    assert_eq!(page.entries[0].relative_path, "report.md");
    let ApiCommandResult::FileRootHost(host) = port
        .execute(ApiCommand::ResolveFileRootHost {
            target: FileRootTargetResource::ThreadWorkspace {
                thread_id: "thread-1".into(),
            },
        })
        .await
        .unwrap()
    else {
        panic!("expected file root host")
    };
    assert_eq!(host.root_key, "thread:thread-1");
    assert_eq!(host.canonical_root, cwd.to_string_lossy());
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn pre_upgrade_thread_root_migrates_once_and_survives_store_reopen() {
    let temporary = tempfile::tempdir().unwrap();
    let store_root = temporary.path().join("conversation-workspaces-v1");
    let workspace_store = ConversationWorkspaceStore::new(store_root.clone());
    let prepared = workspace_store.prepare().unwrap();
    let cwd = prepared.cwd().to_path_buf();
    std::fs::write(cwd.join("report.md"), "report").unwrap();
    prepared.commit();

    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let reopened_runtime = runtime.clone();
    let port =
        LocalBackendCommandPort::new_with_workspace_store(runtime, account(true), workspace_store);
    let first = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::FileRootList {
                target: FileRootTargetResource::ThreadWorkspace {
                    thread_id: "thread-1".into(),
                },
                directory: String::new(),
                offset: 0,
                limit: 20,
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/read");
    assert_eq!(
        request["params"],
        json!({"threadId":"thread-1","includeTurns":false})
    );
    respond(
        &mut writer,
        &request["id"],
        json!({"thread": {
            "id": "thread-1", "preview": "", "ephemeral": true,
            "modelProvider": "catalyst", "cwd": cwd.to_string_lossy(), "turns": []
        }}),
    )
    .await;
    assert!(matches!(
        first.await.unwrap().unwrap(),
        ApiCommandResult::FilePage(_)
    ));

    assert!(matches!(
        port.execute(ApiCommand::FileRootInvalidations {
            target: FileRootTargetResource::ThreadWorkspace {
                thread_id: "thread-1".into(),
            },
        })
        .await
        .unwrap(),
        ApiCommandResult::FileInvalidations(_)
    ));
    let reopened = LocalBackendCommandPort::new_with_workspace_store(
        reopened_runtime,
        account(true),
        ConversationWorkspaceStore::new(store_root),
    );
    assert!(matches!(
        reopened
            .execute(ApiCommand::FileRootList {
                target: FileRootTargetResource::ThreadWorkspace {
                    thread_id: "thread-1".into(),
                },
                directory: String::new(),
                offset: 0,
                limit: 20,
            })
            .await
            .unwrap(),
        ApiCommandResult::FilePage(_)
    ));
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn concurrent_thread_root_migration_sends_one_metadata_request() {
    let temporary = tempfile::tempdir().unwrap();
    let workspace_store =
        ConversationWorkspaceStore::new(temporary.path().join("conversation-workspaces-v1"));
    let prepared = workspace_store.prepare().unwrap();
    let cwd = prepared.cwd().to_path_buf();
    std::fs::write(cwd.join("report.md"), "report").unwrap();
    prepared.commit();

    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port =
        LocalBackendCommandPort::new_with_workspace_store(runtime, account(true), workspace_store);
    let list = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::FileRootList {
                target: FileRootTargetResource::ThreadWorkspace {
                    thread_id: "thread-1".into(),
                },
                directory: String::new(),
                offset: 0,
                limit: 20,
            })
            .await
        }
    });
    let invalidations = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::FileRootInvalidations {
                target: FileRootTargetResource::ThreadWorkspace {
                    thread_id: "thread-1".into(),
                },
            })
            .await
        }
    });

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/read");
    assert_eq!(
        request["params"],
        json!({"threadId":"thread-1","includeTurns":false})
    );
    respond(
        &mut writer,
        &request["id"],
        json!({"thread": {
            "id": "thread-1", "preview": "", "ephemeral": true,
            "modelProvider": "catalyst", "cwd": cwd.to_string_lossy(), "turns": []
        }}),
    )
    .await;
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
    assert!(list.await.unwrap().is_ok());
    assert!(invalidations.await.unwrap().is_ok());
}

#[tokio::test]
async fn pre_upgrade_project_thread_root_persists_its_canonical_absolute_path() {
    let temporary = tempfile::tempdir().unwrap();
    let workspace_store =
        ConversationWorkspaceStore::new(temporary.path().join("conversation-workspaces-v1"));
    let project_root = temporary.path().join("project");
    std::fs::create_dir(&project_root).unwrap();
    std::fs::write(project_root.join("report.md"), "report").unwrap();
    let project_root = std::fs::canonicalize(project_root).unwrap();

    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new_with_workspace_store(
        runtime,
        account(true),
        workspace_store.clone(),
    );
    let list = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::FileRootList {
                target: FileRootTargetResource::ThreadWorkspace {
                    thread_id: "thread-project".into(),
                },
                directory: String::new(),
                offset: 0,
                limit: 20,
            })
            .await
        }
    });

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/read");
    assert_eq!(request["params"]["includeTurns"], false);
    respond(
        &mut writer,
        &request["id"],
        json!({"thread": {
            "id": "thread-project", "preview": "", "ephemeral": false,
            "modelProvider": "catalyst", "cwd": project_root.to_string_lossy(), "turns": []
        }}),
    )
    .await;
    let projects = read(&mut lines).await;
    assert_eq!(projects["method"], "catalyst/project/list");
    respond(
        &mut writer,
        &projects["id"],
        json!({"projects":[{
            "id":"project-1", "name":"Project", "root":project_root.to_string_lossy(),
            "createdAt":1, "updatedAt":1
        }]}),
    )
    .await;

    let ApiCommandResult::FilePage(page) = list.await.unwrap().unwrap() else {
        panic!("expected file page")
    };
    assert_eq!(page.entries[0].relative_path, "report.md");
    let registered = workspace_store
        .resolve_thread_root("thread-project")
        .unwrap()
        .unwrap();
    assert_eq!(registered.canonical_root, project_root);
    assert_eq!(registered.kind, ThreadWorkspaceRootKind::ProjectWorkspace);
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn archive_and_unarchive_retain_the_committed_temporary_workspace() {
    let temporary = tempfile::tempdir().unwrap();
    let workspace_store =
        ConversationWorkspaceStore::new(temporary.path().join("conversation-workspaces-v1"));
    let prepared = workspace_store.prepare().unwrap();
    let cwd = prepared.cwd().to_path_buf();
    std::fs::write(cwd.join("report.md"), "retained").unwrap();
    prepared.commit();
    assert!(cwd.is_dir());

    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port =
        LocalBackendCommandPort::new_with_workspace_store(runtime, account(true), workspace_store);

    let archive = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadArchive {
                thread_id: "thread-1".into(),
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/archive");
    respond(&mut writer, &request["id"], json!({})).await;
    assert_eq!(archive.await.unwrap().unwrap(), ApiCommandResult::NoContent);
    assert!(cwd.is_dir());

    let unarchive = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadUnarchive {
                thread_id: "thread-1".into(),
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/unarchive");
    respond(
        &mut writer,
        &request["id"],
        json!({"thread": {
            "id": "thread-1", "preview": "", "ephemeral": true,
            "modelProvider": "catalyst", "cwd": cwd.to_string_lossy(), "turns": []
        }}),
    )
    .await;
    assert!(matches!(
        unarchive.await.unwrap().unwrap(),
        ApiCommandResult::Thread(_)
    ));
    assert!(cwd.is_dir());
    assert_eq!(
        std::fs::read_to_string(cwd.join("report.md")).unwrap(),
        "retained"
    );
}

#[tokio::test]
async fn fuzzy_search_uses_only_the_authoritative_project_root_and_returns_relative_paths() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, account(true));
    let call = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::FileRootSearch {
                target: FileRootTargetResource::Project {
                    project_id: "project-1".into(),
                },
                query: "lib".into(),
                limit: 20,
            })
            .await
        }
    });

    let projects = read(&mut lines).await;
    assert_eq!(projects["method"], "catalyst/project/list");
    respond(
        &mut writer,
        &projects["id"],
        json!({"projects":[project()]}),
    )
    .await;
    let search = read(&mut lines).await;
    assert_eq!(search["method"], "fuzzyFileSearch");
    assert_eq!(
        search["params"],
        json!({"query":"lib","roots":[test_project_root()],"cancellationToken":null})
    );
    let native_path = if cfg!(windows) {
        "src\\lib.rs"
    } else {
        "src/lib.rs"
    };
    respond(
        &mut writer,
        &search["id"],
        json!({"files":[{
            "root":test_project_root(),"path":native_path,
            "match_type":"file","file_name":"lib.rs","score":1.0,"indices":[4,5,6]
        }]}),
    )
    .await;
    let ApiCommandResult::FileSearch(results) = call.await.unwrap().unwrap() else {
        panic!("expected file search")
    };
    assert_eq!(results.matches[0].root_key, "project:project-1");
    assert_eq!(results.matches[0].relative_path, "src/lib.rs");
    assert_eq!(results.matches[0].kind, FileEntryKindResource::File);
    assert_eq!(results.matches[0].indices, Some(vec![0, 1, 2]));
}

#[tokio::test]
async fn fuzzy_search_rejects_duplicate_catalog_roots_before_native_search() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, account(true));
    let call = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::FileRootSearch {
                target: FileRootTargetResource::Project {
                    project_id: "project-1".into(),
                },
                query: "lib".into(),
                limit: 20,
            })
            .await
        }
    });
    let projects = read(&mut lines).await;
    respond(
        &mut writer,
        &projects["id"],
        json!({"projects":[project(), {
            "id":"project-2","name":"Duplicate","root":test_project_root(),
            "createdAt":12,"updatedAt":13
        }]}),
    )
    .await;
    let error = call.await.unwrap().unwrap_err();
    assert_eq!(error.code, "project_root_ambiguous");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
}

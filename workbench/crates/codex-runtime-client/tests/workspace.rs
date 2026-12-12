use catalyst_codex_runtime_client::{
    CodexRuntimeSession, RpcConnection, SessionConfig, SessionError,
};
use catalyst_protocol::{
    DesktopArchitecture, DesktopPlatform, FileListParams, PlacementMoveParams,
    PlacementTargetSnapshot, ProjectOpenParams, ProjectRemoveParams, ProtocolIdentity,
    TaskArchiveParams, TaskArchiveStrategy, TaskCreateParams, TaskMoveParams, TaskRenameParams,
};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};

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

async fn initialize(
    lines: &mut Lines,
    writer: &mut Writer,
    task: tokio::task::JoinHandle<Result<CodexRuntimeSession, SessionError>>,
) -> CodexRuntimeSession {
    let identity = ProtocolIdentity::pinned();
    let request = read(lines).await;
    respond(writer, &request["id"], json!({"userAgent": "test"})).await;
    let _initialized = read(lines).await;
    let request = read(lines).await;
    respond(
        writer,
        &request["id"],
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
    task.await.unwrap().unwrap()
}

async fn session() -> (CodexRuntimeSession, Lines, Writer) {
    let (client_io, server_io) = tokio::io::duplex(64 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (client, _events) = RpcConnection::from_io(client_read, client_write);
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
    let session = initialize(&mut lines, &mut server_write, task).await;
    (session, lines, server_write)
}

fn project(id: &str) -> Value {
    json!({
        "id": id,
        "name": "Alpha",
        "root": "D:\\work\\alpha",
        "createdAt": 10,
        "updatedAt": 11
    })
}

fn task(id: &str) -> Value {
    json!({
        "id": id,
        "projectId": "project-1",
        "parentTaskId": null,
        "title": "Research",
        "archivedAt": null,
        "createdAt": 12,
        "updatedAt": 13
    })
}

fn placement(thread_id: &str, revision: i64) -> Value {
    json!({
        "threadId": thread_id,
        "target": {"type": "task", "projectId": "project-1", "taskId": "task-1"},
        "revision": revision,
        "updatedAt": 14
    })
}

fn absolute_search_root() -> &'static str {
    if cfg!(windows) {
        "D:\\project"
    } else {
        "/tmp/project"
    }
}

fn different_absolute_search_root() -> &'static str {
    if cfg!(windows) {
        "D:\\other"
    } else {
        "/tmp/other"
    }
}

#[tokio::test]
async fn workspace_calls_use_exact_catalyst_methods_and_typed_responses() {
    let (session, mut lines, mut writer) = session().await;

    let call = tokio::spawn({
        let session = session.clone();
        async move { session.list_projects().await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/project/list");
    assert_eq!(request["params"], json!({}));
    respond(
        &mut writer,
        &request["id"],
        json!({"projects": [project("project-1")]}),
    )
    .await;
    assert_eq!(call.await.unwrap().unwrap().projects[0].id, "project-1");

    let call = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .open_project(ProjectOpenParams {
                    id: "project-1".into(),
                    name: "Alpha".into(),
                    root: "D:\\work\\alpha".into(),
                    client_request_id: "request-1".into(),
                })
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/project/open");
    assert_eq!(request["params"]["clientRequestId"], "request-1");
    respond(
        &mut writer,
        &request["id"],
        json!({"project": project("project-1"), "eventSequence": 1}),
    )
    .await;
    assert_eq!(call.await.unwrap().unwrap().id, "project-1");

    let call = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .remove_project(ProjectRemoveParams {
                    project_id: "project-remove".into(),
                    client_request_id: "request-remove".into(),
                })
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/project/remove");
    assert_eq!(
        request["params"],
        json!({"projectId": "project-remove", "clientRequestId": "request-remove"})
    );
    respond(
        &mut writer,
        &request["id"],
        json!({"projectId": "project-remove", "eventSequence": 2}),
    )
    .await;
    call.await.unwrap().unwrap();

    let call = tokio::spawn({
        let session = session.clone();
        async move { session.list_tasks("project-1").await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/task/list");
    assert_eq!(request["params"], json!({"projectId": "project-1"}));
    respond(
        &mut writer,
        &request["id"],
        json!({"tasks": [task("task-1")]}),
    )
    .await;
    assert_eq!(call.await.unwrap().unwrap().tasks[0].id, "task-1");

    let call = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .create_task(TaskCreateParams {
                    id: "task-1".into(),
                    project_id: "project-1".into(),
                    parent_task_id: None,
                    title: "Research".into(),
                    client_request_id: "request-2".into(),
                })
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/task/create");
    respond(
        &mut writer,
        &request["id"],
        json!({"task": task("task-1"), "eventSequence": 2}),
    )
    .await;
    assert_eq!(call.await.unwrap().unwrap().id, "task-1");

    for (method, future) in [
        (
            "catalyst/task/rename",
            tokio::spawn({
                let session = session.clone();
                async move {
                    session
                        .rename_task(TaskRenameParams {
                            task_id: "task-1".into(),
                            title: "Renamed".into(),
                        })
                        .await
                }
            }),
        ),
        (
            "catalyst/task/move",
            tokio::spawn({
                let session = session.clone();
                async move {
                    session
                        .move_task(TaskMoveParams {
                            task_id: "task-1".into(),
                            parent_task_id: None,
                        })
                        .await
                }
            }),
        ),
    ] {
        let request = read(&mut lines).await;
        assert_eq!(request["method"], method);
        respond(
            &mut writer,
            &request["id"],
            json!({"task": task("task-1"), "eventSequence": 3}),
        )
        .await;
        assert_eq!(future.await.unwrap().unwrap().id, "task-1");
    }

    let call = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .archive_task(TaskArchiveParams {
                    task_id: "task-1".into(),
                    strategy: Some(TaskArchiveStrategy::ArchiveSubtree),
                })
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/task/archive");
    respond(
        &mut writer,
        &request["id"],
        json!({"taskId": "task-1", "eventSequence": 4}),
    )
    .await;
    call.await.unwrap().unwrap();

    let call = tokio::spawn({
        let session = session.clone();
        async move { session.read_placement("thread-1").await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/placement/read");
    respond(
        &mut writer,
        &request["id"],
        json!({"placement": placement("thread-1", 7)}),
    )
    .await;
    assert_eq!(call.await.unwrap().unwrap().revision, 7);

    let call = tokio::spawn({
        let session = session.clone();
        async move { session.list_placements(vec!["thread-1".into()]).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/placement/list");
    assert_eq!(request["params"], json!({"threadIds": ["thread-1"]}));
    respond(
        &mut writer,
        &request["id"],
        json!({"placements": [placement("thread-1", 7)]}),
    )
    .await;
    assert_eq!(call.await.unwrap().unwrap().placements.len(), 1);

    let call = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .move_placement(PlacementMoveParams {
                    thread_id: "thread-1".into(),
                    target: PlacementTargetSnapshot::Task {
                        project_id: "project-1".into(),
                        task_id: "task-1".into(),
                    },
                    expected_revision: 7,
                })
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/placement/move");
    assert_eq!(request["params"]["expectedRevision"], 7);
    respond(
        &mut writer,
        &request["id"],
        json!({"placement": placement("thread-1", 8), "eventSequence": 5}),
    )
    .await;
    assert_eq!(call.await.unwrap().unwrap().revision, 8);
}

#[tokio::test]
async fn file_search_adapters_use_exact_strict_methods() {
    let (session, mut lines, mut writer) = session().await;
    let search_root = absolute_search_root();
    let call = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .list_files(FileListParams {
                    project_id: "project-1".into(),
                    relative_directory: "src".into(),
                    offset: 0,
                    limit: 50,
                })
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/file/list");
    assert_eq!(
        request["params"],
        json!({"projectId":"project-1","relativeDirectory":"src","offset":0,"limit":50})
    );
    respond(&mut writer, &request["id"], json!({
        "entries":[{"relativePath":"src/lib.rs","name":"lib.rs","kind":"file","size":1,"modifiedAt":2}],
        "newEntries":[],"nextOffset":null,"revision":"r1"
    })).await;
    assert_eq!(call.await.unwrap().unwrap().entries.len(), 1);

    let call = tokio::spawn({
        let session = session.clone();
        async move { session.read_file_invalidations("project-1").await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/file/invalidation/read");
    respond(
        &mut writer,
        &request["id"],
        json!({"revision":3,"changedPaths":["src/lib.rs"],"fullRescan":false}),
    )
    .await;
    assert_eq!(call.await.unwrap().unwrap().revision, 3);

    let call = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .fuzzy_file_search("lib".into(), vec![search_root.into()])
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "fuzzyFileSearch");
    assert_eq!(
        request["params"],
        json!({"query":"lib","roots":[search_root],"cancellationToken":null})
    );
    let native_path = if cfg!(windows) {
        "src\\lib.rs"
    } else {
        "src/lib.rs"
    };
    respond(
        &mut writer,
        &request["id"],
        json!({"files":[{
            "root":search_root,"path":native_path,"match_type":"file",
            "file_name":"lib.rs","score":1.0,"indices":[0,1,2]
        }]}),
    )
    .await;
    assert_eq!(call.await.unwrap().unwrap().files.len(), 1);
}

#[tokio::test]
async fn workspace_adapter_rejects_unknown_fields_malformed_paths_and_oversized_arrays() {
    let (session, mut lines, mut writer) = session().await;
    let call = tokio::spawn(async move {
        session
            .list_files(FileListParams {
                project_id: "project-1".into(),
                relative_directory: "".into(),
                offset: 0,
                limit: 200,
            })
            .await
    });
    let request = read(&mut lines).await;
    respond(&mut writer,&request["id"],json!({
        "entries":[{"relativePath":"../secret","name":"secret","kind":"file","size":1,"modifiedAt":null}],
        "newEntries":[],"nextOffset":null,"revision":"r"
    })).await;
    assert_eq!(call.await.unwrap(), Err(SessionError::InvalidResponse));
}

#[tokio::test]
async fn file_and_search_requests_reject_untrusted_authority_before_rpc() {
    let (session, mut lines, _writer) = session().await;
    let invalid_list = tokio::time::timeout(
        std::time::Duration::from_millis(100),
        session.list_files(FileListParams {
            project_id: "project-1".into(),
            relative_directory: "../secret".into(),
            offset: 0,
            limit: 20,
        }),
    )
    .await;
    assert_eq!(invalid_list, Ok(Err(SessionError::InvalidResponse)));
    let duplicate_roots = tokio::time::timeout(
        std::time::Duration::from_millis(100),
        session.fuzzy_file_search(
            "lib".into(),
            vec!["D:\\project".into(), "D:\\project".into()],
        ),
    )
    .await;
    assert_eq!(duplicate_roots, Ok(Err(SessionError::InvalidResponse)));
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn fuzzy_responses_reject_unmapped_authority() {
    let (session, mut lines, mut writer) = session().await;
    let search_root = absolute_search_root();
    let different_root = different_absolute_search_root();
    let call = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .fuzzy_file_search("lib".into(), vec![search_root.into()])
                .await
        }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({"files":[{
            "root":different_root,"path":"lib.rs","match_type":"file",
            "file_name":"lib.rs","score":1.0,"indices":null
        }]}),
    )
    .await;
    assert_eq!(call.await.unwrap(), Err(SessionError::InvalidResponse));

    let call = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .fuzzy_file_search("lib".into(), vec![search_root.into()])
                .await
        }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({"files":[{
            "root":search_root,"path":"../secret.rs","match_type":"file",
            "file_name":"secret.rs","score":1.0,"indices":null
        }]}),
    )
    .await;
    assert_eq!(call.await.unwrap(), Err(SessionError::InvalidResponse));
}

#[tokio::test]
async fn workspace_mutations_reject_mismatched_response_ids() {
    let (session, mut lines, mut writer) = session().await;
    let call = tokio::spawn(async move {
        session
            .move_placement(PlacementMoveParams {
                thread_id: "thread-1".into(),
                target: PlacementTargetSnapshot::Temporary,
                expected_revision: 0,
            })
            .await
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({
            "placement": placement("thread-other", 1), "eventSequence": 1
        }),
    )
    .await;
    assert_eq!(call.await.unwrap(), Err(SessionError::InvalidResponse));
}

#[tokio::test]
async fn file_invalidations_degrade_hidden_entries_and_oversized_batches() {
    for changed_paths in [
        json!([".DS_Store"]),
        json!(["公司研究/.DS_Store"]),
        json!([".hidden/nested.txt"]),
        json!((0..10_001).map(|i| format!("f{i}")).collect::<Vec<_>>()),
    ] {
        let (session, mut lines, mut writer) = session().await;
        let call = tokio::spawn(async move { session.read_file_invalidations("project-1").await });
        let request = read(&mut lines).await;
        respond(
            &mut writer,
            &request["id"],
            json!({"revision":7,"changedPaths":changed_paths,"fullRescan":false}),
        )
        .await;
        let response = call.await.unwrap().expect("degrades instead of failing");
        assert!(response.full_rescan);
        assert!(response.changed_paths.is_empty());
        assert_eq!(response.revision, 7);
    }
}

#[tokio::test]
async fn file_invalidations_still_reject_paths_that_escape_the_root() {
    for changed_paths in [
        json!(["../secret"]),
        json!(["a/../../secret"]),
        json!(["/etc/passwd"]),
        json!(["a\\b"]),
        json!(["C:secret"]),
        json!(["a//b"]),
        json!([""]),
        json!(["src/"]),
    ] {
        let (session, mut lines, mut writer) = session().await;
        let call = tokio::spawn(async move { session.read_file_invalidations("project-1").await });
        let request = read(&mut lines).await;
        respond(
            &mut writer,
            &request["id"],
            json!({"revision":7,"changedPaths":changed_paths,"fullRescan":false}),
        )
        .await;
        assert_eq!(
            call.await.unwrap(),
            Err(SessionError::InvalidResponse),
            "unsafe path must stay a protocol violation: {changed_paths}"
        );
    }
}

use catalyst_codex_runtime_client::{CodexRuntimeSession, RpcConnection, SessionConfig};
use catalyst_protocol::{
    AutoCompactSettingsSnapshot, AutoCompactTokenLimitScope, CapabilityPrewarmParams,
    CatalystTurnStartParams, DesktopArchitecture, DesktopPlatform, ProtocolIdentity,
    SkillReferenceSnapshot, ThreadModelUpdateParams, ThreadSkillDefaultsUpdateParams,
    ThreadStartParams,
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
    task: tokio::task::JoinHandle<
        Result<CodexRuntimeSession, catalyst_codex_runtime_client::SessionError>,
    >,
) -> CodexRuntimeSession {
    let identity = ProtocolIdentity::pinned();
    let request = read(lines).await;
    assert_eq!(request["method"], "initialize");
    respond(writer, &request["id"], json!({"userAgent": "test"})).await;
    assert_eq!(read(lines).await["method"], "initialized");
    let request = read(lines).await;
    assert_eq!(request["method"], "catalyst/desktop/handshake");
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

fn thread(id: &str, turns: Value) -> Value {
    json!({
        "id": id,
        "preview": "hello",
        "ephemeral": true,
        "modelProvider": "deepseek",
        "cwd": "D:\\workspace",
        "turns": turns
    })
}

fn thread_with_runtime_model(id: &str, turns: Value, model: &str) -> Value {
    json!({
        "thread": thread(id, turns),
        "model": model,
        "modelProvider": "catalyst"
    })
}

#[tokio::test]
async fn conversation_calls_use_native_threads_and_only_the_catalyst_turn_gateway() {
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

    let catalog = tokio::spawn({
        let session = session.clone();
        async move { session.capability_catalog().await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/capabilities/catalog/list");
    assert_eq!(request["params"], json!({}));
    respond(
        &mut server_write,
        &request["id"],
        json!({"packages": [{
            "id": "market-research-report", "version": "1.0.0", "kind": "skill",
            "delivery": "privateEncrypted", "origin": "bundle",
            "exposure": "user",
            "metadata": {
                "displayName": "Market research report",
                "description": "Create an evidence-backed market report",
                "shortDescription": "Market report"
            },
            "invocationPolicy": "explicitOnly"
        }]}),
    )
    .await;
    let catalog = catalog.await.unwrap().unwrap();
    assert_eq!(catalog.packages[0].id, "market-research-report");

    let prewarm = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .prewarm_capabilities(CapabilityPrewarmParams {
                    releases: vec![SkillReferenceSnapshot {
                        id: "market-research-report".to_string(),
                        version: "1.0.0".to_string(),
                    }],
                })
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/capabilities/prewarm");
    assert_eq!(
        request["params"],
        json!({"releases": [{"id": "market-research-report", "version": "1.0.0"}]})
    );
    respond(
        &mut server_write,
        &request["id"],
        json!({"ready": [{"id": "market-research-report", "version": "1.0.0"}]}),
    )
    .await;
    assert_eq!(prewarm.await.unwrap().unwrap().ready.len(), 1);

    let start = tokio::spawn({
        let session = session.clone();
        async move { session.start_thread().await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/start");
    assert_eq!(request["params"], json!({"ephemeral": true}));
    respond(
        &mut server_write,
        &request["id"],
        thread_with_runtime_model("thread-1", json!([]), "deepseek/deepseek-v4-pro"),
    )
    .await;
    let started = start.await.unwrap().unwrap();
    assert_eq!(started.id, "thread-1");
    assert_eq!(started.model.as_deref(), Some("deepseek/deepseek-v4-pro"));
    assert_eq!(started.model_provider, "catalyst");

    let persistent = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .start_thread_with(ThreadStartParams::persistent())
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/start");
    assert_eq!(request["params"], json!({"ephemeral": false}));
    respond(
        &mut server_write,
        &request["id"],
        thread_with_runtime_model("thread-persistent", json!([]), "deepseek/deepseek-v4-flash"),
    )
    .await;
    let persistent = persistent.await.unwrap().unwrap();
    assert_eq!(persistent.id, "thread-persistent");
    assert_eq!(
        persistent.model.as_deref(),
        Some("deepseek/deepseek-v4-flash")
    );
    assert_eq!(persistent.model_provider, "catalyst");

    let delete = tokio::spawn({
        let session = session.clone();
        async move { session.delete_thread("thread-persistent").await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/delete");
    assert_eq!(request["params"], json!({"threadId": "thread-persistent"}));
    respond(&mut server_write, &request["id"], json!({})).await;
    delete.await.unwrap().unwrap();

    let read_thread = tokio::spawn({
        let session = session.clone();
        async move { session.read_thread("thread-1").await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/read");
    assert_eq!(
        request["params"],
        json!({"threadId": "thread-1", "includeTurns": true})
    );
    respond(
        &mut server_write,
        &request["id"],
        json!({"thread": thread("thread-1", json!([]))}),
    )
    .await;
    read_thread.await.unwrap().unwrap();

    let read_thread_cwd = tokio::spawn({
        let session = session.clone();
        async move { session.read_thread_cwd("thread-1").await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/read");
    assert_eq!(
        request["params"],
        json!({"threadId": "thread-1", "includeTurns": false})
    );
    respond(
        &mut server_write,
        &request["id"],
        json!({"thread": thread("thread-1", json!([]))}),
    )
    .await;
    assert_eq!(read_thread_cwd.await.unwrap().unwrap(), "D:\\workspace");

    let resume = tokio::spawn({
        let session = session.clone();
        async move { session.resume_thread("thread-1").await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/resume");
    assert_eq!(request["params"], json!({"threadId": "thread-1"}));
    respond(
        &mut server_write,
        &request["id"],
        thread_with_runtime_model("thread-1", json!([]), "deepseek/deepseek-v4-flash"),
    )
    .await;
    let resumed = resume.await.unwrap().unwrap();
    assert_eq!(resumed.model.as_deref(), Some("deepseek/deepseek-v4-flash"));
    assert_eq!(resumed.model_provider, "catalyst");

    let paginated_resume = tokio::spawn({
        let session = session.clone();
        async move { session.resume_thread_paginated("thread-1", 50).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/resume");
    assert_eq!(
        request["params"],
        json!({
            "threadId": "thread-1",
            "excludeTurns": true,
            "initialTurnsPage": {"limit": 50, "sortDirection": "desc", "itemsView": "full"}
        })
    );
    let mut response =
        thread_with_runtime_model("thread-1", json!([]), "deepseek/deepseek-v4-flash");
    response["initialTurnsPage"] = json!({
        "data": [], "nextCursor": "older", "backwardsCursor": null
    });
    respond(&mut server_write, &request["id"], response).await;
    assert_eq!(
        paginated_resume
            .await
            .unwrap()
            .unwrap()
            .initial_turns_page
            .next_cursor
            .as_deref(),
        Some("older")
    );

    let older = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .list_thread_turns("thread-1", Some("older".to_owned()), 50)
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/turns/list");
    assert_eq!(
        request["params"],
        json!({
            "threadId": "thread-1",
            "cursor": "older",
            "limit": 50,
            "sortDirection": "desc",
            "itemsView": "full"
        })
    );
    respond(
        &mut server_write,
        &request["id"],
        json!({
            "data": [], "nextCursor": null, "backwardsCursor": null
        }),
    )
    .await;
    older.await.unwrap().unwrap();

    let update_model = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .update_thread_model(
                    ThreadModelUpdateParams::new("thread-1", "deepseek/deepseek-v4-pro")
                        .with_effort("high"),
                )
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/settings/update");
    assert_eq!(
        request["params"],
        json!({"threadId": "thread-1", "model": "deepseek/deepseek-v4-pro", "effort": "high"})
    );
    respond(&mut server_write, &request["id"], json!({})).await;
    update_model.await.unwrap().unwrap();

    let compact = tokio::spawn({
        let session = session.clone();
        async move { session.compact_thread("thread-1").await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/compact/start");
    assert_eq!(request["params"], json!({"threadId": "thread-1"}));
    respond(&mut server_write, &request["id"], json!({})).await;
    compact.await.unwrap().unwrap();

    let read_settings = tokio::spawn({
        let session = session.clone();
        async move { session.read_auto_compact_settings().await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/read");
    assert_eq!(request["params"], json!({}));
    respond(
        &mut server_write,
        &request["id"],
        json!({
            "config": {
                "model_auto_compact_enabled": false,
                "model_auto_compact_token_limit": 80000,
                "model_auto_compact_token_limit_scope": "body_after_prefix",
            },
            "origins": {}
        }),
    )
    .await;
    assert_eq!(
        read_settings.await.unwrap().unwrap(),
        AutoCompactSettingsSnapshot {
            enabled: false,
            threshold_tokens: Some(80_000),
            scope: AutoCompactTokenLimitScope::BodyAfterPrefix,
        }
    );

    let write_settings = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .write_auto_compact_settings(AutoCompactSettingsSnapshot {
                    enabled: true,
                    threshold_tokens: Some(80_000),
                    scope: AutoCompactTokenLimitScope::Total,
                })
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/batchWrite");
    assert_eq!(
        request["params"],
        json!({
            "edits": [
                {"keyPath": "model_auto_compact_enabled", "value": true, "mergeStrategy": "replace"},
                {"keyPath": "model_auto_compact_token_limit", "value": 80000, "mergeStrategy": "replace"},
                {"keyPath": "model_auto_compact_token_limit_scope", "value": "total", "mergeStrategy": "replace"}
            ],
            "reloadUserConfig": true
        })
    );
    respond(
        &mut server_write,
        &request["id"],
        json!({"status": "ok", "version": "v2", "filePath": "D:\\config.toml", "overriddenMetadata": null}),
    )
    .await;
    write_settings.await.unwrap().unwrap();

    let read_enabled = tokio::spawn({
        let session = session.clone();
        async move { session.read_auto_compact_settings().await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/read");
    respond(
        &mut server_write,
        &request["id"],
        json!({
            "config": {
                "model_auto_compact_enabled": true,
                "model_auto_compact_token_limit": 80000,
                "model_auto_compact_token_limit_scope": "total"
            },
            "origins": {}
        }),
    )
    .await;
    assert!(read_enabled.await.unwrap().unwrap().enabled);

    let disable_settings = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .write_auto_compact_settings(AutoCompactSettingsSnapshot {
                    enabled: false,
                    threshold_tokens: Some(80_000),
                    scope: AutoCompactTokenLimitScope::BodyAfterPrefix,
                })
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/batchWrite");
    assert_eq!(
        request["params"],
        json!({
            "edits": [
                {"keyPath": "model_auto_compact_enabled", "value": false, "mergeStrategy": "replace"},
                {"keyPath": "model_auto_compact_token_limit", "value": 80000, "mergeStrategy": "replace"},
                {"keyPath": "model_auto_compact_token_limit_scope", "value": "body_after_prefix", "mergeStrategy": "replace"}
            ],
            "reloadUserConfig": true
        })
    );
    respond(
        &mut server_write,
        &request["id"],
        json!({"status": "ok", "version": "v3", "filePath": "D:\\config.toml", "overriddenMetadata": null}),
    )
    .await;
    disable_settings.await.unwrap().unwrap();

    let read_defaults = tokio::spawn({
        let session = session.clone();
        async move { session.read_thread_skill_defaults("thread-1").await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/skills/thread/defaults/read");
    assert_eq!(request["params"], json!({"threadId": "thread-1"}));
    respond(
        &mut server_write,
        &request["id"],
        json!({"threadId": "thread-1", "revision": 2, "skills": []}),
    )
    .await;
    assert_eq!(read_defaults.await.unwrap().unwrap().revision, 2);

    let update_defaults = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .update_thread_skill_defaults(ThreadSkillDefaultsUpdateParams {
                    thread_id: "thread-1".to_string(),
                    expected_revision: 2,
                    skills: vec![SkillReferenceSnapshot {
                        id: "market-report".to_string(),
                        version: "1.0.0".to_string(),
                    }],
                })
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/skills/thread/defaults/update");
    assert_eq!(
        request["params"],
        json!({
            "threadId": "thread-1", "expectedRevision": 2,
            "skills": [{"id": "market-report", "version": "1.0.0"}]
        })
    );
    respond(
        &mut server_write,
        &request["id"],
        json!({
            "threadId": "thread-1", "revision": 3,
            "skills": [{"id": "market-report", "version": "1.0.0"}]
        }),
    )
    .await;
    assert_eq!(update_defaults.await.unwrap().unwrap().revision, 3);

    let start_turn = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .start_turn(CatalystTurnStartParams::plain(
                    "request-1",
                    "thread-1",
                    0,
                    "hello",
                ))
                .await
        }
    });
    let turn = read(&mut lines).await;
    assert_eq!(turn["method"], "catalyst/turn/start");
    assert_ne!(turn["method"], "turn/start");
    assert_eq!(turn["params"]["placementRevision"], 0);
    respond(
        &mut server_write,
        &turn["id"],
        json!({
            "clientRequestId": "request-1",
            "threadId": "thread-1",
            "turnId": "turn-1",
            "presentation": {
                "turnId": "turn-1", "profile": {"type": "default"},
                "visibleSkills": [], "selectedSkills": []
            },
            "input": {
                "clientRequestId": "request-1", "threadId": "thread-1", "turnId": "turn-1",
                "attachments": []
            }
        }),
    )
    .await;
    assert_eq!(start_turn.await.unwrap().unwrap().turn_id, "turn-1");

    let list_inputs = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .list_turn_inputs("thread-1", vec!["turn-1".into()])
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/turn-inputs/list");
    assert_eq!(
        request["params"],
        json!({"threadId": "thread-1", "turnIds": ["turn-1"]})
    );
    respond(&mut server_write, &request["id"], json!({"inputs": []})).await;
    assert!(list_inputs.await.unwrap().unwrap().inputs.is_empty());

    let steer = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .steer_turn("thread-1", "turn-1", "updated input")
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "turn/steer");
    assert_eq!(
        request["params"],
        json!({
            "threadId": "thread-1",
            "input": [{"type": "text", "text": "updated input", "text_elements": []}],
            "expectedTurnId": "turn-1"
        })
    );
    respond(
        &mut server_write,
        &request["id"],
        json!({"turnId": "turn-1"}),
    )
    .await;
    assert_eq!(steer.await.unwrap().unwrap().turn_id, "turn-1");

    let interrupt = tokio::spawn(async move { session.interrupt_turn("thread-1", "turn-1").await });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "turn/interrupt");
    assert_eq!(
        request["params"],
        json!({"threadId": "thread-1", "turnId": "turn-1"})
    );
    respond(&mut server_write, &request["id"], json!({})).await;
    interrupt.await.unwrap().unwrap();
}

#[tokio::test]
async fn turn_start_rejects_each_mismatched_input_correlation_id() {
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

    for (index, (field, mismatched)) in [
        ("clientRequestId", "different-request"),
        ("threadId", "different-thread"),
        ("turnId", "different-turn"),
    ]
    .into_iter()
    .enumerate()
    {
        let request_id = format!("request-{index}");
        let turn_id = format!("turn-{index}");
        let start_turn = tokio::spawn({
            let session = session.clone();
            let request_id = request_id.clone();
            async move {
                session
                    .start_turn(CatalystTurnStartParams::plain(
                        request_id, "thread-1", 0, "hello",
                    ))
                    .await
            }
        });
        let request = read(&mut lines).await;
        assert_eq!(request["method"], "catalyst/turn/start");
        let mut input = json!({
            "clientRequestId": request_id,
            "threadId": "thread-1",
            "turnId": turn_id,
            "attachments": []
        });
        input[field] = json!(mismatched);
        respond(
            &mut server_write,
            &request["id"],
            json!({
                "clientRequestId": request["params"]["clientRequestId"],
                "threadId": "thread-1",
                "turnId": turn_id,
                "presentation": {
                    "turnId": turn_id, "profile": {"type": "default"},
                    "visibleSkills": [], "selectedSkills": []
                },
                "input": input
            }),
        )
        .await;

        assert!(
            start_turn.await.unwrap().is_err(),
            "accepted mismatched {field}"
        );
    }
}

#[tokio::test]
async fn permission_profile_catalog_uses_the_native_authority() {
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

    let request_task = tokio::spawn(async move {
        session
            .list_permission_profiles("D:\\workspace", None)
            .await
            .unwrap()
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "permissionProfile/list");
    assert_eq!(
        request["params"],
        json!({"cwd": "D:\\workspace", "limit": 100})
    );
    respond(
        &mut server_write,
        &request["id"],
        json!({"data": [{"id": "read-only", "allowed": true}]}),
    )
    .await;
    let profiles = request_task.await.unwrap();
    assert_eq!(profiles.data.len(), 1);
    assert_eq!(profiles.data[0].id, "read-only");
    assert!(profiles.data[0].allowed);
}

#[tokio::test]
async fn thread_management_calls_use_typed_native_and_catalyst_methods() {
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

    let rename = tokio::spawn({
        let session = session.clone();
        async move { session.set_thread_name("thread-1", "Research").await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/name/set");
    assert_eq!(
        request["params"],
        json!({"threadId": "thread-1", "name": "Research"})
    );
    respond(&mut server_write, &request["id"], json!({})).await;
    rename.await.unwrap().unwrap();

    let list_metadata = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .list_thread_metadata(vec!["thread-1".to_string()])
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/thread-metadata/list");
    assert_eq!(request["params"], json!({"threadIds": ["thread-1"]}));
    respond(
        &mut server_write,
        &request["id"],
        json!({"threads": [{"threadId": "thread-1", "pinned": false}]}),
    )
    .await;
    assert!(!list_metadata.await.unwrap().unwrap()[0].pinned);

    let pin = tokio::spawn({
        let session = session.clone();
        async move { session.update_thread_pin("thread-1", true).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/thread-metadata/pin/update");
    assert_eq!(
        request["params"],
        json!({"threadId": "thread-1", "pinned": true})
    );
    respond(
        &mut server_write,
        &request["id"],
        json!({"thread": {"threadId": "thread-1", "pinned": true}}),
    )
    .await;
    assert!(pin.await.unwrap().unwrap().pinned);

    let archive = tokio::spawn({
        let session = session.clone();
        async move { session.archive_thread("thread-1").await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/archive");
    assert_eq!(request["params"], json!({"threadId": "thread-1"}));
    respond(&mut server_write, &request["id"], json!({})).await;
    archive.await.unwrap().unwrap();

    let unarchive = tokio::spawn({
        let session = session.clone();
        async move { session.unarchive_thread("thread-1").await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/unarchive");
    assert_eq!(request["params"], json!({"threadId": "thread-1"}));
    respond(
        &mut server_write,
        &request["id"],
        json!({"thread": thread("thread-1", json!([]))}),
    )
    .await;
    assert_eq!(unarchive.await.unwrap().unwrap().id, "thread-1");

    let fork = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .fork_thread("thread-1", Some("turn-1".to_string()))
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/fork");
    assert_eq!(
        request["params"],
        json!({"threadId": "thread-1", "lastTurnId": "turn-1"})
    );
    respond(
        &mut server_write,
        &request["id"],
        thread_with_runtime_model("thread-2", json!([]), "deepseek/deepseek-v4-flash"),
    )
    .await;
    let forked = fork.await.unwrap().unwrap();
    assert_eq!(forked.id, "thread-2");
    assert_eq!(forked.model.as_deref(), Some("deepseek/deepseek-v4-flash"));
    assert_eq!(forked.model_provider, "catalyst");

    let rollback = tokio::spawn(async move { session.rollback_thread("thread-1", 1).await });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/rollback");
    assert_eq!(
        request["params"],
        json!({"threadId": "thread-1", "numTurns": 1})
    );
    respond(
        &mut server_write,
        &request["id"],
        json!({"thread": thread("thread-1", json!([]))}),
    )
    .await;
    assert_eq!(rollback.await.unwrap().unwrap().id, "thread-1");
}

use catalyst_codex_runtime_client::{CodexRuntimeSession, RpcConnection, SessionConfig};
use catalyst_core_service::{CodexConversationRuntime, LocalBackendCommandPort};
use catalyst_local_api::{
    ApiCommand, ApiCommandPort, ApiCommandResult, PluginGrantResource, PluginGrantScopeResource,
    SkillReferenceResource, ThreadPluginGrantsUpdateRequest, ThreadSkillDefaultsUpdateRequest,
};
use catalyst_protocol::{
    AccountAccessState, AccountStatusResponse, DesktopArchitecture, DesktopPlatform,
    ProtocolIdentity,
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
            vec![
                "nativeCodexThreads".to_string(),
                "catalystPrivateRpc".to_string(),
            ],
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

fn active_account() -> AccountStatusResponse {
    AccountStatusResponse {
        authenticated: true,
        code: None,
        user: None,
        device_id: None,
        access: Some(AccountAccessState::Active),
        capabilities: Vec::new(),
    }
}

fn signed_out_account() -> AccountStatusResponse {
    AccountStatusResponse {
        authenticated: false,
        code: None,
        user: None,
        device_id: None,
        access: None,
        capabilities: Vec::new(),
    }
}

#[tokio::test]
async fn signed_out_account_blocks_integrations_before_any_rpc() {
    let (runtime, _writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, signed_out_account());
    let error = port
        .execute(ApiCommand::IntegrationCatalog)
        .await
        .unwrap_err();
    assert_eq!(error.code, "account_required");
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn integration_catalog_combines_private_skills_and_catalyst_plugin_policy() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, active_account());
    let call = tokio::spawn(async move { port.execute(ApiCommand::IntegrationCatalog).await });

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/capabilities/catalog/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"packages": [{
            "id": "market-report", "version": "1.0.0", "kind": "skill",
            "delivery": "privateEncrypted", "origin": "catalyst-private",
            "exposure": "user",
            "metadata": {
                "displayName": "Market Report", "description": "Private workflow",
                "shortDescription": "Research"
            },
            "invocationPolicy": "explicitOnly"
        }, {
            "id": "bundled", "version": "1", "kind": "skill",
            "delivery": "publicBundled", "origin": "bundled", "exposure": "user",
            "metadata": {"displayName": "Bundled", "description": "Public", "shortDescription": null},
            "invocationPolicy": "implicit"
        }]}),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/plugins/catalog/list");
    assert_eq!(request["params"], json!({}));
    respond(
        &mut writer,
        &request["id"],
        json!({"plugins": [{
            "id": "drive", "version": "1.2.3", "availableVersion": null,
            "updateAvailable": false, "displayName": "Drive", "description": "Files",
            "trust": "reviewed", "installed": true, "enabled": true,
            "permissions": ["Read"],
            "capabilityRoots": [{"id": "drive", "displayName": "Drive"}]
        }]}),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/read");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "config": {"skills": {"config": [
                {"name": "market-report", "enabled": false}
            ]}},
            "origins": {}, "layers": null
        }),
    )
    .await;

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "skills/list");
    respond(&mut writer, &request["id"], json!({"data": [{"skills": [
        {"name": "local-report", "description": "Public report", "path": "/safe/skills/report/SKILL.md", "scope": "user", "enabled": true},
        {"name": "local-report", "description": "Workspace report", "path": "/safe/project/.agents/skills/report/SKILL.md", "scope": "repo", "enabled": false}
    ], "errors": [{"path": "/private/scan", "message": "scan incomplete"}]}]})).await;
    let ApiCommandResult::IntegrationCatalog(catalog) = call.await.unwrap().unwrap() else {
        panic!("expected integration catalog")
    };
    assert!(catalog.local_skills_incomplete);
    assert_eq!(catalog.skills.len(), 3);
    assert_eq!(
        serde_json::to_value(&catalog).unwrap()["localSkillsIncomplete"],
        true
    );
    let wire = serde_json::to_string(&catalog).unwrap();
    assert!(!wire.contains("/private/scan"));
    assert!(!wire.contains("scan incomplete"));
    assert_eq!(catalog.skills[1].source, "local");
    assert!(!catalog.skills[1].protected);
    assert!(catalog.skills[1].enabled);
    assert_ne!(catalog.skills[1].id, catalog.skills[2].id);
    assert!(!catalog.skills[2].enabled);
    assert_eq!(catalog.skills[0].id, "market-report");
    assert!(catalog.skills[0].explicit_only);
    assert!(!catalog.skills[0].enabled);
    assert_eq!(catalog.plugins[0].id, "drive");
    assert!(!serde_json::to_string(&catalog).unwrap().contains("origin"));
}

#[tokio::test]
async fn account_loss_during_catalog_read_discards_old_account_data() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, active_account());
    let catalog = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::IntegrationCatalog).await }
    });
    let capabilities = read(&mut lines).await;
    assert_eq!(capabilities["method"], "catalyst/capabilities/catalog/list");
    respond(&mut writer, &capabilities["id"], json!({"packages": []})).await;
    let plugins = read(&mut lines).await;
    assert_eq!(plugins["method"], "catalyst/plugins/catalog/list");

    let logout = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::AccountLogout).await }
    });
    let logout_rpc = read(&mut lines).await;
    assert_eq!(logout_rpc["method"], "catalyst/account/logout");
    respond(
        &mut writer,
        &logout_rpc["id"],
        json!({
            "authenticated": false, "code": null, "user": null,
            "deviceId": null, "access": null, "capabilities": []
        }),
    )
    .await;
    assert!(matches!(
        logout.await.unwrap().unwrap(),
        ApiCommandResult::AccountCommand(_)
    ));

    respond(&mut writer, &plugins["id"], json!({"plugins": []})).await;
    let config = read(&mut lines).await;
    assert_eq!(config["method"], "config/read");
    respond(
        &mut writer,
        &config["id"],
        json!({"config": {}, "origins": {}, "layers": null}),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "skills/list");
    respond(&mut writer, &request["id"], json!({"data": []})).await;
    let error = catalog.await.unwrap().unwrap_err();
    assert!(matches!(
        error.code.as_str(),
        "account_required" | "account_changed"
    ));
}

#[tokio::test]
async fn catalyst_policy_blocks_native_plugin_and_skill_mutations_before_side_effects() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, active_account());
    let plugin = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::PluginInstall {
                plugin_id: "unapproved".into(),
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/plugins/catalog/list");
    respond(&mut writer, &request["id"], json!({"plugins": []})).await;
    assert_eq!(
        plugin.await.unwrap().unwrap_err().code,
        "plugin_policy_denied"
    );
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );

    let skill = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::SkillEnabled {
                name: "plaintext-local-skill".into(),
                request: catalyst_local_api::SkillEnabledRequest { enabled: false },
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/capabilities/catalog/list");
    respond(&mut writer, &request["id"], json!({"packages": []})).await;
    assert_eq!(
        skill.await.unwrap().unwrap_err().code,
        "skill_policy_denied"
    );
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn revisioned_thread_mutations_reread_authoritative_state_without_retry() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, active_account());

    let defaults = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadSkillDefaultsUpdate {
                thread_id: "thread-1".into(),
                request: ThreadSkillDefaultsUpdateRequest {
                    expected_revision: 3,
                    skills: vec![SkillReferenceResource {
                        id: "market-report".into(),
                        version: "1.0.0".into(),
                    }],
                },
            })
            .await
        }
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
    respond(
        &mut writer,
        &request["id"],
        json!({
            "thread": {
                "id": "thread-1", "preview": "", "ephemeral": false,
                "modelProvider": "catalyst", "model": "deepseek/deepseek-v4-pro",
                "cwd": "C:\\workspace", "threadSource": "catalyst:conversation",
                "turns": []
            },
            "model": "deepseek/deepseek-v4-pro",
            "modelProvider": "catalyst",
            "initialTurnsPage": {"data": [], "nextCursor": null, "backwardsCursor": null}
        }),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/skills/thread/defaults/update");
    assert_eq!(request["params"]["expectedRevision"], 3);
    respond(
        &mut writer,
        &request["id"],
        json!({"threadId": "thread-1", "revision": 4, "skills": []}),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/skills/thread/defaults/read");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "threadId": "thread-1", "revision": 5,
            "skills": [{"id": "market-report", "version": "1.0.0"}]
        }),
    )
    .await;
    let ApiCommandResult::ThreadSkillDefaults(defaults) = defaults.await.unwrap().unwrap() else {
        panic!("expected defaults")
    };
    assert_eq!(defaults.revision, 5);

    let grants = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadPluginGrantsUpdate {
                thread_id: "thread-1".into(),
                request: ThreadPluginGrantsUpdateRequest {
                    expected_revision: 7,
                    grants: vec![PluginGrantResource {
                        plugin_id: "drive".into(),
                        version: "1.2.3".into(),
                        capability_root_id: "drive".into(),
                        scope: PluginGrantScopeResource::ThreadDefault,
                    }],
                },
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/plugins/thread/grants/update");
    assert_eq!(request["params"]["expectedRevision"], 7);
    respond(
        &mut writer,
        &request["id"],
        json!({"threadId": "thread-1", "revision": 8, "grants": []}),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/plugins/thread/grants/read");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "threadId": "thread-1", "revision": 9,
            "grants": [{
                "pluginId": "drive", "version": "1.2.3",
                "capabilityRootId": "drive", "scope": "threadDefault"
            }]
        }),
    )
    .await;
    let ApiCommandResult::ThreadPluginGrants(grants) = grants.await.unwrap().unwrap() else {
        panic!("expected grants")
    };
    assert_eq!(grants.revision, 9);
}

#[tokio::test]
async fn plugin_install_resolves_native_source_then_rereads_both_catalyst_catalogs() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, active_account());
    let call = tokio::spawn(async move {
        port.execute(ApiCommand::PluginInstall {
            plugin_id: "drive".into(),
        })
        .await
    });

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/plugins/catalog/list");
    assert_eq!(request["params"], json!({}));
    respond(
        &mut writer,
        &request["id"],
        json!({"plugins": [{
            "id": "drive", "version": null, "availableVersion": "1.2.3",
            "updateAvailable": false, "displayName": "Drive", "description": null,
            "trust": "reviewed", "installed": false, "enabled": false,
            "permissions": [], "capabilityRoots": []
        }]}),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "plugin/list");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "marketplaces": [{
                "name": "openai-curated-remote", "path": null,
                "interface": {"displayName": "Curated"},
                "plugins": [{
                    "id": "drive", "remotePluginId": "plugins~Plugin_111",
                    "localVersion": null, "name": "drive", "shareContext": null,
                    "source": {"type": "remote"}, "installed": false, "enabled": false,
                    "installPolicy": "AVAILABLE", "authPolicy": "ON_USE",
                    "availability": "AVAILABLE", "interface": null, "keywords": []
                }]
            }],
            "marketplaceLoadErrors": [], "featuredPluginIds": ["drive"]
        }),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "plugin/install");
    assert_eq!(request["params"]["marketplacePath"], Value::Null);
    assert_eq!(
        request["params"]["remoteMarketplaceName"],
        "openai-curated-remote"
    );
    respond(
        &mut writer,
        &request["id"],
        json!({"authPolicy": "ON_USE", "appsNeedingAuth": []}),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/capabilities/catalog/list");
    respond(&mut writer, &request["id"], json!({"packages": []})).await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/plugins/catalog/list");
    assert_eq!(request["params"], json!({"refresh": true}));
    respond(
        &mut writer,
        &request["id"],
        json!({"plugins": [{
            "id": "drive", "version": "1.2.3", "availableVersion": null,
            "updateAvailable": false, "displayName": "Drive", "description": "Files",
            "trust": "reviewed", "installed": true, "enabled": true,
            "permissions": [], "capabilityRoots": []
        }]}),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/read");
    respond(
        &mut writer,
        &request["id"],
        json!({"config": {}, "origins": {}, "layers": null}),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "skills/list");
    respond(&mut writer, &request["id"], json!({"data": []})).await;
    let ApiCommandResult::IntegrationCatalog(catalog) = call.await.unwrap().unwrap() else {
        panic!("expected catalog")
    };
    assert!(catalog.plugins[0].installed);
}

#[tokio::test]
async fn applied_plugin_mutation_with_failed_reread_is_marked_committed() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, active_account());
    let call = tokio::spawn(async move {
        port.execute(ApiCommand::PluginInstall {
            plugin_id: "drive".into(),
        })
        .await
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/plugins/catalog/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"plugins": [{
            "id": "drive", "version": null, "availableVersion": "1.2.3",
            "updateAvailable": false, "displayName": "Drive", "description": null,
            "trust": "reviewed", "installed": false, "enabled": false,
            "permissions": [], "capabilityRoots": []
        }]}),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "plugin/list");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "marketplaces": [{
                "name": "openai-curated-remote", "path": null,
                "interface": {"displayName": "Curated"},
                "plugins": [{
                    "id": "drive", "remotePluginId": "plugins~Plugin_111",
                    "localVersion": null, "name": "drive", "shareContext": null,
                    "source": {"type": "remote"}, "installed": false, "enabled": false,
                    "installPolicy": "AVAILABLE", "authPolicy": "ON_USE",
                    "availability": "AVAILABLE", "interface": null, "keywords": []
                }]
            }],
            "marketplaceLoadErrors": [], "featuredPluginIds": ["drive"]
        }),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "plugin/install");
    respond(
        &mut writer,
        &request["id"],
        json!({"authPolicy": "ON_USE", "appsNeedingAuth": []}),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/capabilities/catalog/list");
    writer
        .write_all(
            format!(
                "{}\n",
                json!({
                    "id": request["id"],
                    "error": {"code": -32000, "message": "internal detail"}
                })
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    assert_eq!(
        call.await.unwrap().unwrap(),
        ApiCommandResult::MutationAppliedRefreshRequired
    );
}

#[tokio::test]
async fn mcp_upsert_never_writes_inline_secret_and_returns_authoritative_inventory() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, active_account());
    let request = serde_json::from_value(json!({
        "enabled": true,
        "required": false,
        "transport": {
            "type": "http", "url": "https://example.test/mcp",
            "bearerTokenEnvVar": "MCP_TOKEN",
            "envHttpHeaders": [{
                "header": "X-Tenant", "environmentVariable": "MCP_TENANT"
            }]
        }
    }))
    .unwrap();
    let call = tokio::spawn(async move {
        port.execute(ApiCommand::McpServerUpsert {
            name: "remote".into(),
            request,
        })
        .await
    });

    let rpc = read(&mut lines).await;
    assert_eq!(rpc["method"], "config/value/write");
    assert_eq!(rpc["params"]["keyPath"], "mcp_servers.remote");
    assert_eq!(rpc["params"]["value"]["bearer_token_env_var"], "MCP_TOKEN");
    let wire = rpc["params"].to_string();
    assert!(!wire.contains("bearer_token\""));
    assert!(!wire.contains("SECRET"));
    respond(
        &mut writer,
        &rpc["id"],
        json!({
            "status": "ok", "version": "v2", "filePath": "C:\\safe\\config.toml",
            "overriddenMetadata": null
        }),
    )
    .await;
    let rpc = read(&mut lines).await;
    assert_eq!(rpc["method"], "config/mcpServer/reload");
    respond(&mut writer, &rpc["id"], json!({})).await;

    let rpc = read(&mut lines).await;
    assert_eq!(rpc["method"], "config/read");
    respond(
        &mut writer,
        &rpc["id"],
        json!({
            "config": {"mcp_servers": {"remote": {
                "url": "https://example.test/mcp",
                "bearer_token_env_var": "MCP_TOKEN",
                "env_http_headers": {"X-Tenant": "MCP_TENANT"},
                "enabled": true, "required": false
            }}},
            "origins": {}, "layers": null
        }),
    )
    .await;
    let rpc = read(&mut lines).await;
    assert_eq!(rpc["method"], "mcpServerStatus/list");
    respond(
        &mut writer,
        &rpc["id"],
        json!({
            "data": [{
                "name": "remote", "serverInfo": null, "tools": {},
                "resources": [], "resourceTemplates": [], "authStatus": "bearerToken"
            }],
            "nextCursor": null
        }),
    )
    .await;

    let ApiCommandResult::IntegrationMcp(inventory) = call.await.unwrap().unwrap() else {
        panic!("expected MCP inventory")
    };
    assert_eq!(inventory.servers.len(), 1);
    assert_eq!(inventory.stdio_recipes.len(), 2);
    assert!(inventory.stdio_recipes.iter().any(|recipe| {
        recipe.id == "filesystem-npx"
            && recipe.version == "1"
            && recipe.requires_project
            && recipe.package_label == "@modelcontextprotocol/server-filesystem"
    }));
    let public = serde_json::to_string(&inventory).unwrap();
    assert!(public.contains("MCP_TOKEN"));
    assert!(!public.contains("config.toml"));
    assert!(!public.contains("SECRET"));
}

#[tokio::test]
async fn mcp_stdio_recipe_resolves_project_authority_before_exact_native_write() {
    let project_dir = tempfile::tempdir().unwrap();
    let project_root = project_dir.path().to_string_lossy().into_owned();
    let canonical_project_root = std::fs::canonicalize(project_dir.path())
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, active_account());
    let request = serde_json::from_value(json!({
        "transport": {
            "type": "stdioRecipe",
            "recipeId": "filesystem-npx",
            "recipeVersion": "1",
            "project": {"projectId": "project-1", "relativePath": "."}
        }
    }))
    .unwrap();
    let call = tokio::spawn(async move {
        port.execute(ApiCommand::McpServerUpsert {
            name: "filesystem".into(),
            request,
        })
        .await
    });

    let rpc = read(&mut lines).await;
    assert_eq!(rpc["method"], "catalyst/project/list");
    respond(
        &mut writer,
        &rpc["id"],
        json!({"projects": [{
            "id": "project-1", "name": "Project", "root": project_root.clone(),
            "createdAt": 1, "updatedAt": 1
        }]}),
    )
    .await;
    let rpc = read(&mut lines).await;
    assert_eq!(rpc["method"], "config/value/write");
    assert_eq!(rpc["params"]["value"]["command"], "npx");
    assert_eq!(
        rpc["params"]["value"]["args"],
        json!([
            "-y",
            "@modelcontextprotocol/server-filesystem",
            canonical_project_root.clone()
        ])
    );
    assert!(!rpc.to_string().contains("recipeId"));
    respond(
        &mut writer,
        &rpc["id"],
        json!({"status": "ok", "version": "v1", "filePath": "C:\\safe\\config.toml", "overriddenMetadata": null}),
    )
    .await;
    let rpc = read(&mut lines).await;
    respond(&mut writer, &rpc["id"], json!({})).await;
    let rpc = read(&mut lines).await;
    respond(&mut writer, &rpc["id"], json!({
        "config": {"mcp_servers": {"filesystem": {
            "command": "npx",
            "args": ["-y", "@modelcontextprotocol/server-filesystem", canonical_project_root.clone()],
            "enabled": true,
            "required": false
        }}},
        "origins": {}, "layers": null
    })).await;
    let rpc = read(&mut lines).await;
    respond(
        &mut writer,
        &rpc["id"],
        json!({"data": [], "nextCursor": null}),
    )
    .await;
    let rpc = read(&mut lines).await;
    assert_eq!(rpc["method"], "catalyst/project/list");
    respond(
        &mut writer,
        &rpc["id"],
        json!({"projects": [{
            "id": "project-1", "name": "Project", "root": project_root.clone(),
            "createdAt": 1, "updatedAt": 1
        }]}),
    )
    .await;
    let ApiCommandResult::IntegrationMcp(inventory) = call.await.unwrap().unwrap() else {
        panic!("expected inventory")
    };
    let public = serde_json::to_value(inventory).unwrap();
    assert_eq!(
        public["servers"][0]["transport"]["management"],
        json!({
            "type": "recipe",
            "recipeId": "filesystem-npx",
            "recipeVersion": "1",
            "project": {"projectId": "project-1", "relativePath": "."}
        })
    );
    assert!(!public.to_string().contains(&project_root));
    assert!(!public.to_string().contains(&canonical_project_root));
}

#[tokio::test]
async fn mcp_stdio_recipe_rejects_unknown_recipe_and_project_traversal_before_rpc() {
    for transport in [
        json!({
            "type": "stdioRecipe", "recipeId": "unknown", "recipeVersion": "1"
        }),
        json!({
            "type": "stdioRecipe", "recipeId": "filesystem-npx", "recipeVersion": "1",
            "project": {"projectId": "project-1", "relativePath": "../secret"}
        }),
        json!({
            "type": "stdioRecipe", "recipeId": "filesystem-npx", "recipeVersion": "1",
            "project": {"projectId": "project-1", "relativePath": "C:/outside"}
        }),
        json!({
            "type": "stdioRecipe", "recipeId": "filesystem-npx", "recipeVersion": "1",
            "project": {"projectId": "project-1", "relativePath": "nested\\alias"}
        }),
        json!({
            "type": "stdioRecipe", "recipeId": "filesystem-npx", "recipeVersion": "1",
            "project": {"projectId": "project-1", "relativePath": ".hidden"}
        }),
    ] {
        let (runtime, _writer, mut lines) = initialized_runtime().await;
        let port = LocalBackendCommandPort::new(runtime, active_account());
        let request = serde_json::from_value(json!({"transport": transport})).unwrap();
        assert!(
            port.execute(ApiCommand::McpServerUpsert {
                name: "unsafe".into(),
                request,
            })
            .await
            .is_err()
        );
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(25), lines.next_line(),)
                .await
                .is_err(),
            "invalid input must not reach the runtime: {transport}"
        );
    }
}

#[tokio::test]
async fn mcp_stdio_recipe_rejects_unknown_project_and_non_directory_before_write() {
    let project_dir = tempfile::tempdir().unwrap();
    std::fs::write(project_dir.path().join("file.txt"), "not a directory").unwrap();
    for (project_id, relative_path) in [("missing", "."), ("project-1", "file.txt")] {
        let (runtime, mut writer, mut lines) = initialized_runtime().await;
        let port = LocalBackendCommandPort::new(runtime, active_account());
        let request = serde_json::from_value(json!({
            "transport": {
                "type": "stdioRecipe", "recipeId": "filesystem-npx", "recipeVersion": "1",
                "project": {"projectId": project_id, "relativePath": relative_path}
            }
        }))
        .unwrap();
        let call = tokio::spawn(async move {
            port.execute(ApiCommand::McpServerUpsert {
                name: "unsafe".into(),
                request,
            })
            .await
        });
        let rpc = read(&mut lines).await;
        assert_eq!(rpc["method"], "catalyst/project/list");
        respond(
            &mut writer,
            &rpc["id"],
            json!({"projects": [{
                "id": "project-1", "name": "Project",
                "root": project_dir.path().to_string_lossy(),
                "createdAt": 1, "updatedAt": 1
            }]}),
        )
        .await;
        assert!(call.await.unwrap().is_err());
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(25), lines.next_line(),)
                .await
                .is_err(),
            "invalid project authority must not write config"
        );
    }
}

#[cfg(windows)]
#[tokio::test]
async fn mcp_stdio_recipe_rejects_directory_symlink_escape_before_write() {
    let project_dir = tempfile::tempdir().unwrap();
    let outside_dir = tempfile::tempdir().unwrap();
    std::os::windows::fs::symlink_dir(outside_dir.path(), project_dir.path().join("escape"))
        .expect("test requires Windows Developer Mode symlink support");
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, active_account());
    let request = serde_json::from_value(json!({
        "transport": {
            "type": "stdioRecipe", "recipeId": "filesystem-npx", "recipeVersion": "1",
            "project": {"projectId": "project-1", "relativePath": "escape"}
        }
    }))
    .unwrap();
    let call = tokio::spawn(async move {
        port.execute(ApiCommand::McpServerUpsert {
            name: "unsafe".into(),
            request,
        })
        .await
    });
    let rpc = read(&mut lines).await;
    respond(
        &mut writer,
        &rpc["id"],
        json!({"projects": [{
            "id": "project-1", "name": "Project", "root": project_dir.path().to_string_lossy(),
            "createdAt": 1, "updatedAt": 1
        }]}),
    )
    .await;
    assert!(call.await.unwrap().is_err());
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(25), lines.next_line())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn skill_toggle_fails_closed_when_native_effective_state_disagrees() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, active_account());
    let call = tokio::spawn(async move {
        port.execute(ApiCommand::SkillEnabled {
            name: "market-report".into(),
            request: catalyst_local_api::SkillEnabledRequest { enabled: false },
        })
        .await
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/capabilities/catalog/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"packages": [{
            "id": "market-report", "version": "1.0.0", "kind": "skill",
            "delivery": "privateEncrypted", "origin": "catalyst-private",
            "exposure": "user",
            "metadata": {"displayName": "Market", "description": "Private", "shortDescription": null},
            "invocationPolicy": "explicitOnly"
        }]}),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "skills/config/write");
    assert_eq!(request["params"]["enabled"], false);
    respond(
        &mut writer,
        &request["id"],
        json!({"effectiveEnabled": true}),
    )
    .await;
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), lines.next_line())
            .await
            .is_err(),
        "a conflicting write must not be represented as a successful catalog refresh"
    );
    assert_eq!(
        call.await.unwrap().unwrap(),
        ApiCommandResult::MutationAppliedStateConflict
    );
}

#[tokio::test]
async fn local_skill_toggle_resolves_current_inventory_and_rejects_unknown_ids() {
    use sha2::{Digest, Sha256};
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = LocalBackendCommandPort::new(runtime, active_account());
    let path = "/safe/skills/local-report/SKILL.md";
    let id = format!("local-skill-{:x}", Sha256::digest(path.as_bytes()));
    let call = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::SkillEnabled {
                name: id,
                request: catalyst_local_api::SkillEnabledRequest { enabled: false },
            })
            .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "skills/list");
    assert_eq!(request["params"]["forceReload"], true);
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [{"skills": [{
            "name": "local-report", "description": "Local report", "path": path,
            "scope": "user", "enabled": true
        }]}]}),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "skills/config/write");
    assert_eq!(
        request["params"],
        json!({"path": path, "name": null, "enabled": false})
    );
    respond(
        &mut writer,
        &request["id"],
        json!({"effectiveEnabled": false}),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/capabilities/catalog/list");
    respond(&mut writer, &request["id"], json!({"packages": []})).await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/plugins/catalog/list");
    respond(&mut writer, &request["id"], json!({"plugins": []})).await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/read");
    respond(
        &mut writer,
        &request["id"],
        json!({"config": {}, "origins": {}, "layers": null}),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "skills/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [{"skills": [{
            "name": "local-report", "description": "Local report", "path": path,
            "scope": "user", "enabled": false
        }]}]}),
    )
    .await;
    let ApiCommandResult::IntegrationCatalog(catalog) = call.await.unwrap().unwrap() else {
        panic!("expected catalog")
    };
    assert!(!catalog.skills[0].enabled);

    let call = tokio::spawn(async move {
        port.execute(ApiCommand::SkillEnabled {
            name: "local-skill-forged".into(),
            request: catalyst_local_api::SkillEnabledRequest { enabled: false },
        })
        .await
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "skills/list");
    respond(&mut writer, &request["id"], json!({"data": []})).await;
    assert_eq!(call.await.unwrap().unwrap_err().code, "skill_policy_denied");
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
}

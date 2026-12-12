use catalyst_codex_runtime_client::{CodexRuntimeSession, RpcConnection, SessionConfig};
use catalyst_protocol::{
    DesktopArchitecture, DesktopPlatform, McpHeaderEnvironmentVariable, McpServerConfigRequest,
    McpServerName, McpStdioRecipe, PluginGrantScope, PluginGrantSnapshot, ProtocolIdentity,
    ThreadPluginGrantsUpdateParams,
};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};

type Lines = tokio::io::Lines<BufReader<tokio::io::ReadHalf<DuplexStream>>>;
type Writer = tokio::io::WriteHalf<DuplexStream>;

async fn read(lines: &mut Lines) -> Value {
    serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap()
}

#[tokio::test]
async fn authoritative_recipes_compile_to_exact_native_string_arrays() {
    let (session, mut lines, mut writer) = session().await;
    let request_model = McpServerConfigRequest::stdio_recipe(
        "filesystem",
        McpStdioRecipe::FilesystemNpxV1,
        Some("C:\\safe\\project".into()),
    )
    .unwrap();
    let first_session = session.clone();
    let write = tokio::spawn(async move {
        first_session
            .write_mcp_server_config_value(request_model)
            .await
    });

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/value/write");
    assert_eq!(
        request["params"]["value"]["args"],
        json!([
            "-y",
            "@modelcontextprotocol/server-filesystem",
            "C:\\safe\\project"
        ])
    );
    respond(
        &mut writer,
        &request["id"],
        json!({"status": "ok", "version": "v1", "filePath": "C:\\safe\\config.toml", "overriddenMetadata": null}),
    )
    .await;
    write.await.unwrap().unwrap();

    let request_model =
        McpServerConfigRequest::stdio_recipe("fetch", McpStdioRecipe::FetchUvxV1, None).unwrap();
    let write =
        tokio::spawn(async move { session.write_mcp_server_config_value(request_model).await });
    let request = read(&mut lines).await;
    assert_eq!(request["params"]["value"]["command"], "uvx");
    assert_eq!(
        request["params"]["value"]["args"],
        json!(["mcp-server-fetch"])
    );
    respond(
        &mut writer,
        &request["id"],
        json!({"status": "ok", "version": "v1", "filePath": "C:\\safe\\config.toml", "overriddenMetadata": null}),
    )
    .await;
    write.await.unwrap().unwrap();
}

async fn respond(writer: &mut Writer, id: &Value, result: Value) {
    writer
        .write_all(format!("{}\n", json!({"id": id, "result": result})).as_bytes())
        .await
        .unwrap();
}

async fn session() -> (CodexRuntimeSession, Lines, Writer) {
    let identity = ProtocolIdentity::pinned();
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
            vec!["catalystPrivateRpc".to_string()],
        ),
    ));
    let mut lines = BufReader::new(server_read).lines();
    let request = read(&mut lines).await;
    respond(
        &mut server_write,
        &request["id"],
        json!({"userAgent": "test"}),
    )
    .await;
    assert_eq!(read(&mut lines).await["method"], "initialized");
    let request = read(&mut lines).await;
    respond(
        &mut server_write,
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
    (task.await.unwrap().unwrap(), lines, server_write)
}

#[tokio::test]
async fn catalyst_plugin_catalog_and_revisioned_grants_use_private_rpc() {
    let (session, mut lines, mut writer) = session().await;

    let catalog = tokio::spawn({
        let session = session.clone();
        async move { session.plugin_catalog().await }
    });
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
    assert_eq!(catalog.await.unwrap().unwrap().plugins[0].id, "drive");

    let refreshed_catalog = tokio::spawn({
        let session = session.clone();
        async move { session.refresh_plugin_catalog().await }
    });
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
            "permissions": ["Read"],
            "capabilityRoots": [{"id": "drive", "displayName": "Drive"}]
        }]}),
    )
    .await;
    assert_eq!(
        refreshed_catalog.await.unwrap().unwrap().plugins[0].id,
        "drive"
    );

    let read_grants = tokio::spawn({
        let session = session.clone();
        async move { session.read_thread_plugin_grants("thread-1").await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/plugins/thread/grants/read");
    assert_eq!(request["params"], json!({"threadId": "thread-1"}));
    respond(
        &mut writer,
        &request["id"],
        json!({"threadId": "thread-1", "revision": 2, "grants": []}),
    )
    .await;
    assert_eq!(read_grants.await.unwrap().unwrap().revision, 2);

    let update = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .update_thread_plugin_grants(ThreadPluginGrantsUpdateParams {
                    thread_id: "thread-1".into(),
                    expected_revision: 2,
                    grants: vec![PluginGrantSnapshot {
                        plugin_id: "drive".into(),
                        version: "1.2.3".into(),
                        capability_root_id: "drive".into(),
                        scope: PluginGrantScope::ThreadDefault,
                    }],
                })
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/plugins/thread/grants/update");
    assert_eq!(request["params"]["expectedRevision"], 2);
    respond(
        &mut writer,
        &request["id"],
        json!({
            "threadId": "thread-1", "revision": 3,
            "grants": [{
                "pluginId": "drive", "version": "1.2.3",
                "capabilityRootId": "drive", "scope": "threadDefault"
            }]
        }),
    )
    .await;
    assert_eq!(update.await.unwrap().unwrap().revision, 3);
}

#[tokio::test]
async fn plugin_install_resolves_a_unique_native_source_without_exposing_its_path() {
    let (session, mut lines, mut writer) = session().await;
    let install = tokio::spawn({
        let session = session.clone();
        async move { session.install_plugin_by_id("drive").await }
    });

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "plugin/list");
    assert_eq!(
        request["params"],
        json!({"cwds": null, "marketplaceKinds": null})
    );
    respond(
        &mut writer,
        &request["id"],
        json!({
            "marketplaces": [{
                "name": "openai-curated-remote",
                "path": null,
                "interface": {"displayName": "Curated"},
                "plugins": [{
                    "id": "drive",
                    "remotePluginId": "plugins~Plugin_111",
                    "localVersion": null,
                    "name": "drive",
                    "shareContext": null,
                    "source": {"type": "remote"},
                    "installed": false,
                    "enabled": false,
                    "installPolicy": "AVAILABLE",
                    "authPolicy": "ON_USE",
                    "availability": "AVAILABLE",
                    "interface": null,
                    "keywords": []
                }]
            }],
            "marketplaceLoadErrors": [],
            "featuredPluginIds": ["drive"]
        }),
    )
    .await;

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "plugin/install");
    assert_eq!(
        request["params"],
        json!({
            "marketplacePath": null,
            "remoteMarketplaceName": "openai-curated-remote",
            "pluginName": "drive"
        })
    );
    respond(
        &mut writer,
        &request["id"],
        json!({"authPolicy": "ON_USE", "appsNeedingAuth": []}),
    )
    .await;
    let outcome = install.await.unwrap().unwrap();
    assert_eq!(outcome.apps_needing_auth, 0);
}

#[tokio::test]
async fn mcp_inventory_accepts_absent_or_null_runtime_status() {
    // Adapter regression: current Runtime emits null outside a live thread;
    // earlier inventories omitted the field. The duplex fixture owns no live server.
    for runtime_status in [None, Some(Value::Null)] {
        let (session, mut lines, mut writer) = session().await;
        let statuses = tokio::spawn(async move { session.list_mcp_server_status(None).await });
        let request = read(&mut lines).await;
        let mut server = json!({
            "name": "filesystem", "pluginId": null, "serverInfo": null,
            "tools": {}, "resources": [], "resourceTemplates": [],
            "authStatus": "unsupported"
        });
        if let Some(status) = runtime_status {
            server["runtimeStatus"] = status;
        }
        respond(
            &mut writer,
            &request["id"],
            json!({"data": [server], "nextCursor": null}),
        )
        .await;
        let statuses = statuses.await.unwrap().unwrap();
        assert_eq!(statuses.len(), 1);
        assert_eq!(statuses[0].name, "filesystem");
        assert!(statuses[0].tool_names.is_empty());
    }
}

#[tokio::test]
async fn mcp_inventory_and_configuration_are_projected_without_secret_values() {
    let (session, mut lines, mut writer) = session().await;

    let statuses = tokio::spawn({
        let session = session.clone();
        async move { session.list_mcp_server_status(Some("thread-1")).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "mcpServerStatus/list");
    assert_eq!(
        request["params"],
        json!({
            "cursor": null, "limit": null, "detail": "toolsAndAuthOnly",
            "threadId": "thread-1"
        })
    );
    respond(
        &mut writer,
        &request["id"],
        json!({
            "data": [{
                "name": "filesystem",
                "runtimeStatus": "connected",
                "pluginId": "test-plugin",
                "serverInfo": {
                    "name": "filesystem-server", "title": "Filesystem", "version": "1.0.0",
                    "description": null, "icons": null, "websiteUrl": null
                },
                "tools": {
                    "read_file": {"description": "may contain untrusted text"},
                    "list_files": {"inputSchema": {"type": "object"}}
                },
                "resources": [], "resourceTemplates": [], "authStatus": "oauth"
            }],
            "nextCursor": null
        }),
    )
    .await;
    let statuses = statuses.await.unwrap().unwrap();
    assert_eq!(statuses[0].tool_names, vec!["list_files", "read_file"]);

    let configs = tokio::spawn({
        let session = session.clone();
        async move { session.read_mcp_server_configs().await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/read");
    assert_eq!(
        request["params"],
        json!({"includeLayers": false, "cwd": null})
    );
    respond(
        &mut writer,
        &request["id"],
        json!({
            "config": {
                "model": "catalyst-default",
                "mcp_servers": {
                    "filesystem": {
                        "command": "C:\\Users\\private-user\\bin\\sk-live-secret.exe",
                        "args": ["--token", "SECRET_ARGUMENT"],
                        "env": {"INLINE_SECRET": "SECRET_VALUE"},
                        "env_vars": ["WORKSPACE_ROOT"],
                        "environment_id": "local",
                        "enabled": true,
                        "required": false
                    }
                }
            },
            "origins": {},
            "layers": null
        }),
    )
    .await;
    let configs = configs.await.unwrap().unwrap();
    let public = serde_json::to_string(&configs).unwrap();
    assert!(public.contains("unmanaged stdio"));
    assert!(public.contains("INLINE_SECRET"));
    assert!(public.contains("WORKSPACE_ROOT"));
    assert!(!public.contains("private-user"));
    assert!(!public.contains("sk-live-secret"));
    assert!(!public.contains("SECRET_ARGUMENT"));
    assert!(!public.contains("SECRET_VALUE"));

    let request_model = McpServerConfigRequest::http(
        "remote",
        "https://example.test/mcp",
        Some("MCP_TOKEN".into()),
        vec![McpHeaderEnvironmentVariable {
            header: "X-Tenant".into(),
            environment_variable: "MCP_TENANT".into(),
        }],
    )
    .unwrap();
    let write = tokio::spawn({
        let session = session.clone();
        async move { session.write_mcp_server_config(request_model).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/value/write");
    assert_eq!(request["params"]["keyPath"], "mcp_servers.remote");
    assert_eq!(
        request["params"]["value"]["url"],
        "https://example.test/mcp"
    );
    assert_eq!(
        request["params"]["value"]["bearer_token_env_var"],
        "MCP_TOKEN"
    );
    assert_eq!(
        request["params"]["value"]["env_http_headers"]["X-Tenant"],
        "MCP_TENANT"
    );
    assert!(!request["params"].to_string().contains("bearer_token\""));
    respond(
        &mut writer,
        &request["id"],
        json!({
            "status": "ok", "version": "v2", "filePath": "C:\\safe\\config.toml",
            "overriddenMetadata": null
        }),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/mcpServer/reload");
    assert_eq!(request["params"], Value::Null);
    respond(&mut writer, &request["id"], json!({})).await;
    write.await.unwrap().unwrap();

    let oauth = tokio::spawn({
        let session = session.clone();
        async move { session.start_mcp_oauth("remote", Some("thread-1")).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "mcpServer/oauth/login");
    assert_eq!(
        request["params"],
        json!({
            "name": "remote", "threadId": "thread-1",
            "scopes": [], "timeoutSecs": null
        })
    );
    respond(
        &mut writer,
        &request["id"],
        json!({"authorizationUrl": "https://login.example.test/authorize?state=opaque"}),
    )
    .await;
    assert!(
        oauth
            .await
            .unwrap()
            .unwrap()
            .authorization_url
            .starts_with("https://")
    );

    let remove = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .remove_mcp_server(&McpServerName::parse("remote").unwrap())
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/value/write");
    assert_eq!(request["params"]["keyPath"], "mcp_servers.remote");
    assert_eq!(request["params"]["value"], Value::Null);
    respond(
        &mut writer,
        &request["id"],
        json!({
            "status": "ok", "version": "v3", "filePath": "C:\\safe\\config.toml",
            "overriddenMetadata": null
        }),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/mcpServer/reload");
    respond(&mut writer, &request["id"], json!({})).await;
    remove.await.unwrap().unwrap();
}

#[tokio::test]
async fn skill_enablement_uses_name_only_and_returns_effective_state() {
    let (session, mut lines, mut writer) = session().await;
    let update = tokio::spawn({
        let session = session.clone();
        async move { session.set_skill_enabled("market-report", false).await }
    });

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "skills/config/write");
    assert_eq!(
        request["params"],
        json!({"path": null, "name": "market-report", "enabled": false})
    );
    respond(
        &mut writer,
        &request["id"],
        json!({"effectiveEnabled": false}),
    )
    .await;
    assert!(!update.await.unwrap().unwrap());
}

#[tokio::test]
async fn explicit_mcp_reload_uses_the_native_reload_method() {
    let (session, mut lines, mut writer) = session().await;
    let reload = tokio::spawn({
        let session = session.clone();
        async move { session.reload_mcp_servers().await }
    });

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/mcpServer/reload");
    assert_eq!(request["params"], Value::Null);
    respond(&mut writer, &request["id"], json!({})).await;
    reload.await.unwrap().unwrap();
}

#[tokio::test]
async fn mcp_http_projection_fails_closed_on_inline_headers_and_invalid_env_names() {
    let (session, mut lines, mut writer) = session().await;
    let configs = tokio::spawn({
        let session = session.clone();
        async move { session.read_mcp_server_configs().await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/read");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "config": {"mcp_servers": {"remote": {
                "url": "https://example.test/mcp",
                "http_headers": {"Authorization": "Bearer INLINE_SECRET"},
                "bearer_token_env_var": "not-an-env-name",
                "enabled": true, "required": false
            }}},
            "origins": {}, "layers": null
        }),
    )
    .await;
    assert!(configs.await.unwrap().is_err());
}

#[tokio::test]
async fn oauth_authorization_url_rejects_userinfo_credentials() {
    let (session, mut lines, mut writer) = session().await;
    let oauth = tokio::spawn({
        let session = session.clone();
        async move { session.start_mcp_oauth("remote", None).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "mcpServer/oauth/login");
    respond(
        &mut writer,
        &request["id"],
        json!({"authorizationUrl": "https://user:secret@login.example.test/authorize"}),
    )
    .await;
    assert!(oauth.await.unwrap().is_err());
}

#[tokio::test]
async fn oauth_authorization_url_rejects_unknown_credential_or_ambiguous_parameters() {
    for authorization_url in [
        "https://login.example.test/authorize?client_secret=secret",
        "https://login.example.test/authorize?auth_token=token",
        "https://login.example.test/authorize?X-Amz-Credential=credential&X-Amz-Security-Token=token&X-Amz-Signature=signature",
        "https://login.example.test/authorize?client%5fsecret=secret",
        "https://login.example.test/authorize?state=first&state=second",
        "https://login.example.test/authorize?state=first&st%61te=second",
        "https://login.example.test/authorize?state=first#access_token=secret",
    ] {
        let (session, mut lines, mut writer) = session().await;
        let oauth = tokio::spawn({
            let session = session.clone();
            async move { session.start_mcp_oauth("remote", None).await }
        });
        let request = read(&mut lines).await;
        assert_eq!(request["method"], "mcpServer/oauth/login");
        respond(
            &mut writer,
            &request["id"],
            json!({"authorizationUrl": authorization_url}),
        )
        .await;
        assert!(oauth.await.unwrap().is_err(), "{authorization_url}");
    }
}

#[tokio::test]
async fn mcp_http_projection_rejects_query_and_fragment_endpoints() {
    for endpoint in [
        "https://example.test/mcp?X-Amz-Credential=credential",
        "https://example.test/mcp#auth_token=token",
    ] {
        let (session, mut lines, mut writer) = session().await;
        let configs = tokio::spawn({
            let session = session.clone();
            async move { session.read_mcp_server_configs().await }
        });
        let request = read(&mut lines).await;
        assert_eq!(request["method"], "config/read");
        respond(
            &mut writer,
            &request["id"],
            json!({
                "config": {"mcp_servers": {"remote": {
                    "url": endpoint, "enabled": true, "required": false
                }}},
                "origins": {}, "layers": null
            }),
        )
        .await;
        assert!(configs.await.unwrap().is_err(), "{endpoint}");
    }
}

#[tokio::test]
async fn private_skill_enablement_is_read_from_persistent_name_config_only() {
    let (session, mut lines, mut writer) = session().await;
    let enablement = tokio::spawn({
        let session = session.clone();
        async move { session.read_skill_enablement_by_name().await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/read");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "config": {"skills": {
                "bundled": {"enabled": true},
                "include_instructions": true,
                "config": [
                    {"name": "market-report", "enabled": false},
                    {"path": "C:\\private\\SKILL.md", "enabled": false}
                ]
            }},
            "origins": {}, "layers": null
        }),
    )
    .await;
    let enablement = enablement.await.unwrap().unwrap();
    assert_eq!(enablement.get("market-report"), Some(&false));
    assert_eq!(enablement.len(), 1);
    assert!(!format!("{enablement:?}").contains("private"));
}

#[tokio::test]
async fn null_private_skill_config_means_no_explicit_enablement() {
    let (session, mut lines, mut writer) = session().await;
    let enablement = tokio::spawn({
        let session = session.clone();
        async move { session.read_skill_enablement_by_name().await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/read");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "config": {"skills": null},
            "origins": {}, "layers": null
        }),
    )
    .await;

    assert!(enablement.await.unwrap().unwrap().is_empty());
}

#[tokio::test]
async fn local_skills_refreshes_disk_catalog_and_deduplicates_by_path_not_name() {
    let (session, mut lines, mut writer) = session().await;
    let call = tokio::spawn(async move { session.list_local_skills().await });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "skills/list");
    assert_eq!(request["params"], json!({"forceReload": true}));
    let first = json!({"name": "report", "description": "One", "path": "/one/SKILL.md", "scope": "user", "enabled": true});
    let second = json!({"name": "report", "description": "Two", "path": "/two/SKILL.md", "scope": "repo", "enabled": false,
        "interface": {"displayName": "Workspace Report", "shortDescription": "Brief"}});
    respond(
        &mut writer,
        &request["id"],
        json!({"data": [
            {"cwd": "/a", "skills": [first.clone(), second], "errors": []},
            {"cwd": "/b", "skills": [first], "errors": []}
        ]}),
    )
    .await;
    let skills = call.await.unwrap().unwrap();
    assert_eq!(skills.len(), 2);
    assert_ne!(skills[0].path, skills[1].path);
    assert_eq!(
        skills[1]
            .interface
            .as_ref()
            .unwrap()
            .display_name
            .as_deref(),
        Some("Workspace Report")
    );
    assert!(!skills[1].enabled);
}

#[tokio::test]
async fn local_skill_catalog_preserves_successes_and_reports_partial_inventory() {
    for (skills, errors, incomplete) in [
        (json!([]), None, false),
        (json!([]), Some(json!([])), false),
        (
            json!([]),
            Some(json!([{"path": "/skills", "message": "truncated"}])),
            true,
        ),
        (
            json!([
                {"name": "report", "description": "One", "path": "/one/SKILL.md", "scope": "user", "enabled": true},
                {"name": "report", "description": "Two", "path": "/two/SKILL.md", "scope": "repo", "enabled": false}
            ]),
            Some(json!([{"path": "/skills", "message": "truncated"}])),
            true,
        ),
    ] {
        let (session, mut lines, mut writer) = session().await;
        let call = tokio::spawn(async move { session.read_local_skill_catalog().await });
        let request = read(&mut lines).await;
        assert_eq!(request["params"], json!({"forceReload": true}));
        let mut entry = json!({"skills": skills.clone()});
        if let Some(errors) = errors {
            entry["errors"] = errors;
        }
        respond(
            &mut writer,
            &request["id"],
            json!({"data": [entry, {"skills": skills.clone(), "errors": []}]}),
        )
        .await;
        let catalog = call.await.unwrap().unwrap();
        assert_eq!(catalog.incomplete, incomplete);
        assert_eq!(catalog.skills.len(), skills.as_array().unwrap().len());
    }
}

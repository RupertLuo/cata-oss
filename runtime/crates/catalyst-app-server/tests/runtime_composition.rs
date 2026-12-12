use std::collections::BTreeSet;
use std::ffi::OsString;
use std::future::Future;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use catalyst_app_server::process_overrides;
use catalyst_runtime::browser::BrowserToolConfig;
use catalyst_runtime::config_overrides::catalyst_config_overrides;
use catalyst_runtime::prompts::CATALYST_BASE_INSTRUCTIONS;
use catalyst_runtime::test_support::TestProductRuntime;
use catalyst_runtime::test_support::fake_search_calls;
use catalyst_runtime::test_support::recorded_adapters;
use catalyst_runtime::test_support::recorded_provider_requests;
use catalyst_runtime::test_support::test_product_runtime;
use catalyst_runtime::test_support::test_product_runtime_with_private_skill_fixture;
use clap::Parser;
use codex_app_server::AppServerCli;
use codex_app_server::run_app_server_serve;
use codex_app_server_client::AppServerEvent;
use codex_app_server_client::RemoteAppServerClient;
use codex_app_server_client::RemoteAppServerConnectArgs;
use codex_app_server_client::RemoteAppServerEndpoint;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::JSONRPCRequest;
use codex_app_server_protocol::RequestId;
use codex_app_server_protocol::ServerNotification;
use codex_app_server_protocol::ThreadArchiveParams;
use codex_app_server_protocol::ThreadArchiveResponse;
use codex_app_server_protocol::ThreadReadParams;
use codex_app_server_protocol::ThreadReadResponse;
use codex_app_server_protocol::ThreadResumeParams;
use codex_app_server_protocol::ThreadResumeResponse;
use codex_app_server_protocol::ThreadSettingsUpdateParams;
use codex_app_server_protocol::ThreadSettingsUpdateResponse;
use codex_app_server_protocol::ThreadStartParams;
use codex_app_server_protocol::ThreadStartResponse;
use codex_app_server_protocol::ThreadUnarchiveParams;
use codex_app_server_protocol::ThreadUnarchiveResponse;
use codex_app_server_protocol::TurnStartParams;
use codex_app_server_protocol::TurnStartResponse;
use codex_app_server_protocol::UserInput;
use codex_arg0::Arg0DispatchPaths;
use codex_core::ThreadManagerRuntimeOptions;
use codex_extension_api::ExtensionData;
use codex_extension_api::ExtensionRegistryBuilder;
use codex_extension_api::RuntimeExtension;
use codex_extension_api::ToolName;
use codex_protocol::openai_models::ReasoningEffort;
use codex_skills_extension::SkillProvider;
use codex_skills_extension::SkillProviderSource;
use codex_skills_extension::catalog::SkillCatalog;
use codex_skills_extension::catalog::SkillProviderError;
use codex_skills_extension::catalog::SkillReadResult;
use codex_skills_extension::catalog::SkillSearchResult;
use codex_skills_extension::catalog::SkillSourceKind;
use codex_skills_extension::provider::SkillListQuery;
use codex_skills_extension::provider::SkillProviderFuture;
use codex_skills_extension::provider::SkillReadRequest;
use codex_skills_extension::provider::SkillSearchRequest;
use serde_json::Value;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

static CODEX_HOME_LOCK: Mutex<()> = Mutex::const_new(());
const EVENT_TIMEOUT: Duration = Duration::from_secs(30);

struct EmptySkillProvider;

impl SkillProvider for EmptySkillProvider {
    fn list(&self, _query: SkillListQuery) -> SkillProviderFuture<'_, SkillCatalog> {
        Box::pin(async { Ok(SkillCatalog::default()) })
    }

    fn read(&self, _request: SkillReadRequest) -> SkillProviderFuture<'_, SkillReadResult> {
        Box::pin(async { Err(SkillProviderError::new("empty provider")) })
    }

    fn search(&self, _request: SkillSearchRequest) -> SkillProviderFuture<'_, SkillSearchResult> {
        Box::pin(async { Ok(SkillSearchResult::default()) })
    }
}

#[test]
fn public_runtime_seams_accept_prompt_and_skill_provider() {
    let source = SkillProviderSource::new(
        SkillSourceKind::Custom("catalyst-private".to_string()),
        "catalyst-private",
        Arc::new(EmptySkillProvider),
    );
    let options = ThreadManagerRuntimeOptions::default()
        .with_required_base_instructions("Catalyst policy".to_string())
        .with_skill_provider(source);

    assert!(options.has_process_local_overrides());
}

#[test]
fn app_server_overrides_include_transport_catalog_and_tavily_extension() {
    let runtime = test_product_runtime();
    let home = tempfile::tempdir().unwrap();

    let overrides = process_overrides(&runtime, home.path().join("workspace.sqlite3")).unwrap();

    assert!(
        overrides
            .thread_manager_options()
            .has_http_transport_override()
    );
    assert!(
        overrides
            .thread_manager_options()
            .has_model_catalog_override()
    );
    assert_eq!(
        overrides
            .thread_manager_options()
            .skill_provider_sources()
            .len(),
        1
    );
    let tools = registered_tool_names(&overrides);
    for (namespace, name) in [
        ("catalyst_web", "run"),
        ("market_data", "query"),
        ("private_skills", "materialize"),
    ] {
        let expected = ToolName::namespaced(namespace, name);
        assert_eq!(
            tools.iter().filter(|tool| **tool == expected).count(),
            1,
            "required tool {expected:?} must be registered exactly once"
        );
    }
    assert!(!tools.contains(&ToolName::namespaced("catalyst_browser", "run")));
    assert_eq!(
        overrides
            .thread_manager_options()
            .required_base_instructions(),
        Some(CATALYST_BASE_INSTRUCTIONS)
    );
}

#[test]
fn app_server_registers_the_managed_market_data_tool() {
    let runtime = test_product_runtime();
    let mut builder = ExtensionRegistryBuilder::<codex_core::config::Config>::new();
    runtime.market_data_extension.install(&mut builder);
    let registry = builder.build();
    let session = ExtensionData::new("session");
    let thread = ExtensionData::new("thread");
    let tools = registry.tool_contributors()[0].tools(&session, &thread);

    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0].tool_name().name, "query");
}

#[test]
fn app_server_overrides_include_the_electron_browser_extension_when_configured() {
    let mut runtime = test_product_runtime();
    let config = BrowserToolConfig::from_values("http://127.0.0.1:32100", "test-token").unwrap();
    runtime.enable_browser_extension(config);
    let home = tempfile::tempdir().unwrap();

    let overrides = process_overrides(&runtime, home.path().join("workspace.sqlite3")).unwrap();

    let tools = registered_tool_names(&overrides);
    let browser = ToolName::namespaced("catalyst_browser", "run");
    assert_eq!(tools.iter().filter(|tool| **tool == browser).count(), 1);
}

// Install the production overrides, rather than a directly selected extension.
// Required tool identities detect missing/duplicate wiring without fixing the
// count of unrelated lifecycle contributions.
// Image tools require thread-start state; the existing image-capable-model test
// proves their final registration through the native lifecycle and request.
fn registered_tool_names(overrides: &codex_app_server::AppServerProcessOverrides) -> Vec<ToolName> {
    let mut builder = ExtensionRegistryBuilder::<codex_core::config::Config>::new();
    for extension in overrides.thread_manager_options().runtime_extensions() {
        extension.install(&mut builder);
    }
    let registry = builder.build();
    let session = ExtensionData::new("session");
    let thread = ExtensionData::new("thread");
    registry
        .tool_contributors()
        .iter()
        .flat_map(|contributor| contributor.tools(&session, &thread))
        .map(|tool| tool.tool_name())
        .collect()
}

#[test]
fn native_thread_update_switches_provider_for_the_next_turn() {
    run_on_large_stack(|| async {
        let runtime = test_product_runtime();
        runtime.queue_text_turn("first response");
        runtime.queue_text_turn("second response");
        let mut app = TestAppServer::start(&runtime).await.unwrap();

        let thread_id = app.start_thread("deepseek/deepseek-v4-pro").await.unwrap();
        app.start_turn_and_wait(&thread_id, "first").await.unwrap();
        app.update_model(&thread_id, "qwen/qwen3.8-max")
            .await
            .unwrap();
        app.start_turn_and_wait(&thread_id, "second").await.unwrap();

        assert_eq!(
            recorded_adapters(&runtime),
            ["deepseek-responses", "qwen-responses"]
        );
        app.shutdown().await.unwrap();
    });
}

#[test]
fn completed_capture_capability_matches_real_native_output_and_artifact_rpc() {
    run_on_large_stack(|| async {
        use sha2::{Digest, Sha256};
        let runtime = test_product_runtime();
        let home = Arc::new(tempfile::tempdir().unwrap());
        let html = b"<!doctype html><p>Synthetic native completion</p>";
        std::fs::write(home.path().join("result.html"), html).unwrap();
        std::fs::write(
            home.path().join("deck.pptx"),
            b"synthetic pptx snapshot bytes",
        )
        .unwrap();
        let facts = b"metric,value\nProfit,12\n";
        std::fs::write(home.path().join("facts.csv"), facts).unwrap();
        let reference = serde_json::json!({"version":1,"title":"Profit","quote":"12","source":{"type":"artifact","path":"facts.csv","digest":format!("{:x}",Sha256::digest(facts)),"table":{"row":2,"column":2}}});
        let numeric_link = format!(
            "[12 million](<cata-evidence:{}>)",
            percent_encoding::utf8_percent_encode(
                &reference.to_string(),
                percent_encoding::NON_ALPHANUMERIC
            )
        );
        let text = format!(
            "```cata-visualization\n{}\n```\n[Deck](<{}>)",
            serde_json::json!({
                "version":1,"path":"result.html","digest":format!("{:x}",Sha256::digest(html)),"title":"Synthetic"
            }),
            home.path().join("deck.pptx").display()
        );
        let text = format!("{text}\n{numeric_link}");
        runtime.queue_text_turn(&text);
        let mut app = TestAppServer::start_with_home(&runtime, home)
            .await
            .unwrap();
        let handshake = app.catalyst_rpc(catalyst_app_server_protocol::DESKTOP_HANDSHAKE_METHOD, serde_json::json!({
            "desktopVersion":"test","protocolVersion":catalyst_app_server_protocol::PRIVATE_PROTOCOL_VERSION,
            "platform":"macos","arch":"arm64","capabilities":[],"schemaDigest":"test"
        })).await.unwrap();
        assert!(
            handshake["capabilities"]
                .as_array()
                .unwrap()
                .contains(&serde_json::json!("completedArtifactCaptureV1"))
        );
        assert!(
            handshake["capabilities"]
                .as_array()
                .unwrap()
                .contains(&serde_json::json!("inlineEvidenceLinksV1"))
        );
        let thread_id = app
            .start_thread_with_ephemeral("deepseek/deepseek-v4-pro", /*ephemeral*/ false)
            .await
            .unwrap();
        app.start_turn_and_wait(&thread_id, "Return the synthetic delivery references")
            .await
            .unwrap();
        let request_id = app.request_id();
        let completed: ThreadReadResponse = app
            .client()
            .request_typed(ClientRequest::ThreadRead {
                request_id,
                params: ThreadReadParams {
                    thread_id: thread_id.clone(),
                    include_turns: true,
                },
            })
            .await
            .unwrap();
        assert_eq!(completed.thread.turns.len(), 1);
        let turn_id = &completed.thread.turns[0].id;
        let catalog = app
            .catalyst_rpc(
                catalyst_app_server_protocol::ARTIFACT_LIST_METHOD,
                Value::Null,
            )
            .await
            .unwrap();
        let artifacts = catalog["artifacts"].as_array().unwrap();
        assert_eq!(
            artifacts.len(),
            3,
            "native completed final output must create actual catalog records"
        );
        for artifact in artifacts {
            assert_eq!(artifact["provenance"]["threadId"], thread_id);
            assert_eq!(artifact["provenance"]["turnId"], *turn_id);
            assert_eq!(artifact["completionStatus"], "complete");
        }
        let html_artifact = artifacts
            .iter()
            .find(|artifact| artifact["sourceRelativePath"] == "result.html")
            .unwrap();
        let content = app
            .catalyst_rpc(
                catalyst_app_server_protocol::ARTIFACT_CONTENT_METHOD,
                serde_json::json!({"artifactId":html_artifact["id"]}),
            )
            .await
            .unwrap();
        assert_eq!(content["digest"], format!("{:x}", Sha256::digest(html)));
        let source_artifact = artifacts
            .iter()
            .find(|artifact| artifact["sourceRelativePath"] == "facts.csv")
            .unwrap();
        let source_content = app
            .catalyst_rpc(
                catalyst_app_server_protocol::ARTIFACT_CONTENT_METHOD,
                serde_json::json!({"artifactId":source_artifact["id"]}),
            )
            .await
            .unwrap();
        assert_eq!(
            source_content["digest"],
            format!("{:x}", Sha256::digest(facts))
        );
        app.shutdown().await.unwrap();
    });
}

#[test]
fn turn_start_max_effort_persists_to_the_next_turn() {
    run_on_large_stack(|| async {
        let runtime = test_product_runtime();
        runtime.queue_text_turn("first response");
        runtime.queue_text_turn("second response");
        let mut app = TestAppServer::start(&runtime).await.unwrap();

        let thread_id = app.start_thread("deepseek/deepseek-v4-pro").await.unwrap();
        app.start_turn_with_effort_and_wait(
            &thread_id,
            "first",
            Some(ReasoningEffort::Custom("max".to_string())),
        )
        .await
        .unwrap();
        app.start_turn_and_wait(&thread_id, "second").await.unwrap();

        let requests = recorded_provider_requests(&runtime);
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0]["reasoning"]["effort"], "max");
        assert_eq!(requests[1]["reasoning"]["effort"], "max");
        assert!(
            requests
                .iter()
                .all(|request| request.get("output_config").is_none())
        );
        for request in &requests {
            for forbidden in [
                "store",
                "background",
                "previous_response_id",
                "conversation",
                "prompt_cache_key",
                "prompt_cache_retention",
            ] {
                assert!(
                    request.get(forbidden).is_none(),
                    "prepared DeepSeek request retained {forbidden}"
                );
            }
        }
        app.shutdown().await.unwrap();
    });
}

#[test]
fn image_capable_model_plans_product_tools_without_hosted_duplicates() {
    run_on_large_stack(|| async {
        let runtime = test_product_runtime();
        runtime.queue_text_turn("image tool planned");
        let mut app = TestAppServer::start(&runtime).await.unwrap();

        let thread_id = app.start_thread("qwen/qwen3.8-max").await.unwrap();
        app.start_turn_and_wait(&thread_id, "draw a square icon")
            .await
            .unwrap();

        let requests = recorded_provider_requests(&runtime);
        let tools = requests[0]["tools"].as_array().expect("provider tools");
        let names = tools
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect::<Vec<_>>();
        // Qwen aliases include a hash suffix; identity and multiplicity matter here,
        // while the provider codec owns the suffix algorithm.
        for expected in [
            "catalyst_ns_catalyst_web_run_",
            "catalyst_ns_market_data_query_",
            "catalyst_ns_catalyst_image_imagegen_",
            "catalyst_ns_private_skills_materialize_",
        ] {
            assert_eq!(
                names
                    .iter()
                    .filter(|name| name.starts_with(expected))
                    .count(),
                1,
                "missing or duplicate {expected}: {names:?}"
            );
        }
        assert!(!tools.iter().any(|tool| matches!(
            tool["type"].as_str(),
            Some("web_search" | "web_search_preview" | "image_generation")
        )));
        let image_tools = tools
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .filter(|name| {
                name.starts_with("catalyst_image")
                    || name.starts_with("catalyst_ns_catalyst_image_")
                    || *name == "image_generation"
            })
            .collect::<Vec<_>>();
        assert_eq!(
            image_tools.len(),
            1,
            "provider tools: {}",
            serde_json::to_string_pretty(tools).unwrap()
        );

        app.shutdown().await.unwrap();
    });
}

#[test]
fn catalyst_turn_start_enters_the_native_turn_lifecycle_once() {
    run_on_large_stack(|| async {
        let runtime = test_product_runtime();
        runtime.queue_text_turn("native response");
        let mut app = TestAppServer::start(&runtime).await.unwrap();
        let thread_id = app.start_thread("deepseek/deepseek-v4-pro").await.unwrap();

        let response = app
            .start_catalyst_turn_and_wait(&thread_id, "request-native-1", "through preflight")
            .await
            .unwrap();

        assert_eq!(response["clientRequestId"], "request-native-1");
        assert_eq!(response["threadId"], thread_id);
        assert!(!response["turnId"].as_str().unwrap().is_empty());
        let requests = recorded_provider_requests(&runtime);
        let encoded = serde_json::to_string(&requests).unwrap();
        assert_eq!(encoded.matches("through preflight").count(), 1);
        app.shutdown().await.unwrap();
    });
}

#[test]
fn private_quickstart_fails_closed_without_its_release() {
    run_on_large_stack(|| async {
        let runtime = test_product_runtime();
        let mut app = TestAppServer::start(&runtime).await.unwrap();
        let catalog = app
            .catalyst_rpc(
                catalyst_app_server_protocol::QUICKSTART_LIST_METHOD,
                serde_json::json!({}),
            )
            .await
            .unwrap();
        assert_eq!(catalog["quickstarts"].as_array().unwrap().len(), 3);
        assert_eq!(
            catalog["quickstarts"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|item| item["available"] == true)
                .count(),
            0
        );
        let thread_id = app.start_thread("deepseek/deepseek-v4-pro").await.unwrap();

        let error = app
            .start_quickstart_and_wait(
                &thread_id,
                "quickstart-native-1",
                "UNIQUE EDITED QUICKSTART PROMPT",
            )
            .await
            .unwrap_err();
        assert!(format!("{error:#}").contains("quickstart_unavailable"));
        let history = app
            .catalyst_rpc(
                catalyst_app_server_protocol::QUICKSTART_HISTORY_LIST_METHOD,
                serde_json::json!({"limit": 30}),
            )
            .await
            .unwrap();
        assert!(history["runs"].as_array().unwrap().is_empty());
        assert!(recorded_provider_requests(&runtime).is_empty());
        app.shutdown().await.unwrap();
    });
}

#[test]
fn thread_skill_defaults_reject_references_absent_from_the_product_catalog() {
    run_on_large_stack(|| async {
        let runtime = test_product_runtime();
        let mut app = TestAppServer::start(&runtime).await.unwrap();
        let thread_id = app.start_thread("deepseek/deepseek-v4-pro").await.unwrap();
        let unavailable = serde_json::json!({"id": "not-in-product-catalog", "version": "1.0.0"});

        let error = app
            .catalyst_rpc(
                catalyst_app_server_protocol::THREAD_SKILL_DEFAULTS_UPDATE_METHOD,
                serde_json::json!({
                    "expectedRevision": 0,
                    "threadId": thread_id,
                    "skills": [unavailable.clone(), unavailable.clone()]
                }),
            )
            .await
            .unwrap_err();

        assert!(
            error
                .to_string()
                .contains("skill_default_release_unavailable")
        );
        app.shutdown().await.unwrap();
    });
}

#[test]
fn private_skill_warm_path_starts_when_thread_defaults_are_updated() {
    run_on_large_stack(|| async {
        let runtime = test_product_runtime_with_private_skill_fixture();
        runtime.queue_expert_skill_discovery_turn("competitive-analysis", "dcf-model");
        runtime.queue_expert_skill_discovery_turn("competitive-analysis", "dcf-model");
        let mut app = TestAppServer::start(&runtime).await.unwrap();
        let thread_id = app.start_thread("deepseek/deepseek-v4-pro").await.unwrap();

        let updated = app
            .catalyst_rpc(
                catalyst_app_server_protocol::THREAD_SKILL_DEFAULTS_UPDATE_METHOD,
                serde_json::json!({
                    "expectedRevision": 0,
                    "threadId": thread_id,
                    "skills": [{"id": "competitive-analysis", "version": "1.0.0"}]
                }),
            )
            .await
            .unwrap();

        assert_eq!(updated["revision"], 1);
        assert_eq!(
            runtime.private_skill_provider.cache_stats().package_fills,
            1
        );
        app.start_catalyst_turn_and_wait(&thread_id, "warm-turn-1", "first warm turn")
            .await
            .unwrap();
        app.start_catalyst_turn_and_wait(&thread_id, "warm-turn-2", "second warm turn")
            .await
            .unwrap();

        let stats = runtime.private_skill_provider.cache_stats();
        assert_eq!(
            runtime.private_skill_key_requests_for("competitive-analysis"),
            1,
            "all private key requests: {}",
            runtime.private_skill_key_requests()
        );
        assert_eq!(stats.package_fills, 1, "cache stats: {stats:?}");
        assert!(stats.package_hits >= 2, "cache stats: {stats:?}");
        app.shutdown().await.unwrap();
    });
}

#[test]
fn selected_private_skill_reads_without_listing() {
    run_on_large_stack(|| async {
        let runtime = test_product_runtime_with_private_skill_fixture();
        runtime.queue_injected_private_skill_read_turn("references/workflow.md");
        let mut app = TestAppServer::start(&runtime).await.unwrap();
        let thread_id = app.start_thread("deepseek/deepseek-v4-pro").await.unwrap();

        app.start_catalyst_turn_with_explicit_skill_and_wait(
            &thread_id,
            "selected-private-skill",
            "competitive-analysis",
            "1.0.0",
            "Research this company.",
        )
        .await
        .unwrap();

        let requests = recorded_provider_requests(&runtime);
        assert_eq!(requests.len(), 2);
        let first_request = requests[0].to_string();
        assert!(first_request.contains("<resource_access>"));
        assert!(first_request.contains(r#"\"kind\":\"catalyst-private\""#));
        assert!(first_request.contains(r#"\"package\":\"private/competitive-analysis\""#));
        assert!(first_request.contains(
            r#"\"main_resource\":\"skill://catalyst-private/competitive-analysis/SKILL.md\""#
        ));
        assert!(
            tool_result(&requests[1], "call_injected_private_skill_read")
                .contains("Workflow reference for competitive-analysis")
        );
        assert!(requests.iter().all(|request| {
            request["messages"]
                .as_array()
                .into_iter()
                .flatten()
                .flat_map(|message| message["content"].as_array().into_iter().flatten())
                .all(|block| block["name"].as_str() != Some("skills__list"))
        }));
        assert_eq!(
            runtime.private_skill_key_requests_for("competitive-analysis"),
            1
        );

        app.shutdown().await.unwrap();
    });
}

#[test]
fn web_run_uses_the_registered_search_extension() {
    run_on_large_stack(|| async {
        let runtime = test_product_runtime();
        runtime.queue_web_run_turn("Catalyst test");
        let mut app = TestAppServer::start(&runtime).await.unwrap();

        let thread_id = app.start_thread("deepseek/deepseek-v4-pro").await.unwrap();
        let web_search_item = app
            .start_turn_and_wait(&thread_id, "search once")
            .await
            .unwrap();

        assert_eq!(web_search_item["type"], "webSearch");
        assert_eq!(web_search_item["query"], "Catalyst test");
        assert_eq!(fake_search_calls(&runtime), 1);
        assert_eq!(
            recorded_adapters(&runtime),
            ["deepseek-responses", "deepseek-responses"]
        );
        app.shutdown().await.unwrap();
    });
}

// Recreates server tasks in this test process, with the same source version and on-disk home.
// This is not an OS-process restart or a cross-version migration qualification.
#[test]
fn archived_search_history_survives_server_task_recreation() {
    run_on_large_stack(|| async {
        let home = Arc::new(tempfile::tempdir().unwrap());
        let runtime = test_product_runtime();
        runtime.queue_web_run_turn("persisted search fixture");
        let mut app = TestAppServer::start_with_home(&runtime, Arc::clone(&home))
            .await
            .unwrap();
        let thread_id = app
            .start_thread_with_ephemeral("deepseek/deepseek-v4-pro", /*ephemeral*/ false)
            .await
            .unwrap();
        app.start_turn_and_wait(&thread_id, "search once")
            .await
            .unwrap();
        assert_eq!(fake_search_calls(&runtime), 1);
        let requests = recorded_provider_requests(&runtime);
        let previous_call = requests[1]["input"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["type"] == "function_call" && item["call_id"] == "call_web_1")
            .expect("completed search call is sent back to the provider")
            .clone();
        let previous_output = tool_result(&requests[1], "call_web_1").to_string();
        // Archiving uses the native shutdown-and-persist lifecycle. Unsubscribe alone
        // waits for the upstream idle timeout and is not a persistence barrier.
        app.archive_thread(&thread_id).await.unwrap();
        app.shutdown().await.unwrap();
        drop(runtime);

        let runtime = test_product_runtime();
        let new_call_id = "call_web_after_resume";
        let new_query = "search after recreation";
        runtime.queue_web_run_turn_with_call_id(new_query, new_call_id);
        let mut app = TestAppServer::start_with_home(&runtime, home)
            .await
            .unwrap();
        let request_id = app.request_id();
        let unarchived: ThreadUnarchiveResponse = app
            .client()
            .request_typed(ClientRequest::ThreadUnarchive {
                request_id,
                params: ThreadUnarchiveParams {
                    thread_id: thread_id.clone(),
                },
            })
            .await
            .unwrap();
        assert_eq!(unarchived.thread.id, thread_id);
        let request_id = app.request_id();
        let resumed: ThreadResumeResponse = app
            .client()
            .request_typed(ClientRequest::ThreadResume {
                request_id,
                params: ThreadResumeParams {
                    thread_id: thread_id.clone(),
                    ..Default::default()
                },
            })
            .await
            .unwrap();
        assert_eq!(resumed.thread.id, thread_id);
        let web_search_item = app
            .start_turn_and_wait(&thread_id, "continue from the previous search")
            .await
            .unwrap();
        assert_eq!(web_search_item["type"], "webSearch");
        assert_eq!(web_search_item["query"], new_query);
        assert_eq!(fake_search_calls(&runtime), 1);
        let requests = recorded_provider_requests(&runtime);
        assert_eq!(requests.len(), 2);
        let restored_input = requests[0]["input"].as_array().unwrap();
        for (role, text) in [
            ("user", "search once"),
            ("assistant", "search complete"),
            ("user", "continue from the previous search"),
        ] {
            assert!(
                restored_input.iter().any(|item| {
                    item["role"] == role
                        && item["content"]
                            .as_array()
                            .is_some_and(|content| content.iter().any(|part| part["text"] == text))
                }),
                "resumed provider request contains the {role} message: {text}"
            );
        }
        let restored_call = restored_input
            .iter()
            .find(|item| item["type"] == "function_call" && item["call_id"] == "call_web_1")
            .expect("resumed provider request contains the persisted search call");
        assert_eq!(restored_call, &previous_call);
        assert_eq!(tool_result(&requests[0], "call_web_1"), previous_output);
        let new_call = requests[1]["input"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["type"] == "function_call" && item["call_id"] == new_call_id)
            .expect("follow-up provider request contains the new search call");
        assert_eq!(new_call["name"], previous_call["name"]);
        assert_eq!(
            serde_json::from_str::<Value>(new_call["arguments"].as_str().unwrap()).unwrap(),
            serde_json::json!({"search_query": [{"q": new_query}]})
        );
        assert!(
            tool_result(&requests[1], new_call_id).contains("Result for search after recreation")
        );
        app.archive_thread(&thread_id).await.unwrap();
        app.shutdown().await.unwrap();
    });
}

#[test]
fn app_server_starts_without_product_session_and_reports_auth_required() {
    run_on_large_stack(|| async {
        let runtime = test_product_runtime();
        let mut app = TestAppServer::start(&runtime).await.unwrap();

        let status = app.account_status().await.unwrap();

        assert_eq!(
            status,
            serde_json::json!({
                "authenticated": false,
                "code": "AUTH_REQUIRED"
            })
        );
        app.shutdown().await.unwrap();
    });
}

#[test]
fn private_skills_list_fails_closed_without_product_session() {
    run_on_large_stack(|| async {
        let runtime = test_product_runtime();
        runtime.queue_private_skills_list_turn();
        let mut app = TestAppServer::start(&runtime).await.unwrap();

        let thread_id = app.start_thread("deepseek/deepseek-v4-pro").await.unwrap();
        app.start_turn_and_wait(&thread_id, "list private skills")
            .await
            .unwrap();

        let requests = recorded_provider_requests(&runtime);
        assert_eq!(requests.len(), 2);
        let tool_result = tool_result(&requests[1], "call_private_skills_list");
        let result: Value = serde_json::from_str(tool_result).unwrap();
        assert_eq!(result["skills"], serde_json::json!([]));
        assert_eq!(
            result["warnings"].as_array().unwrap().len(),
            1,
            "skills list result: {result}"
        );
        assert!(
            result["warnings"][0]
                .as_str()
                .unwrap()
                .contains("authorization is unavailable")
        );
        assert!(!tool_result.contains("SKILL.md"));
        assert!(!tool_result.contains("private/"));
        app.shutdown().await.unwrap();
    });
}

#[test]
fn app_session_catalog_drives_native_list_read_and_rejects_a_forged_handle() {
    run_on_large_stack(|| async {
        let runtime = test_product_runtime_with_private_skill_fixture();
        runtime.queue_expert_skill_discovery_turn("competitive-analysis", "dcf-model");
        let mut app = TestAppServer::start(&runtime).await.unwrap();
        let thread_id = app.start_thread("deepseek/deepseek-v4-pro").await.unwrap();

        let (_response, completed_items) = app
            .start_turn_and_collect_items(
                &thread_id,
                "expert-native-discovery",
                "Research this company using the available Expert capabilities.",
            )
            .await
            .unwrap();

        let requests = recorded_provider_requests(&runtime);
        assert_eq!(requests.len(), 4);
        let listed: Value =
            serde_json::from_str(tool_result(&requests[1], "call_expert_skills_list")).unwrap();
        let names = listed["skills"]
            .as_array()
            .unwrap()
            .iter()
            .map(|skill| skill["name"].as_str().unwrap())
            .collect::<BTreeSet<_>>();
        assert_eq!(
            names,
            BTreeSet::from(["dcf-model", "deep-report", "competitive-analysis"]),
            "skills list result: {listed}"
        );
        assert!(!names.contains("research-analyst"));
        let selected_main_resource = listed["skills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|skill| skill["name"] == "competitive-analysis")
            .unwrap()["main_resource"]
            .clone();

        let allowed_read: Value =
            serde_json::from_str(tool_result(&requests[2], "call_expert_skill_read")).unwrap();
        assert_eq!(allowed_read["resource"], selected_main_resource);
        assert!(allowed_read["contents"].is_string());
        let forged = tool_result(&requests[3], "call_expert_skill_forged_read");
        assert_eq!(forged, "failed to read skill resource");
        assert!(!forged.contains("Fixture instructions for"));
        // Codex built-in extension tools are intentionally not materialized as app-server
        // DynamicToolCall items. Product UI activity must come from a sanitized provider audit,
        // never from experimental raw events that can contain decrypted Skill bodies.
        assert!(
            completed_items
                .iter()
                .all(|item| { item["type"] != "dynamicToolCall" || item["namespace"] != "skills" })
        );
        assert!(completed_items.iter().any(|item| {
            item["type"] == "agentMessage"
                && item["text"]
                    .as_str()
                    .is_some_and(|text| text.contains("EXPERT_SKILL_DISCOVERY_OK"))
        }));
        let first_request = requests[0].to_string();
        assert!(!first_request.contains("Fixture instructions for"));
        assert!(!first_request.contains("Company and industry research capabilities"));
        // App-session authorization exposes the catalog's public metadata to every turn,
        // while decrypted skill instructions remain available only through resource reads.
        assert!(first_request.contains("Discounted cash flow model"));

        app.shutdown().await.unwrap();
    });
}

#[test]
fn repeated_preflight_reuses_the_cached_private_manifest() {
    run_on_large_stack(|| async {
        let runtime = test_product_runtime_with_private_skill_fixture();
        runtime.queue_text_turn("first turn");
        runtime.queue_text_turn("second turn");
        let mut app = TestAppServer::start(&runtime).await.unwrap();
        let thread_id = app.start_thread("deepseek/deepseek-v4-pro").await.unwrap();
        app.catalyst_rpc(
            catalyst_app_server_protocol::THREAD_SKILL_DEFAULTS_UPDATE_METHOD,
            serde_json::json!({
                "expectedRevision": 0,
                "threadId": thread_id,
                "skills": [{"id": "deep-report", "version": "1.0.0"}]
            }),
        )
        .await
        .unwrap();

        app.start_turn_and_collect_items(&thread_id, "warm-1", "first")
            .await
            .unwrap();
        app.start_turn_and_collect_items(&thread_id, "warm-2", "second")
            .await
            .unwrap();

        let stats = runtime.private_skill_provider.cache_stats();
        assert_eq!(runtime.private_skill_key_requests_for("deep-report"), 1);
        assert_eq!(stats.package_fills, 1, "cache stats: {stats:?}");
        assert!(stats.package_hits >= 1, "cache stats: {stats:?}");
        app.shutdown().await.unwrap();
    });
}

fn tool_result<'a>(request: &'a Value, call_id: &str) -> &'a str {
    if let Some(result) = request["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|message| message["content"].as_array().into_iter().flatten())
        .find(|block| block["tool_use_id"] == call_id)
        .and_then(|block| block["content"].as_str())
    {
        return result;
    }
    request["input"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|item| {
            item["type"] == "function_call_output" && item["call_id"].as_str() == Some(call_id)
        })
        .and_then(|item| item["output"].as_str())
        .expect("tool result is sent back to the model")
}

fn run_on_large_stack<F, Fut>(test: F)
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: Future<Output = ()> + 'static,
{
    std::thread::Builder::new()
        .name("catalyst-runtime-composition".to_string())
        .stack_size(16 * 1024 * 1024)
        .spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("test Tokio runtime")
                .block_on(test());
        })
        .expect("large-stack test thread")
        .join()
        .expect("runtime-composition test thread");
}

struct TestAppServer {
    _home: Arc<tempfile::TempDir>,
    _socket_directory: tempfile::TempDir,
    client: Option<RemoteAppServerClient>,
    server: Option<JoinHandle<anyhow::Result<()>>>,
    next_request_id: i64,
}

impl TestAppServer {
    async fn start(runtime: &TestProductRuntime) -> anyhow::Result<Self> {
        Self::start_with_home(runtime, Arc::new(tempfile::tempdir()?)).await
    }

    async fn start_with_home(
        runtime: &TestProductRuntime,
        home: Arc<tempfile::TempDir>,
    ) -> anyhow::Result<Self> {
        let socket_directory = tempfile::tempdir()?;
        let socket = socket_directory.path().join("app-server.sock");
        let listen = format!("unix://{}", socket.display());
        let mut serve = AppServerCli::try_parse_from([
            "catalyst-app-server-test",
            "--listen",
            &listen,
            "--disable-plugin-startup-tasks-for-tests",
        ])?
        .serve;
        serve.prepend_config_overrides(catalyst_config_overrides(&runtime.compact_model));
        let overrides = process_overrides(runtime, home.path().join("workspace.sqlite3"))?;

        let home_lock = CODEX_HOME_LOCK.lock().await;
        let env = EnvGuard::set("CODEX_HOME", home.path().as_os_str());
        let arg0_paths = Arg0DispatchPaths {
            codex_self_exe: Some(std::env::current_exe()?),
            codex_linux_sandbox_exe: None,
            main_execve_wrapper_exe: None,
        };
        let mut server =
            tokio::spawn(
                async move { run_app_server_serve(serve, arg0_paths, true, overrides).await },
            );
        wait_for_socket(&socket, &mut server).await?;
        let client = RemoteAppServerClient::connect(RemoteAppServerConnectArgs {
            endpoint: RemoteAppServerEndpoint::UnixSocket {
                socket_path: socket.try_into()?,
            },
            client_name: "catalyst_runtime_test".to_string(),
            client_version: "0.1.0".to_string(),
            experimental_api: true,
            mcp_server_openai_form_elicitation: false,
            opt_out_notification_methods: Vec::new(),
            channel_capacity: 256,
        })
        .await?;
        drop(env);
        drop(home_lock);

        Ok(Self {
            _home: home,
            _socket_directory: socket_directory,
            client: Some(client),
            server: Some(server),
            next_request_id: 2,
        })
    }

    async fn start_thread(&mut self, model: &str) -> anyhow::Result<String> {
        self.start_thread_with_ephemeral(model, /*ephemeral*/ true)
            .await
    }

    async fn start_thread_with_ephemeral(
        &mut self,
        model: &str,
        ephemeral: bool,
    ) -> anyhow::Result<String> {
        let request_id = self.request_id();
        let response: ThreadStartResponse = self
            .client()
            .request_typed(ClientRequest::ThreadStart {
                request_id,
                params: ThreadStartParams {
                    model: Some(model.to_string()),
                    model_provider: Some("catalyst".to_string()),
                    cwd: Some(self._home.path().display().to_string()),
                    ephemeral: Some(ephemeral),
                    ..ThreadStartParams::default()
                },
            })
            .await?;
        Ok(response.thread.id)
    }

    async fn account_status(&mut self) -> anyhow::Result<Value> {
        let request_id = self.request_id();
        let response = self
            .client()
            .request_handle()
            .request_json_rpc(JSONRPCRequest {
                id: request_id,
                method: catalyst_app_server_protocol::ACCOUNT_STATUS_METHOD.to_string(),
                params: None,
                trace: None,
            })
            .await?;
        response.map_err(|error| anyhow::anyhow!("account status RPC failed: {error:?}"))
    }

    async fn update_model(&mut self, thread_id: &str, model: &str) -> anyhow::Result<()> {
        let request_id = self.request_id();
        self.client()
            .request_typed::<ThreadSettingsUpdateResponse>(ClientRequest::ThreadSettingsUpdate {
                request_id,
                params: ThreadSettingsUpdateParams {
                    thread_id: thread_id.to_string(),
                    model: Some(model.to_string()),
                    ..ThreadSettingsUpdateParams::default()
                },
            })
            .await?;
        Ok(())
    }

    async fn start_turn_and_wait(&mut self, thread_id: &str, text: &str) -> anyhow::Result<Value> {
        self.start_turn_with_effort_and_wait(thread_id, text, None)
            .await
    }

    async fn start_turn_with_effort_and_wait(
        &mut self,
        thread_id: &str,
        text: &str,
        effort: Option<ReasoningEffort>,
    ) -> anyhow::Result<Value> {
        let request_id = self.request_id();
        self.client()
            .request_typed::<TurnStartResponse>(ClientRequest::TurnStart {
                request_id,
                params: TurnStartParams {
                    thread_id: thread_id.to_string(),
                    input: vec![UserInput::Text {
                        text: text.to_string(),
                        text_elements: Vec::new(),
                    }],
                    effort,
                    ..TurnStartParams::default()
                },
            })
            .await?;

        let mut web_search_item = Value::Null;
        loop {
            let event = tokio::time::timeout(EVENT_TIMEOUT, self.client_mut().next_event())
                .await?
                .ok_or_else(|| anyhow::anyhow!("app server event stream disconnected"))?;
            match event {
                AppServerEvent::ServerNotification(notification) => match notification.as_ref() {
                    ServerNotification::ItemCompleted(item) => {
                        let value = serde_json::to_value(&item.item)?;
                        if value.get("type").and_then(Value::as_str) == Some("webSearch") {
                            web_search_item = value;
                        }
                    }
                    ServerNotification::TurnCompleted(done) if done.thread_id == thread_id => {
                        anyhow::ensure!(
                            done.turn.status == codex_app_server_protocol::TurnStatus::Completed,
                            "turn did not complete successfully: {:?}",
                            done.turn.error
                        );
                        return Ok(web_search_item);
                    }
                    _ => {}
                },
                AppServerEvent::Disconnected { message } => {
                    anyhow::bail!("app server disconnected: {message}");
                }
                _ => {}
            }
        }
    }

    async fn catalyst_rpc(&mut self, method: &str, params: Value) -> anyhow::Result<Value> {
        let request_id = self.request_id();
        self.client()
            .request_handle()
            .request_json_rpc(JSONRPCRequest {
                id: request_id,
                method: method.to_string(),
                params: Some(params),
                trace: None,
            })
            .await?
            .map_err(|error| anyhow::anyhow!("Catalyst RPC failed: {error:?}"))
    }

    async fn start_catalyst_turn_and_wait(
        &mut self,
        thread_id: &str,
        client_request_id: &str,
        text: &str,
    ) -> anyhow::Result<Value> {
        let request_id = self.request_id();
        let response = self
            .client()
            .request_handle()
            .request_json_rpc(JSONRPCRequest {
                id: request_id,
                method: catalyst_app_server_protocol::CATALYST_TURN_START_METHOD.to_string(),
                params: Some(serde_json::json!({
                    "clientRequestId": client_request_id,
                    "threadId": thread_id,
                    "placementRevision": 0,
                    "prompt": text,
                    "explicitSkills": [],
                    "externalCapabilities": []
                })),
                trace: None,
            })
            .await?
            .map_err(|error| anyhow::anyhow!("Catalyst turn RPC failed: {error:?}"))?;
        loop {
            let event = tokio::time::timeout(EVENT_TIMEOUT, self.client_mut().next_event())
                .await?
                .ok_or_else(|| anyhow::anyhow!("app server event stream disconnected"))?;
            match event {
                AppServerEvent::ServerNotification(notification) => match notification.as_ref() {
                    ServerNotification::TurnCompleted(done) if done.thread_id == thread_id => {
                        return Ok(response);
                    }
                    _ => {}
                },
                AppServerEvent::Disconnected { message } => {
                    anyhow::bail!("app server disconnected: {message}");
                }
                _ => {}
            }
        }
    }

    async fn start_catalyst_turn_with_explicit_skill_and_wait(
        &mut self,
        thread_id: &str,
        client_request_id: &str,
        skill_id: &str,
        skill_version: &str,
        text: &str,
    ) -> anyhow::Result<Value> {
        let response = self
            .catalyst_rpc(
                catalyst_app_server_protocol::CATALYST_TURN_START_METHOD,
                serde_json::json!({
                    "clientRequestId": client_request_id,
                    "threadId": thread_id,
                    "placementRevision": 0,
                    "prompt": text,
                    "explicitSkills": [{"id": skill_id, "version": skill_version}],
                    "externalCapabilities": []
                }),
            )
            .await?;
        loop {
            let event = tokio::time::timeout(EVENT_TIMEOUT, self.client_mut().next_event())
                .await?
                .ok_or_else(|| anyhow::anyhow!("app server event stream disconnected"))?;
            match event {
                AppServerEvent::ServerNotification(notification) => match notification.as_ref() {
                    ServerNotification::TurnCompleted(done) if done.thread_id == thread_id => {
                        return Ok(response);
                    }
                    _ => {}
                },
                AppServerEvent::Disconnected { message } => {
                    anyhow::bail!("app server disconnected: {message}");
                }
                _ => {}
            }
        }
    }

    async fn start_quickstart_and_wait(
        &mut self,
        thread_id: &str,
        client_request_id: &str,
        prompt: &str,
    ) -> anyhow::Result<Value> {
        let response = self
            .catalyst_rpc(
                catalyst_app_server_protocol::QUICKSTART_RUN_METHOD,
                serde_json::json!({
                    "quickstartId": "market-research",
                    "quickstartVersion": "1.1.0",
                    "clientRequestId": client_request_id,
                    "threadId": thread_id,
                    "placementRevision": 0,
                    "editedPrompt": prompt,
                    "values": [
                        {"id": "reportForm", "value": "industry-deep-dive"},
                        {"id": "readerBackground", "value": "professional"},
                        {"id": "researchBoundary", "value": "china"}
                    ],
                }),
            )
            .await?;
        loop {
            let event = tokio::time::timeout(EVENT_TIMEOUT, self.client_mut().next_event())
                .await?
                .ok_or_else(|| anyhow::anyhow!("app server event stream disconnected"))?;
            match event {
                AppServerEvent::ServerNotification(notification) => match notification.as_ref() {
                    ServerNotification::TurnCompleted(done) if done.thread_id == thread_id => {
                        return Ok(response);
                    }
                    _ => {}
                },
                AppServerEvent::Disconnected { message } => {
                    anyhow::bail!("app server disconnected: {message}");
                }
                _ => {}
            }
        }
    }

    async fn start_turn_and_collect_items(
        &mut self,
        thread_id: &str,
        client_request_id: &str,
        prompt: &str,
    ) -> anyhow::Result<(Value, Vec<Value>)> {
        let response = self
            .catalyst_rpc(
                catalyst_app_server_protocol::CATALYST_TURN_START_METHOD,
                serde_json::json!({
                    "clientRequestId": client_request_id,
                    "threadId": thread_id,
                    "placementRevision": 0,
                    "prompt": prompt,
                    "explicitSkills": [],
                    "externalCapabilities": []
                }),
            )
            .await?;
        let mut completed_items = Vec::new();
        loop {
            let event = tokio::time::timeout(EVENT_TIMEOUT, self.client_mut().next_event())
                .await?
                .ok_or_else(|| anyhow::anyhow!("app server event stream disconnected"))?;
            match event {
                AppServerEvent::ServerNotification(notification) => match notification.as_ref() {
                    ServerNotification::ItemCompleted(item) => {
                        completed_items.push(serde_json::to_value(&item.item)?);
                    }
                    ServerNotification::TurnCompleted(done) if done.thread_id == thread_id => {
                        return Ok((response, completed_items));
                    }
                    _ => {}
                },
                AppServerEvent::Disconnected { message } => {
                    anyhow::bail!("app server disconnected: {message}");
                }
                _ => {}
            }
        }
    }

    async fn archive_thread(&mut self, thread_id: &str) -> anyhow::Result<()> {
        let request_id = self.request_id();
        let _: ThreadArchiveResponse = self
            .client()
            .request_typed(ClientRequest::ThreadArchive {
                request_id,
                params: ThreadArchiveParams {
                    thread_id: thread_id.to_string(),
                },
            })
            .await?;
        Ok(())
    }

    async fn shutdown(mut self) -> anyhow::Result<()> {
        if let Some(client) = self.client.take() {
            client.shutdown().await?;
        }
        if let Some(server) = self.server.take() {
            server.abort();
            let _ = server.await;
        }
        Ok(())
    }

    fn request_id(&mut self) -> RequestId {
        let id = self.next_request_id;
        self.next_request_id += 1;
        RequestId::Integer(id)
    }

    fn client(&self) -> &RemoteAppServerClient {
        self.client.as_ref().expect("test client is available")
    }

    fn client_mut(&mut self) -> &mut RemoteAppServerClient {
        self.client.as_mut().expect("test client is available")
    }
}

impl Drop for TestAppServer {
    fn drop(&mut self) {
        if let Some(server) = self.server.take() {
            server.abort();
        }
    }
}

async fn wait_for_socket(
    socket: &Path,
    server: &mut JoinHandle<anyhow::Result<()>>,
) -> anyhow::Result<()> {
    for _ in 0..100 {
        if socket.exists() {
            return Ok(());
        }
        if server.is_finished() {
            let result = server.await?;
            return match result {
                Ok(()) => Err(anyhow::anyhow!(
                    "app server stopped before creating its Unix socket"
                )),
                Err(error) => {
                    Err(error.context("app server failed before creating its Unix socket"))
                }
            };
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    anyhow::bail!("timed out waiting for Unix socket {}", socket.display())
}

struct EnvGuard {
    name: &'static str,
    previous: Option<OsString>,
}

impl EnvGuard {
    fn set(name: &'static str, value: &std::ffi::OsStr) -> Self {
        let previous = std::env::var_os(name);
        // SAFETY: runtime-composition tests serialize this process-global override
        // and restore it immediately after app-server initialization completes.
        unsafe { std::env::set_var(name, value) };
        Self { name, previous }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        // SAFETY: the same serialized test section that set the variable is
        // still active, so no peer mutates CODEX_HOME concurrently.
        unsafe {
            match &self.previous {
                Some(value) => std::env::set_var(self.name, value),
                None => std::env::remove_var(self.name),
            }
        }
    }
}

// Responsibility map (core; select by behavior, not the whole Runtime target):
// - Usage persistence: completed/non-retryable turns persist terminal usage, retryable errors
//   wait for terminal input, account epochs hide rather than erase old events. UsageOutbox cases
//   own real SQLite under TempDir; failed_persistence_retries_without_waiting_for_another_conversation_event
//   additionally proves recovery from real SQLite busy and keeps the real retry wait.
// - Command/projection: settings, restored-thread load, quota, compact and authoritative-read
//   cases prove RPC admission and returned/merged state; cache cases own a separate TempDir.
// - Event/server requests: event_pump_isolates_threads_preserves_reasoning_and_routes_server_requests
//   proves thread routing and interaction dispatch; resolved_server_requests_release_transport_capacity_in_both_event_orders
//   proves inbound capacity release. Notification/server-request barriers stay on their own queue.
// - Lifecycle: explicit_shutdown_degrades_runtime_and_rejects_pending_interactions proves adapter
//   shutdown and rejection; degraded/name/lifecycle/update-stream cases prove projected updates.
// - Fork: fork_accepts_turn_inputs_recovered_from_the_source_thread proves a fork keeps the turn
//   inputs its source answers with; fork_discards_the_new_thread_when_turn_input_hydration_fails
//   proves a fork the adapter cannot hydrate is deleted instead of left without an owner.
// - Refresh/resync: account metric, invalidation, old-refresh and projection-gap cases prove
//   refresh coalescing, epoch ownership and continued deltas without repeated resync publication.
// Fixture owner: this file's initialized_runtime* creates a fresh duplex RPC peer/session per
// case; the case controls protocol replies, events and optional store. No real Runtime is spawned.
// Trigger: the corresponding adapter group or shared protocol/fixture changes; SQLite retry
// is necessary when persistence/retry changes, not merely because another Runtime group changes.
// Minimum: cargo test --locked -p catalyst-core-service --test runtime <case> -- --exact
// Replace <case> with a full name above/in this file; 320 owns command and nonzero collection rules.
// Does not prove real Runtime compatibility, remote usage upload, process reaping or Windows;
// private retry-writer drain has its narrower owner in runtime_adapter::runtime_shutdown_tests.

use std::sync::Arc;
use std::time::Duration;

use catalyst_codex_runtime_client::{
    CodexRuntimeSession, RpcConnection, RuntimeClientConfig, SessionConfig, SessionError,
};
use catalyst_core_service::{
    ApprovalDecision, CodexConversationRuntime, ConversationUpdate, InteractionError,
    InteractionResponse, RuntimeError, RuntimeState, UsageOutbox,
};
use catalyst_protocol::{
    CatalystTurnStartParams, DesktopArchitecture, DesktopPlatform, ProtocolIdentity,
    ThreadModelUpdateParams, ThreadReasoningEffortUpdateParams, ThreadSettingsUpdateParams,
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

async fn respond_empty_turn_inputs(
    writer: &mut Writer,
    lines: &mut Lines,
    thread_id: &str,
    turn_ids: &[&str],
) {
    let request = read(lines).await;
    assert_eq!(request["method"], "catalyst/turn-inputs/list");
    assert_eq!(
        request["params"],
        json!({"threadId": thread_id, "turnIds": turn_ids})
    );
    respond(writer, &request["id"], json!({"inputs": []})).await;
}

async fn respond_turn_quota(writer: &mut Writer, lines: &mut Lines, remaining_points: f64) {
    let request = read(lines).await;
    assert_eq!(request["method"], "catalyst/account/quota");
    respond(
        writer,
        &request["id"],
        json!({
            "status": "available",
            "remainingPoints": remaining_points,
            "grantedPoints": 1000.0,
            "resetsAt": null
        }),
    )
    .await;
}

async fn initialized_runtime() -> (CodexConversationRuntime, Writer, Lines) {
    initialized_runtime_with_cache(None).await
}

async fn initialized_runtime_with_cache(
    projection_cache: Option<std::path::PathBuf>,
) -> (CodexConversationRuntime, Writer, Lines) {
    initialized_runtime_with_resources(projection_cache, None).await
}

async fn initialized_runtime_with_resources(
    projection_cache: Option<std::path::PathBuf>,
    usage_outbox: Option<Arc<UsageOutbox>>,
) -> (CodexConversationRuntime, Writer, Lines) {
    initialized_runtime_with_config(
        projection_cache,
        usage_outbox,
        RuntimeClientConfig::default(),
    )
    .await
}

async fn initialized_runtime_with_config(
    projection_cache: Option<std::path::PathBuf>,
    usage_outbox: Option<Arc<UsageOutbox>>,
    client_config: RuntimeClientConfig,
) -> (CodexConversationRuntime, Writer, Lines) {
    initialized_runtime_with_config_and_epoch(projection_cache, usage_outbox, client_config, 0)
        .await
}

async fn initialized_runtime_with_config_and_epoch(
    projection_cache: Option<std::path::PathBuf>,
    usage_outbox: Option<Arc<UsageOutbox>>,
    client_config: RuntimeClientConfig,
    account_epoch: u64,
) -> (CodexConversationRuntime, Writer, Lines) {
    let identity = ProtocolIdentity::pinned();
    let (client_io, server_io) = tokio::io::duplex(128 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (client, events) =
        RpcConnection::from_io_with_config(client_read, client_write, None, client_config);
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
    let request = read(&mut lines).await;
    respond(
        &mut server_write,
        &request["id"],
        json!({"userAgent": "test"}),
    )
    .await;
    let _initialized = read(&mut lines).await;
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
    let session = task.await.unwrap().unwrap();
    (
        CodexConversationRuntime::new_with_resources_and_account_epoch(
            session,
            events,
            projection_cache,
            usage_outbox,
            account_epoch,
        ),
        server_write,
        lines,
    )
}

fn thread(id: &str) -> Value {
    json!({
        "id": id, "preview": "hello", "ephemeral": true,
        "modelProvider": "deepseek", "cwd": "D:\\workspace", "turns": []
    })
}

fn thread_with_runtime_model(thread: Value, model: &str) -> Value {
    json!({
        "thread": thread,
        "model": model,
        "modelProvider": "catalyst"
    })
}

async fn send(writer: &mut Writer, message: Value) {
    writer
        .write_all(format!("{message}\n").as_bytes())
        .await
        .unwrap();
}

// Runtime notifications and server requests have separate queues: each barrier stays on the
// same queue as the preceding input whose absence of side effects is being asserted.
async fn notification_barrier(
    runtime: &CodexConversationRuntime,
    writer: &mut Writer,
    thread_id: &str,
) {
    let mut updates = runtime.subscribe_updates();
    send(
        writer,
        json!({"method": "thread/name/updated", "params": {
            "threadId": thread_id, "threadName": "notification-barrier"
        }}),
    )
    .await;
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            updates.recv().await.unwrap();
            if runtime
                .snapshot(thread_id)
                .is_some_and(|thread| thread.name.as_deref() == Some("notification-barrier"))
            {
                return;
            }
        }
    })
    .await
    .expect("notification queue barrier");
}

async fn server_request_barrier(writer: &mut Writer, lines: &mut Lines, id: &str) {
    send(
        writer,
        json!({"id": id, "method": "item/permissions/requestApproval", "params": {
            "threadId": "thread-1"
        }}),
    )
    .await;
    let response = tokio::time::timeout(Duration::from_secs(2), read(lines))
        .await
        .expect("server request queue barrier");
    assert_eq!(response["id"], id);
}

async fn wait_until(label: &str, mut predicate: impl FnMut() -> bool) {
    let result = tokio::time::timeout(Duration::from_secs(2), async {
        while !predicate() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    assert!(result.is_ok(), "timed out waiting for {label}");
}

async fn register_usage_catalog(
    runtime: &CodexConversationRuntime,
    writer: &mut Writer,
    lines: &mut Lines,
) {
    let catalog = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.list_providers().await }
    });
    let request = read(lines).await;
    assert_eq!(request["method"], "catalyst/provider/list");
    respond(
        writer,
        &request["id"],
        json!({
            "defaultModel": "deepseek-chat",
            "modelProviders": [{
                "id": "deepseek", "displayName": "DeepSeek", "selectable": true,
                "credentialStatus": "managed",
                "models": [{
                    "id": "deepseek-chat", "displayName": "DeepSeek Chat",
                    "supportedReasoningEfforts": ["high"], "defaultReasoningEffort": "high"
                }]
            }],
            "searchServices": []
        }),
    )
    .await;
    catalog.await.unwrap().unwrap();
}

async fn send_usage_turn_prefix(writer: &mut Writer, thread_id: &str, turn_id: &str) {
    send(
        writer,
        json!({"method": "thread/started", "params": {"thread": {
            "id": thread_id, "preview": "private", "ephemeral": true,
            "modelProvider": "deepseek", "model": "deepseek-chat",
            "cwd": "D:\\private", "turns": []
        }}}),
    )
    .await;
    send(
        writer,
        json!({"method": "turn/started", "params": {
            "threadId": thread_id,
            "turn": {"id": turn_id, "status": "inProgress", "items": []}
        }}),
    )
    .await;
    send(
        writer,
        json!({"method": "thread/tokenUsage/updated", "params": {
            "threadId": thread_id, "turnId": turn_id,
            "tokenUsage": {
                "total": {
                    "inputTokens": 100, "cachedInputTokens": 25,
                    "outputTokens": 30, "reasoningOutputTokens": 7, "totalTokens": 130
                },
                "last": {
                    "inputTokens": 100, "cachedInputTokens": 25,
                    "outputTokens": 30, "reasoningOutputTokens": 7, "totalTokens": 130
                },
                "modelContextWindow": 200000
            }
        }}),
    )
    .await;
}

async fn send_completed_usage_turn(writer: &mut Writer, thread_id: &str, turn_id: &str) {
    send_usage_turn_prefix(writer, thread_id, turn_id).await;
    send(
        writer,
        json!({"method": "turn/completed", "params": {
            "threadId": thread_id,
            "turn": {"id": turn_id, "status": "completed", "items": []}
        }}),
    )
    .await;
}

#[tokio::test]
async fn active_turn_count_includes_ephemeral_hidden_threads() {
    let (runtime, mut writer, _lines) = initialized_runtime().await;
    for (thread_id, turn_id, ephemeral) in [
        ("visible-thread", "visible-turn", false),
        ("hidden-ppt-thread", "hidden-ppt-turn", true),
    ] {
        send(
            &mut writer,
            json!({"method": "thread/started", "params": {"thread": {
                "id": thread_id, "preview": "private", "ephemeral": ephemeral,
                "modelProvider": "catalyst", "cwd": "D:\\workspace", "turns": []
            }}}),
        )
        .await;
        send(
            &mut writer,
            json!({"method": "turn/started", "params": {
                "threadId": thread_id,
                "turn": {"id": turn_id, "status": "inProgress", "items": []}
            }}),
        )
        .await;
    }
    wait_until("both active turns", || runtime.active_turn_count() == 2).await;

    send(
        &mut writer,
        json!({"method": "turn/completed", "params": {
            "threadId": "hidden-ppt-thread",
            "turn": {"id": "hidden-ppt-turn", "status": "completed", "items": []}
        }}),
    )
    .await;
    wait_until("one remaining active turn", || {
        runtime.active_turn_count() == 1
    })
    .await;

    send(
        &mut writer,
        json!({"method": "turn/completed", "params": {
            "threadId": "visible-thread",
            "turn": {"id": "visible-turn", "status": "interrupted", "items": []}
        }}),
    )
    .await;
    wait_until("no active turns", || runtime.active_turn_count() == 0).await;
}

#[cfg(any(
    all(target_os = "windows", target_arch = "x86_64"),
    all(target_os = "macos", target_arch = "aarch64")
))]
#[tokio::test]
async fn failed_persistence_retries_without_waiting_for_another_conversation_event() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("usage.sqlite3");
    let outbox = Arc::new(UsageOutbox::open(&path).unwrap());
    outbox.set_busy_timeout(Duration::from_millis(50)).unwrap();
    let (runtime, mut writer, mut lines) =
        initialized_runtime_with_resources(None, Some(Arc::clone(&outbox))).await;
    register_usage_catalog(&runtime, &mut writer, &mut lines).await;
    let blocker = rusqlite::Connection::open(&path).unwrap();
    blocker.execute_batch("BEGIN IMMEDIATE").unwrap();

    send_completed_usage_turn(&mut writer, "retry-thread", "retry-turn").await;
    wait_until("completed projection despite busy usage storage", || {
        runtime.snapshot("retry-thread").is_some_and(|thread| {
            thread
                .turns
                .first()
                .is_some_and(|turn| turn.state == catalyst_projections::TurnState::Completed)
        })
    })
    .await;
    assert_eq!(outbox.pending_count().unwrap(), 0);
    assert!(runtime.usage_persistence_retry_running());
    blocker.execute_batch("COMMIT").unwrap();

    tokio::time::timeout(Duration::from_secs(7), async {
        while outbox.pending_count().unwrap() != 1 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(7), async {
        while runtime.usage_persistence_retry_running() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    runtime.prepare_shutdown().await;
    assert!(!runtime.usage_persistence_retry_running());
}

#[cfg(any(
    all(target_os = "windows", target_arch = "x86_64"),
    all(target_os = "macos", target_arch = "aarch64")
))]
#[tokio::test]
async fn completed_model_usage_is_persisted_before_upload_with_the_stable_installation_id() {
    let directory = tempfile::tempdir().unwrap();
    let outbox = Arc::new(UsageOutbox::open(directory.path().join("usage.sqlite3")).unwrap());
    let installation_id = outbox.installation_id().to_string();
    let (runtime, mut writer, mut lines) =
        initialized_runtime_with_resources(None, Some(Arc::clone(&outbox))).await;

    register_usage_catalog(&runtime, &mut writer, &mut lines).await;
    send_completed_usage_turn(&mut writer, "usage-thread", "usage-turn").await;

    wait_until("persisted usage event", || {
        outbox.pending_count().unwrap() == 1
    })
    .await;
    let batch = outbox.ready_batch(i64::MAX).unwrap().unwrap();
    assert_eq!(batch.events[0].installation_id, installation_id);
    assert_eq!(batch.events[0].cached_input_tokens, 25);
    assert_eq!(batch.events[0].uncached_input_tokens, 75);
    assert_eq!(batch.events[0].output_tokens, 30);
    assert_eq!(batch.events[0].reasoning_output_tokens, 7);
    let encoded = serde_json::to_string(&batch.events[0]).unwrap();
    assert!(!encoded.contains("usage-thread"));
    assert!(!encoded.contains("usage-turn"));
    assert!(!encoded.contains("D:\\private"));
}

#[cfg(any(
    all(target_os = "windows", target_arch = "x86_64"),
    all(target_os = "macos", target_arch = "aarch64")
))]
#[tokio::test]
async fn non_retryable_turn_error_persists_observed_model_usage() {
    let directory = tempfile::tempdir().unwrap();
    let outbox = Arc::new(UsageOutbox::open(directory.path().join("usage.sqlite3")).unwrap());
    let (runtime, mut writer, mut lines) =
        initialized_runtime_with_resources(None, Some(Arc::clone(&outbox))).await;
    register_usage_catalog(&runtime, &mut writer, &mut lines).await;
    send_usage_turn_prefix(&mut writer, "error-thread", "error-turn").await;
    send(
        &mut writer,
        json!({"method": "error", "params": {
            "threadId": "error-thread", "turnId": "error-turn", "willRetry": false,
            "error": {"message": "terminal"}
        }}),
    )
    .await;

    wait_until("persisted terminal error usage", || {
        outbox.pending_count().unwrap() == 1
    })
    .await;
    let batch = outbox.ready_batch(i64::MAX).unwrap().unwrap();
    assert_eq!(batch.events[0].cached_input_tokens, 25);
    assert_eq!(batch.events[0].uncached_input_tokens, 75);
    assert_eq!(batch.events[0].output_tokens, 30);
    assert_eq!(batch.events[0].reasoning_output_tokens, 7);
}

#[cfg(any(
    all(target_os = "windows", target_arch = "x86_64"),
    all(target_os = "macos", target_arch = "aarch64")
))]
#[tokio::test]
async fn retryable_turn_error_waits_for_the_later_terminal_notification() {
    let directory = tempfile::tempdir().unwrap();
    let outbox = Arc::new(UsageOutbox::open(directory.path().join("usage.sqlite3")).unwrap());
    let (runtime, mut writer, mut lines) =
        initialized_runtime_with_resources(None, Some(Arc::clone(&outbox))).await;
    register_usage_catalog(&runtime, &mut writer, &mut lines).await;
    send_usage_turn_prefix(&mut writer, "retry-thread", "retry-turn").await;
    send(
        &mut writer,
        json!({"method": "error", "params": {
            "threadId": "retry-thread", "turnId": "retry-turn", "willRetry": true,
            "error": {"message": "retrying"}
        }}),
    )
    .await;
    notification_barrier(&runtime, &mut writer, "retry-thread").await;
    assert_eq!(outbox.pending_count().unwrap(), 0);

    send(
        &mut writer,
        json!({"method": "turn/completed", "params": {
            "threadId": "retry-thread",
            "turn": {"id": "retry-turn", "status": "completed", "items": []}
        }}),
    )
    .await;
    wait_until("persisted retried turn usage", || {
        outbox.pending_count().unwrap() == 1
    })
    .await;
}

#[cfg(not(any(
    all(target_os = "windows", target_arch = "x86_64"),
    all(target_os = "macos", target_arch = "aarch64")
)))]
#[tokio::test]
async fn unsupported_desktop_platform_drops_model_usage_without_persisting_it() {
    let directory = tempfile::tempdir().unwrap();
    let outbox = Arc::new(UsageOutbox::open(directory.path().join("usage.sqlite3")).unwrap());
    let (runtime, mut writer, mut lines) =
        initialized_runtime_with_resources(None, Some(Arc::clone(&outbox))).await;
    register_usage_catalog(&runtime, &mut writer, &mut lines).await;

    send_completed_usage_turn(&mut writer, "unsupported-thread", "unsupported-turn").await;
    wait_until("completed unsupported-platform projection", || {
        runtime
            .snapshot("unsupported-thread")
            .and_then(|thread| thread.turns.into_iter().next())
            .is_some_and(|turn| turn.state == catalyst_projections::TurnState::Completed)
    })
    .await;

    assert_eq!(outbox.pending_count().unwrap(), 0);
    assert_eq!(runtime.model_usage_stats().dropped_no_identity, 1);
    assert!(!runtime.usage_persistence_retry_running());
}

#[tokio::test]
async fn discovered_account_epoch_changes_hide_but_preserve_old_events() {
    let directory = tempfile::tempdir().unwrap();
    let outbox = Arc::new(UsageOutbox::open(directory.path().join("usage.sqlite3")).unwrap());
    let (runtime, _writer, _lines) =
        initialized_runtime_with_resources(None, Some(Arc::clone(&outbox))).await;
    outbox
        .activate_session("previous-user", "previous-device")
        .unwrap();
    let event = catalyst_codex_runtime_client::UsageEvent {
        schema_version: 1,
        event_id: "00000000-0000-4000-8000-000000000002".into(),
        occurred_at: chrono::Utc::now().to_rfc3339(),
        installation_id: outbox.installation_id().to_string(),
        client_platform: catalyst_codex_runtime_client::UsageClientPlatform::WindowsX64,
        desktop_version: "0.1.4".into(),
        provider_id: "deepseek".into(),
        requested_model_id: "deepseek-chat".into(),
        effective_model_id: "deepseek-chat".into(),
        input_tokens: 10,
        cached_input_tokens: 2,
        uncached_input_tokens: 8,
        output_tokens: 3,
        reasoning_output_tokens: 1,
        call_count: None,
        max_call_input_tokens: None,
        max_active_context_tokens: None,
        cache_reset_count: None,
        max_call_gap_ms: None,
        cache_detail_available: None,
        reasoning_detail_available: None,
    };
    outbox.enqueue_event(event, 1).unwrap();
    let upload = runtime.usage_session_barrier().read_owned().await;
    let transition = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.advance_account_epoch().await }
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(outbox.pending_count().unwrap(), 1);
    drop(upload);
    transition.await.unwrap();
    assert_eq!(outbox.pending_count().unwrap(), 0);
    outbox
        .activate_session("previous-user", "previous-device")
        .unwrap();
    assert_eq!(outbox.pending_count().unwrap(), 1);
}

#[tokio::test]
async fn settings_update_does_not_resume_a_thread_started_in_this_runtime() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let start = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.start_thread().await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/start");
    respond(
        &mut writer,
        &request["id"],
        thread_with_runtime_model(thread("thread-new"), "deepseek/deepseek-v4-pro"),
    )
    .await;
    start.await.unwrap().unwrap();

    let update = tokio::spawn({
        let runtime = runtime.clone();
        async move {
            runtime
                .update_thread_settings(ThreadSettingsUpdateParams::new(
                    "thread-new",
                    Some("high".to_string()),
                    None,
                    None,
                    None,
                ))
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/settings/update");
    respond(&mut writer, &request["id"], json!({})).await;
    update.await.unwrap().unwrap();
}

#[tokio::test]
async fn thread_start_projects_the_requested_reasoning_effort() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let start = tokio::spawn({
        let runtime = runtime.clone();
        async move {
            runtime
                .start_thread_with(ThreadStartParams::persistent().with_reasoning_effort("xhigh"))
                .await
        }
    });

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/start");
    assert_eq!(
        request["params"]["config"]["model_reasoning_effort"],
        "xhigh"
    );
    respond(
        &mut writer,
        &request["id"],
        thread_with_runtime_model(thread("thread-xhigh"), "qwen/qwen3.7-plus"),
    )
    .await;

    let projected = start.await.unwrap().unwrap();
    assert_eq!(projected.reasoning_effort.as_deref(), Some("xhigh"));
}

#[tokio::test]
async fn direct_reasoning_effort_update_returns_the_updated_projection() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let start = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.start_thread().await }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        thread_with_runtime_model(thread("thread-effort"), "qwen/qwen3.7-plus"),
    )
    .await;
    start.await.unwrap().unwrap();

    let update = tokio::spawn({
        let runtime = runtime.clone();
        async move {
            runtime
                .update_thread_reasoning_effort(ThreadReasoningEffortUpdateParams::new(
                    "thread-effort",
                    "xhigh",
                ))
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/settings/update");
    assert_eq!(
        request["params"],
        json!({"threadId": "thread-effort", "effort": "xhigh"})
    );
    respond(&mut writer, &request["id"], json!({})).await;

    let projected = update.await.unwrap().unwrap();
    assert_eq!(projected.reasoning_effort.as_deref(), Some("xhigh"));
}

#[tokio::test]
async fn model_update_projects_its_compatible_reasoning_effort() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let start = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.start_thread().await }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        thread_with_runtime_model(thread("thread-model-effort"), "qwen/qwen3.7-plus"),
    )
    .await;
    start.await.unwrap().unwrap();

    let update = tokio::spawn({
        let runtime = runtime.clone();
        async move {
            runtime
                .update_thread_model(
                    ThreadModelUpdateParams::new("thread-model-effort", "openai/gpt-5.6-terra")
                        .with_effort("xhigh"),
                    "catalyst".to_string(),
                    None,
                )
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/settings/update");
    respond(&mut writer, &request["id"], json!({})).await;

    let projected = update.await.unwrap().unwrap();
    assert_eq!(projected.model.as_deref(), Some("openai/gpt-5.6-terra"));
    assert_eq!(projected.reasoning_effort.as_deref(), Some("xhigh"));
}

#[tokio::test]
async fn turn_start_loads_a_restored_thread_once_per_runtime() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let first_turn = tokio::spawn({
        let runtime = runtime.clone();
        async move {
            runtime
                .start_turn(CatalystTurnStartParams::plain(
                    "request-1",
                    "thread-restored",
                    0,
                    "hello",
                ))
                .await
        }
    });
    respond_turn_quota(&mut writer, &mut lines, 1000.0).await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/resume");
    assert_eq!(
        request["params"],
        json!({
            "threadId": "thread-restored",
            "excludeTurns": true,
            "initialTurnsPage": {"limit": 50, "sortDirection": "desc", "itemsView": "full"}
        })
    );
    let mut response = thread_with_runtime_model(
        json!({
            "id": "thread-restored", "preview": "restored", "ephemeral": false,
            "modelProvider": "deepseek", "cwd": "D:\\workspace", "turns": []
        }),
        "deepseek/deepseek-v4-pro",
    );
    response["initialTurnsPage"] = json!({
        "data": [{"id": "turn-old", "status": "completed", "items": []}],
        "nextCursor": null,
        "backwardsCursor": null
    });
    respond(&mut writer, &request["id"], response).await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/turn-inputs/list");
    respond(&mut writer, &request["id"], json!({"inputs": []})).await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/turn/start");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "clientRequestId": "request-1",
            "threadId": "thread-restored",
            "turnId": "turn-1",
            "presentation": {
                "turnId": "turn-1", "visibleSkills": [], "selectedSkills": []
            },
            "input": {
                "clientRequestId": "request-1",
                "threadId": "thread-restored",
                "turnId": "turn-1",
                "attachments": []
            }
        }),
    )
    .await;
    first_turn.await.unwrap().unwrap();

    let second_turn = tokio::spawn({
        let runtime = runtime.clone();
        async move {
            runtime
                .start_turn(CatalystTurnStartParams::plain(
                    "request-2",
                    "thread-restored",
                    0,
                    "hello again",
                ))
                .await
        }
    });
    respond_turn_quota(&mut writer, &mut lines, 1000.0).await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/turn/start");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "clientRequestId": "request-2",
            "threadId": "thread-restored",
            "turnId": "turn-2",
            "presentation": {
                "turnId": "turn-2", "visibleSkills": [], "selectedSkills": []
            },
            "input": {
                "clientRequestId": "request-2",
                "threadId": "thread-restored",
                "turnId": "turn-2",
                "attachments": []
            }
        }),
    )
    .await;
    second_turn.await.unwrap().unwrap();
}

#[tokio::test]
async fn turn_start_rejects_exhausted_points_before_loading_the_thread() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let start = tokio::spawn({
        let runtime = runtime.clone();
        async move {
            runtime
                .start_turn(CatalystTurnStartParams::plain(
                    "request-exhausted",
                    "thread-restored",
                    0,
                    "hello",
                ))
                .await
        }
    });

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/quota");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "status": "available",
            "remainingPoints": 0.0,
            "grantedPoints": 1000.0,
            "resetsAt": null
        }),
    )
    .await;

    assert!(matches!(
        start.await.unwrap(),
        Err(RuntimeError::PointsExhausted)
    ));
    assert!(
        tokio::time::timeout(Duration::from_millis(100), read(&mut lines))
            .await
            .is_err(),
        "an exhausted account must not load a thread or start a turn"
    );
}

#[tokio::test]
async fn turn_start_settles_pending_usage_before_reading_quota() {
    let directory = tempfile::tempdir().unwrap();
    let outbox = Arc::new(UsageOutbox::open(directory.path().join("usage.sqlite3")).unwrap());
    let (runtime, mut writer, mut lines) =
        initialized_runtime_with_resources(None, Some(Arc::clone(&outbox))).await;
    let event = catalyst_codex_runtime_client::UsageEvent {
        schema_version: 1,
        event_id: "00000000-0000-4000-8000-000000000003".into(),
        occurred_at: chrono::Utc::now().to_rfc3339(),
        installation_id: outbox.installation_id().to_string(),
        client_platform: catalyst_codex_runtime_client::UsageClientPlatform::WindowsX64,
        desktop_version: "0.1.4".into(),
        provider_id: "deepseek".into(),
        requested_model_id: "deepseek-chat".into(),
        effective_model_id: "deepseek-chat".into(),
        input_tokens: 10,
        cached_input_tokens: 2,
        uncached_input_tokens: 8,
        output_tokens: 3,
        reasoning_output_tokens: 1,
        call_count: None,
        max_call_input_tokens: None,
        max_active_context_tokens: None,
        cache_reset_count: None,
        max_call_gap_ms: None,
        cache_detail_available: None,
        reasoning_detail_available: None,
    };
    outbox
        .enqueue_event(event.clone(), chrono::Utc::now().timestamp())
        .unwrap();

    let start = tokio::spawn({
        let runtime = runtime.clone();
        async move {
            runtime
                .start_turn(CatalystTurnStartParams::plain(
                    "request-after-usage",
                    "thread-restored",
                    0,
                    "hello",
                ))
                .await
        }
    });

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/usage/events/submit");
    respond(
        &mut writer,
        &request["id"],
        json!({"accepted": [event.event_id], "duplicate": [], "rejected": []}),
    )
    .await;
    let mut methods = Vec::new();
    for _ in 0..4 {
        let request = read(&mut lines).await;
        let method = request["method"].as_str().unwrap();
        methods.push(method.to_owned());
        let result = match method {
            "account/rateLimits/read" | "account/usage/read" => {
                account_metric_result(&request["method"], 0.0)
            }
            "catalyst/account/quota" => json!({
                "status": "available",
                "remainingPoints": 0.0,
                "grantedPoints": 1000.0,
                "resetsAt": null
            }),
            method => panic!("unexpected post-ack account request {method}"),
        };
        respond(&mut writer, &request["id"], result).await;
    }
    methods.sort();
    assert_eq!(
        methods,
        [
            "account/rateLimits/read",
            "account/usage/read",
            "catalyst/account/quota",
            "catalyst/account/quota",
        ]
    );

    assert!(matches!(
        start.await.unwrap(),
        Err(RuntimeError::PointsExhausted)
    ));
    assert_eq!(outbox.pending_count().unwrap(), 0);
}

#[tokio::test]
async fn turn_start_fails_closed_when_quota_is_unavailable() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let start = tokio::spawn({
        let runtime = runtime.clone();
        async move {
            runtime
                .start_turn(CatalystTurnStartParams::plain(
                    "request-unavailable",
                    "thread-restored",
                    0,
                    "hello",
                ))
                .await
        }
    });

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/quota");
    respond(
        &mut writer,
        &request["id"],
        json!({"status": "unavailable"}),
    )
    .await;

    assert!(matches!(
        start.await.unwrap(),
        Err(RuntimeError::QuotaUnavailable)
    ));
    assert!(
        tokio::time::timeout(Duration::from_millis(100), read(&mut lines))
            .await
            .is_err(),
        "unknown quota must not load a thread or start a turn"
    );
}

#[tokio::test]
async fn turn_start_fails_closed_when_the_quota_request_fails() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let start = tokio::spawn({
        let runtime = runtime.clone();
        async move {
            runtime
                .start_turn(CatalystTurnStartParams::plain(
                    "request-error",
                    "thread-restored",
                    0,
                    "hello",
                ))
                .await
        }
    });

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/quota");
    send(
        &mut writer,
        json!({
            "id": request["id"],
            "error": {"code": -32603, "message": "quota unavailable"}
        }),
    )
    .await;

    assert!(matches!(
        start.await.unwrap(),
        Err(RuntimeError::QuotaUnavailable)
    ));
    assert!(
        tokio::time::timeout(Duration::from_millis(100), read(&mut lines))
            .await
            .is_err(),
        "a failed quota request must not load a thread or start a turn"
    );
}

#[tokio::test]
async fn native_compact_tracks_completion_without_synthesizing_duplicate_items() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    send(
        &mut writer,
        json!({"method": "thread/started", "params": {"thread": thread("thread-1")}}),
    )
    .await;
    send(
        &mut writer,
        json!({"method": "turn/started", "params": {
            "threadId": "thread-1",
            "turn": {"id": "turn-compact", "status": "inProgress", "items": []}
        }}),
    )
    .await;
    wait_until("loaded thread", || runtime.snapshot("thread-1").is_some()).await;

    let compact = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.compact_thread("thread-1").await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/compact/start");
    assert_eq!(request["params"], json!({"threadId": "thread-1"}));
    respond(&mut writer, &request["id"], json!({})).await;
    compact.await.unwrap().unwrap();
    assert!(runtime.is_compacting("thread-1"));

    send(
        &mut writer,
        json!({"method": "item/started", "params": {
            "threadId": "thread-1", "turnId": "turn-compact",
            "item": {"type": "contextCompaction", "id": "compact-1"}
        }}),
    )
    .await;
    send(
        &mut writer,
        json!({"method": "item/completed", "params": {
            "threadId": "thread-1", "turnId": "turn-compact",
            "item": {"type": "contextCompaction", "id": "compact-1"}
        }}),
    )
    .await;
    wait_until("native compact completion", || {
        !runtime.is_compacting("thread-1")
    })
    .await;

    let snapshot = runtime.snapshot("thread-1").unwrap();
    assert_eq!(snapshot.turns[0].items.len(), 1);
    assert_eq!(snapshot.turns[0].items[0].id, "compact-1");
}

#[tokio::test]
async fn native_compact_rejects_an_unknown_thread_before_rpc() {
    let (runtime, _writer, mut lines) = initialized_runtime().await;

    assert!(matches!(
        runtime.compact_thread("missing").await,
        Err(RuntimeError::UnknownThread)
    ));
    assert!(
        tokio::time::timeout(Duration::from_millis(50), lines.next_line())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn native_token_status_uses_the_persisted_lower_auto_compact_threshold() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let mut updates = runtime.subscribe_updates();
    let read_settings = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.read_auto_compact_settings().await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "config/read");
    respond(
        &mut writer,
        &request["id"],
        json!({
            "config": {
                "model_auto_compact_enabled": true,
                "model_auto_compact_token_limit": 80000,
                "model_auto_compact_token_limit_scope": "total",
            },
            "origins": {}
        }),
    )
    .await;
    read_settings.await.unwrap().unwrap();
    send(
        &mut writer,
        json!({"method": "thread/tokenUsage/updated", "params": {
            "threadId": "thread-1", "turnId": "turn-1",
            "tokenUsage": {
                "total": {"totalTokens": 90000, "inputTokens": 70000, "cachedInputTokens": 20000, "outputTokens": 20000, "reasoningOutputTokens": 0},
                "last": {"totalTokens": 90000, "inputTokens": 70000, "cachedInputTokens": 20000, "outputTokens": 20000, "reasoningOutputTokens": 0},
                "modelContextWindow": 128000
            }
        }}),
    )
    .await;

    let update = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let ConversationUpdate::ContextUsageChanged { usage, .. } =
                updates.recv().await.unwrap()
            {
                break usage;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(update.auto_compact_scope_limit, Some(80_000));
    assert_eq!(update.tokens_until_compaction, Some(0));
}

async fn next_context_usage(
    updates: &mut tokio::sync::broadcast::Receiver<ConversationUpdate>,
) -> catalyst_local_api::ContextUsageResource {
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let ConversationUpdate::ContextUsageChanged { usage, .. } =
                updates.recv().await.unwrap()
            {
                break usage;
            }
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn disabled_auto_compact_status_uses_only_the_full_context_safety_boundary() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let mut updates = runtime.subscribe_updates();
    let read_settings = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.read_auto_compact_settings().await }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({
            "config": {
                "model_auto_compact_enabled": false,
                "model_auto_compact_token_limit": 80000,
                "model_auto_compact_token_limit_scope": "total"
            },
            "origins": {}
        }),
    )
    .await;
    read_settings.await.unwrap().unwrap();
    send(
        &mut writer,
        json!({"method": "thread/tokenUsage/updated", "params": {
            "threadId": "thread-1", "turnId": "turn-1",
            "tokenUsage": {
                "total": {"totalTokens": 90000, "inputTokens": 70000, "cachedInputTokens": 20000, "outputTokens": 20000, "reasoningOutputTokens": 0},
                "last": {"totalTokens": 90000, "inputTokens": 70000, "cachedInputTokens": 20000, "outputTokens": 20000, "reasoningOutputTokens": 0},
                "modelContextWindow": 128000
            }
        }}),
    )
    .await;

    let usage = next_context_usage(&mut updates).await;
    assert_eq!(usage.active_context_tokens, 90_000);
    assert_eq!(usage.auto_compact_scope_tokens, 90_000);
    assert_eq!(usage.auto_compact_scope_limit, None);
    assert_eq!(usage.full_context_window_limit, Some(128_000));
    assert_eq!(usage.tokens_until_compaction, Some(38_000));
}

#[tokio::test]
async fn body_after_prefix_status_tracks_growth_without_losing_the_full_context_boundary() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let mut updates = runtime.subscribe_updates();
    let read_settings = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.read_auto_compact_settings().await }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({
            "config": {
                "model_auto_compact_enabled": true,
                "model_auto_compact_token_limit": 80000,
                "model_auto_compact_token_limit_scope": "body_after_prefix"
            },
            "origins": {}
        }),
    )
    .await;
    read_settings.await.unwrap().unwrap();

    for (turn, total) in [("turn-1", 50_000), ("turn-2", 70_000)] {
        send(
            &mut writer,
            json!({"method": "thread/tokenUsage/updated", "params": {
                "threadId": "thread-1", "turnId": turn,
                "tokenUsage": {
                    "total": {"totalTokens": total, "inputTokens": total, "cachedInputTokens": 0, "outputTokens": 0, "reasoningOutputTokens": 0},
                    "last": {"totalTokens": total, "inputTokens": total, "cachedInputTokens": 0, "outputTokens": 0, "reasoningOutputTokens": 0},
                    "modelContextWindow": 128000
                }
            }}),
        )
        .await;
    }

    let first = next_context_usage(&mut updates).await;
    let second = next_context_usage(&mut updates).await;
    assert_eq!(first.auto_compact_scope_tokens, 0);
    assert_eq!(first.auto_compact_scope_limit, Some(80_000));
    assert_eq!(first.tokens_until_compaction, Some(78_000));
    assert_eq!(second.active_context_tokens, 70_000);
    assert_eq!(second.auto_compact_scope_tokens, 20_000);
    assert_eq!(second.tokens_until_compaction, Some(58_000));
}

#[tokio::test]
async fn event_pump_isolates_threads_preserves_reasoning_and_routes_server_requests() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    send(
        &mut writer,
        json!({"method": "thread/started", "params": {"thread": thread("thread-1")}}),
    )
    .await;
    send(
        &mut writer,
        json!({"method": "thread/started", "params": {"thread": thread("thread-2")}}),
    )
    .await;
    send(
        &mut writer,
        json!({"method": "turn/started", "params": {
            "threadId": "thread-1",
            "turn": {"id": "turn-1", "status": "inProgress", "error": null, "items": []}
        }}),
    )
    .await;
    send(
        &mut writer,
        json!({"method": "item/started", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "startedAtMs": 1,
            "item": {"type": "reasoning", "id": "reasoning-1", "summary": [], "content": []}
        }}),
    )
    .await;
    send(
        &mut writer,
        json!({"method": "item/reasoning/summaryTextDelta", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "reasoning-1",
            "delta": "summary", "summaryIndex": 0
        }}),
    )
    .await;
    send(
        &mut writer,
        json!({"method": "item/reasoning/textDelta", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "reasoning-1",
            "delta": "detail", "contentIndex": 0
        }}),
    )
    .await;

    wait_until("reasoning projection", || {
        runtime
            .snapshot("thread-1")
            .is_some_and(|view| !view.turns.is_empty() && !view.turns[0].items.is_empty())
    })
    .await;
    let first = runtime.snapshot("thread-1").unwrap();
    assert_eq!(first.turns[0].items[0].reasoning_summary, ["summary"]);
    assert_eq!(first.turns[0].items[0].reasoning_content, ["detail"]);
    assert!(runtime.snapshot("thread-2").unwrap().turns.is_empty());

    send(
        &mut writer,
        json!({"id": "approval-1", "method": "item/commandExecution/requestApproval", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "command-1",
            "startedAtMs": 1, "command": "cargo test", "cwd": "D:\\workspace"
        }}),
    )
    .await;
    wait_until("command approval", || {
        runtime.pending_interactions().len() == 1
    })
    .await;
    let pending = runtime.pending_interactions();
    runtime
        .respond_to_interaction(
            &pending[0].id,
            InteractionResponse::Approval(ApprovalDecision::Decline),
        )
        .await
        .unwrap();
    assert_eq!(
        read(&mut lines).await,
        json!({"id": "approval-1", "result": {"decision": "decline"}})
    );
    assert!(matches!(
        runtime
            .respond_to_interaction(
                &pending[0].id,
                InteractionResponse::Approval(ApprovalDecision::Accept)
            )
            .await,
        Err(RuntimeError::Interaction(InteractionError::NotPending))
    ));

    send(
        &mut writer,
        json!({"id": 99, "method": "future/request", "params": {}}),
    )
    .await;
    assert_eq!(
        read(&mut lines).await,
        json!({
            "id": 99,
            "error": {
                "code": -32601,
                "message": "unsupported server request",
                "data": {"method": "future/request"}
            }
        })
    );

    send(
        &mut writer,
        json!({
            "id": "dynamic-unsupported",
            "method": "item/tool/call",
            "params": {
                "threadId": "thread-1", "turnId": "turn-1", "callId": "call-1",
                "namespace": "tickets", "tool": "lookup", "arguments": {"id": "secret"}
            }
        }),
    )
    .await;
    assert_eq!(
        read(&mut lines).await,
        json!({
            "id": "dynamic-unsupported",
            "error": {
                "code": -32601,
                "message": "unsupported server request",
                "data": {"method": "item/tool/call"}
            }
        })
    );
    assert!(runtime.pending_interactions().is_empty());

    let mut updates = runtime.subscribe_updates();
    send(
        &mut writer,
        json!({
            "id": "invalid-permission",
            "method": "item/permissions/requestApproval",
            "params": {"threadId": "thread-1"}
        }),
    )
    .await;
    assert_eq!(
        read(&mut lines).await,
        json!({
            "id": "invalid-permission",
            "error": {
                "code": -32602,
                "message": "invalid server request parameters",
                "data": {"method": "item/permissions/requestApproval"}
            }
        })
    );
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), updates.recv())
            .await
            .expect("malformed known request must publish resync")
            .unwrap(),
        ConversationUpdate::ResyncRequired {
            thread_id: String::new(),
        }
    );

    send(
        &mut writer,
        json!({"id": 100, "method": "item/fileChange/requestApproval", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "file-1",
            "startedAtMs": 1
        }}),
    )
    .await;
    wait_until("file approval", || {
        runtime.pending_interactions().len() == 1
    })
    .await;
    send(
        &mut writer,
        json!({
            "method": "serverRequest/resolved",
            "params": {"threadId": "thread-1", "requestId": 100}
        }),
    )
    .await;
    wait_until("server-resolved interaction removal", || {
        runtime.pending_interactions().is_empty()
    })
    .await;
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), updates.recv())
            .await
            .unwrap()
            .unwrap(),
        ConversationUpdate::InteractionsChanged
    );
    while updates.try_recv().is_ok() {}

    send(
        &mut writer,
        json!({
            "method": "serverRequest/resolved",
            "params": {"threadId": "thread-1", "requestId": 102}
        }),
    )
    .await;
    send(
        &mut writer,
        json!({
            "id": "race-order-barrier",
            "method": "item/permissions/requestApproval",
            "params": {"threadId": "thread-1"}
        }),
    )
    .await;
    assert_eq!(read(&mut lines).await["id"], json!("race-order-barrier"));
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), updates.recv())
            .await
            .unwrap()
            .unwrap(),
        ConversationUpdate::ResyncRequired {
            thread_id: String::new(),
        }
    );
    send(
        &mut writer,
        json!({"id": 102, "method": "item/fileChange/requestApproval", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "file-race",
            "startedAtMs": 2
        }}),
    )
    .await;
    server_request_barrier(&mut writer, &mut lines, "file-race-processed").await;
    assert!(runtime.pending_interactions().is_empty());

    send(
        &mut writer,
        json!({"id": 101, "method": "item/fileChange/requestApproval", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "file-2",
            "startedAtMs": 2
        }}),
    )
    .await;
    wait_until("second file approval", || {
        runtime.pending_interactions().len() == 1
    })
    .await;
    writer.shutdown().await.unwrap();
    wait_until("runtime degradation", || {
        runtime.state() == RuntimeState::Degraded
    })
    .await;
    assert!(runtime.pending_interactions().is_empty());
}

#[tokio::test]
async fn resolved_server_requests_release_transport_capacity_in_both_event_orders() {
    let config = RuntimeClientConfig {
        max_inbound_pending_requests: 1,
        ..RuntimeClientConfig::default()
    };
    let (runtime, mut writer, mut lines) =
        initialized_runtime_with_config(None, None, config).await;

    send(
        &mut writer,
        json!({
            "method": "serverRequest/resolved",
            "params": {"threadId": "thread-1", "requestId": 1}
        }),
    )
    .await;
    send(
        &mut writer,
        json!({"id": 1, "method": "item/fileChange/requestApproval", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "file-race",
            "startedAtMs": 1
        }}),
    )
    .await;
    // This case deliberately has one inbound slot. Sending another request as a barrier
    // would itself overflow admission before the first request is abandoned. Keep the
    // bounded scheduling allowance; the following requests prove capacity is reusable.
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(runtime.pending_interactions().is_empty());

    send(
        &mut writer,
        json!({"id": 2, "method": "item/fileChange/requestApproval", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "file-normal",
            "startedAtMs": 2
        }}),
    )
    .await;
    wait_until("request after resolved-before-request", || {
        runtime.pending_interactions().len() == 1
    })
    .await;
    send(
        &mut writer,
        json!({
            "method": "serverRequest/resolved",
            "params": {"threadId": "thread-1", "requestId": 2}
        }),
    )
    .await;
    wait_until("registered request resolution", || {
        runtime.pending_interactions().is_empty()
    })
    .await;

    send(
        &mut writer,
        json!({"id": 3, "method": "item/fileChange/requestApproval", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "file-after",
            "startedAtMs": 3
        }}),
    )
    .await;
    wait_until("request after registered resolution", || {
        runtime.pending_interactions().len() == 1
    })
    .await;
    assert_eq!(runtime.state(), RuntimeState::Ready);
}

#[tokio::test]
async fn authoritative_reads_replace_partial_projection_and_turn_ids_are_validated() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let start = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.start_thread().await }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        thread_with_runtime_model(thread("thread-1"), "deepseek/deepseek-v4-pro"),
    )
    .await;
    let started = start.await.unwrap().unwrap();
    assert_eq!(started.model.as_deref(), Some("deepseek/deepseek-v4-pro"));
    assert_eq!(started.model_provider, "catalyst");

    let read_task = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.read_thread("thread-1").await }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({"thread": {
            "id": "thread-1", "preview": "restored", "ephemeral": true,
            "modelProvider": "deepseek", "cwd": "D:\\workspace",
            "turns": [{"id": "turn-restored", "status": "completed", "error": null, "items": []}]
        }}),
    )
    .await;
    respond_empty_turn_inputs(&mut writer, &mut lines, "thread-1", &["turn-restored"]).await;
    let restored = read_task.await.unwrap().unwrap();
    assert_eq!(restored.preview, "restored");
    assert_eq!(restored.turns[0].id, "turn-restored");
    assert_eq!(restored.model.as_deref(), Some("deepseek/deepseek-v4-pro"));
    assert_eq!(restored.model_provider, "deepseek");

    let turn_task = tokio::spawn({
        let runtime = runtime.clone();
        async move {
            runtime
                .start_turn(CatalystTurnStartParams::plain(
                    "request-1",
                    "thread-1",
                    0,
                    "hello",
                ))
                .await
        }
    });
    respond_turn_quota(&mut writer, &mut lines, 1000.0).await;
    let turn = read(&mut lines).await;
    assert_eq!(turn["method"], "catalyst/turn/start");
    respond(
        &mut writer,
        &turn["id"],
        json!({
            "clientRequestId": "request-1", "threadId": "thread-1", "turnId": "turn-1",
            "presentation": {"turnId": "different", "profile": {"type": "default"}, "visibleSkills": [], "selectedSkills": []},
            "input": {
                "clientRequestId": "request-1", "threadId": "thread-1", "turnId": "turn-1",
                "attachments": []
            }
        }),
    )
    .await;
    assert!(matches!(
        turn_task.await.unwrap(),
        Err(RuntimeError::Session(SessionError::InvalidResponse))
    ));
}

#[tokio::test]
async fn authoritative_read_restores_cached_cards_omitted_by_rollout_history() {
    let directory = tempfile::tempdir().unwrap();
    let (runtime, mut writer, mut lines) =
        initialized_runtime_with_cache(Some(directory.path().to_path_buf())).await;
    send(
        &mut writer,
        json!({"method": "thread/started", "params": {"thread": {
            "id": "thread-1", "preview": "hello", "ephemeral": false,
            "modelProvider": "catalyst", "cwd": "D:\\workspace", "turns": []
        }}}),
    )
    .await;
    send(
        &mut writer,
        json!({"method": "turn/started", "params": {
            "threadId": "thread-1",
            "turn": {"id": "turn-1", "status": "inProgress", "items": []}
        }}),
    )
    .await;
    send(
        &mut writer,
        json!({"method": "item/started", "params": {
            "threadId": "thread-1", "turnId": "turn-1",
            "item": {"type": "reasoning", "id": "reasoning-1", "summary": [], "content": []}
        }}),
    )
    .await;
    send(
        &mut writer,
        json!({"method": "item/completed", "params": {
            "threadId": "thread-1", "turnId": "turn-1",
            "item": {"type": "reasoning", "id": "reasoning-1", "summary": ["kept"], "content": ["detail"]}
        }}),
    )
    .await;
    send(
        &mut writer,
        json!({"method": "turn/completed", "params": {
            "threadId": "thread-1",
            "turn": {"id": "turn-1", "status": "interrupted", "items": []}
        }}),
    )
    .await;
    wait_until("terminal projection", || {
        runtime.snapshot("thread-1").is_some_and(|thread| {
            thread
                .turns
                .first()
                .is_some_and(|turn| turn.state == catalyst_projections::TurnState::Interrupted)
        })
    })
    .await;
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let cached_reasoning = std::fs::read_dir(directory.path())
                .ok()
                .and_then(|mut entries| entries.next()?.ok())
                .and_then(|entry| std::fs::read(entry.path()).ok())
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .and_then(|value| value["turns"][0]["items"].as_array().map(Vec::len))
                == Some(1);
            if cached_reasoning {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();

    let read_task = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.read_thread("thread-1").await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/read");
    respond(
        &mut writer,
        &request["id"],
        json!({"thread": {
            "id": "thread-1", "preview": "hello", "ephemeral": false,
            "modelProvider": "catalyst", "cwd": "D:\\workspace",
            "turns": [{"id": "turn-1", "status": "interrupted", "items": []}]
        }}),
    )
    .await;
    respond_empty_turn_inputs(&mut writer, &mut lines, "thread-1", &["turn-1"]).await;

    let restored = read_task.await.unwrap().unwrap();
    assert_eq!(restored.turns[0].items.len(), 1);
    assert_eq!(restored.turns[0].items[0].reasoning_summary, ["kept"]);
    assert_eq!(restored.turns[0].items[0].reasoning_content, ["detail"]);
}

#[tokio::test]
async fn active_authoritative_read_restores_cards_completed_before_the_turn_finishes() {
    let directory = tempfile::tempdir().unwrap();
    let (runtime, mut writer, mut lines) =
        initialized_runtime_with_cache(Some(directory.path().to_path_buf())).await;
    send(
        &mut writer,
        json!({"method": "thread/started", "params": {"thread": {
            "id": "thread-1", "preview": "hello", "ephemeral": false,
            "modelProvider": "catalyst", "cwd": "D:\\workspace", "turns": []
        }}}),
    )
    .await;
    send(
        &mut writer,
        json!({"method": "turn/started", "params": {
            "threadId": "thread-1",
            "turn": {"id": "turn-1", "status": "inProgress", "items": []}
        }}),
    )
    .await;
    send(
        &mut writer,
        json!({"method": "item/started", "params": {
            "threadId": "thread-1", "turnId": "turn-1",
            "item": {"type": "reasoning", "id": "reasoning-1", "summary": [], "content": []}
        }}),
    )
    .await;
    send(
        &mut writer,
        json!({"method": "item/completed", "params": {
            "threadId": "thread-1", "turnId": "turn-1",
            "item": {"type": "reasoning", "id": "reasoning-1", "summary": ["kept while active"], "content": ["detail"]}
        }}),
    )
    .await;
    send(
        &mut writer,
        json!({"method": "item/completed", "params": {
            "threadId": "thread-1", "turnId": "turn-1",
            "item": {
                "type": "dynamicToolCall", "id": "tool-1", "namespace": "workspace",
                "tool": "inspect", "status": "completed", "arguments": {"path": "src/lib.rs"},
                "contentItems": [{"type": "inputText", "text": "inspection complete"}],
                "success": true
            }
        }}),
    )
    .await;
    send(
        &mut writer,
        json!({"method": "item/completed", "params": {
            "threadId": "thread-1", "turnId": "turn-1",
            "item": {"type": "agentMessage", "id": "message-1", "text": "partial answer"}
        }}),
    )
    .await;
    wait_until("completed reasoning projection", || {
        runtime.snapshot("thread-1").is_some_and(|thread| {
            thread.turns.first().is_some_and(|turn| {
                turn.items
                    .first()
                    .is_some_and(|item| item.reasoning_summary == ["kept while active"])
            })
        })
    })
    .await;
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let cached_all_cards = std::fs::read_dir(directory.path())
                .ok()
                .and_then(|mut entries| entries.next()?.ok())
                .and_then(|entry| std::fs::read(entry.path()).ok())
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .and_then(|value| value["turns"][0]["items"].as_array().map(Vec::len))
                == Some(3);
            if cached_all_cards {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();

    let read_task = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.read_thread("thread-1").await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/read");
    respond(
        &mut writer,
        &request["id"],
        json!({"thread": {
            "id": "thread-1", "preview": "hello", "ephemeral": false,
            "modelProvider": "catalyst", "cwd": "D:\\workspace",
            "turns": [{"id": "turn-1", "status": "inProgress", "items": []}]
        }}),
    )
    .await;
    respond_empty_turn_inputs(&mut writer, &mut lines, "thread-1", &["turn-1"]).await;

    let restored = read_task.await.unwrap().unwrap();
    assert_eq!(restored.turns[0].items.len(), 3);
    assert_eq!(
        restored.turns[0].items[0].reasoning_summary,
        ["kept while active"]
    );
    assert_eq!(
        restored.turns[0].items[1].kind,
        catalyst_projections::ItemKind::DynamicToolCall
    );
    assert_eq!(
        restored.turns[0].items[2].kind,
        catalyst_projections::ItemKind::AgentMessage
    );
}

#[tokio::test]
async fn explicit_shutdown_degrades_runtime_and_rejects_pending_interactions() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    send(
        &mut writer,
        json!({"id": "approval-shutdown", "method": "item/commandExecution/requestApproval", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "command-1",
            "startedAtMs": 1, "command": "cargo test", "cwd": "D:\\workspace"
        }}),
    )
    .await;
    wait_until("shutdown approval", || {
        runtime.pending_interactions().len() == 1
    })
    .await;

    runtime.prepare_shutdown().await;

    assert_eq!(runtime.state(), RuntimeState::Degraded);
    assert!(!runtime.usage_persistence_retry_admission_open());
    assert!(!runtime.usage_persistence_retry_owner_present());
    assert!(runtime.pending_interactions().is_empty());
    assert_eq!(
        read(&mut lines).await,
        json!({"id": "approval-shutdown", "result": {"decision": "decline"}})
    );
    assert!(matches!(
        runtime.start_thread().await,
        Err(RuntimeError::Degraded)
    ));
    send(
        &mut writer,
        json!({"method": "thread/started", "params": {"thread": thread("late-thread")}}),
    )
    .await;
    assert_eq!(runtime.snapshot("late-thread"), None);
}

#[tokio::test]
async fn update_stream_reports_projection_and_interaction_changes() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let mut updates = runtime.subscribe_updates();

    send(
        &mut writer,
        json!({"method": "thread/started", "params": {"thread": thread("thread-1")}}),
    )
    .await;
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), updates.recv())
            .await
            .unwrap()
            .unwrap(),
        ConversationUpdate::ThreadChanged {
            thread_id: "thread-1".to_string()
        }
    );
    assert!(runtime.snapshot("thread-1").is_some());

    send(
        &mut writer,
        json!({"id": "approval-update", "method": "item/commandExecution/requestApproval", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "command-1",
            "startedAtMs": 1, "command": "cargo test", "cwd": "D:\\workspace"
        }}),
    )
    .await;
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), updates.recv())
            .await
            .unwrap()
            .unwrap(),
        ConversationUpdate::InteractionsChanged
    );
    let interaction = runtime.pending_interactions().remove(0);
    runtime
        .respond_to_interaction(
            &interaction.id,
            InteractionResponse::Approval(ApprovalDecision::Decline),
        )
        .await
        .unwrap();
    assert_eq!(
        read(&mut lines).await,
        json!({"id": "approval-update", "result": {"decision": "decline"}})
    );
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), updates.recv())
            .await
            .unwrap()
            .unwrap(),
        ConversationUpdate::InteractionsChanged
    );

    writer.shutdown().await.unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), updates.recv())
            .await
            .unwrap()
            .unwrap(),
        ConversationUpdate::StateChanged(RuntimeState::Degraded)
    );
}

#[tokio::test]
async fn sparse_rate_limit_notifications_coalesce_one_authoritative_refresh() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let mut updates = runtime.subscribe_updates();
    let notification = json!({"method": "account/rateLimits/updated", "params": {
        "rateLimits": {
            "limitId": null, "limitName": null,
            "primary": {"usedPercent": 99.0, "windowDurationMins": null, "resetsAt": null},
            "secondary": null, "credits": null, "individualLimit": null,
            "planType": null, "rateLimitReachedType": null
        }
    }});
    send(&mut writer, notification.clone()).await;
    send(&mut writer, notification).await;

    respond_account_metrics(&mut writer, &mut lines, 0.0).await;

    let ConversationUpdate::AccountUsageChanged {
        account_epoch,
        usage,
    } = tokio::time::timeout(Duration::from_secs(2), updates.recv())
        .await
        .unwrap()
        .unwrap()
    else {
        panic!("expected authoritative usage update")
    };
    assert_eq!(account_epoch, 0);
    let catalyst_local_api::RateLimitStatusResource::Available { primary, .. } = usage.rate_limits
    else {
        panic!("expected available rate limit")
    };
    assert_eq!(primary.unwrap().used_percent, 0.0);
    assert!(
        tokio::time::timeout(Duration::from_millis(100), read(&mut lines))
            .await
            .is_err(),
        "duplicate notification started a second refresh"
    );
}

#[tokio::test]
async fn failed_account_refresh_does_not_request_a_global_resync() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let mut updates = runtime.subscribe_updates();
    send(
        &mut writer,
        json!({"method": "account/rateLimits/updated", "params": {}}),
    )
    .await;

    for _ in 0..3 {
        let request = read(&mut lines).await;
        writer
            .write_all(
                format!(
                    "{}\n",
                    json!({"id": request["id"], "error": {"code": -32000, "message": "unavailable"}})
                )
                .as_bytes(),
            )
            .await
            .unwrap();
    }

    assert!(
        tokio::time::timeout(Duration::from_millis(100), updates.recv())
            .await
            .is_err(),
        "an optional account refresh failure must not restart conversation hydration"
    );
}

#[tokio::test]
async fn persisted_initial_epoch_is_preserved_across_account_transition_refreshes() {
    let (runtime, mut writer, mut lines) =
        initialized_runtime_with_config_and_epoch(None, None, RuntimeClientConfig::default(), 9)
            .await;
    let mut updates = runtime.subscribe_updates();
    let notification = json!({"method": "account/rateLimits/updated", "params": {}});

    send(&mut writer, notification.clone()).await;
    respond_account_metrics(&mut writer, &mut lines, 10.0).await;
    let ConversationUpdate::AccountUsageChanged { account_epoch, .. } =
        updates.recv().await.unwrap()
    else {
        panic!("expected initial-account usage")
    };
    assert_eq!(account_epoch, 9);

    runtime.advance_account_epoch().await;
    send(&mut writer, notification).await;
    respond_account_metrics(&mut writer, &mut lines, 20.0).await;
    let ConversationUpdate::AccountUsageChanged { account_epoch, .. } =
        updates.recv().await.unwrap()
    else {
        panic!("expected transitioned-account usage")
    };
    assert_eq!(account_epoch, 10);
}

#[tokio::test]
async fn invalidation_during_an_in_flight_read_triggers_a_new_authoritative_read() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let mut updates = runtime.subscribe_updates();
    let notification = json!({"method": "account/rateLimits/updated", "params": {}});
    send(&mut writer, notification.clone()).await;

    let first_requests = read_native_account_metric_requests(&mut lines).await;
    send(&mut writer, notification).await;
    respond_native_account_metric_requests(&mut writer, &first_requests, 10.0).await;
    respond_account_quota(&mut writer, &mut lines, 10.0).await;

    respond_account_metrics(&mut writer, &mut lines, 25.0).await;

    let ConversationUpdate::AccountUsageChanged {
        account_epoch,
        usage,
    } = updates.recv().await.unwrap()
    else {
        panic!("expected final authoritative usage")
    };
    assert_eq!(account_epoch, 0);
    let catalyst_local_api::RateLimitStatusResource::Available { primary, .. } = usage.rate_limits
    else {
        panic!("expected rate limits")
    };
    assert_eq!(primary.unwrap().used_percent, 25.0);
    assert!(
        tokio::time::timeout(Duration::from_millis(100), updates.recv())
            .await
            .is_err(),
        "stale intermediate usage was published"
    );
}

#[tokio::test]
async fn account_epoch_change_suppresses_an_old_notification_refresh() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let mut updates = runtime.subscribe_updates();
    send(
        &mut writer,
        json!({"method": "account/rateLimits/updated", "params": {}}),
    )
    .await;
    let requests = read_native_account_metric_requests(&mut lines).await;

    runtime.advance_account_epoch().await;
    respond_native_account_metric_requests(&mut writer, &requests, 90.0).await;
    respond_account_quota(&mut writer, &mut lines, 90.0).await;

    assert!(
        tokio::time::timeout(Duration::from_millis(150), updates.recv())
            .await
            .is_err(),
        "old-account usage was published"
    );
    assert!(runtime.account_usage().is_none());
}

#[tokio::test]
async fn old_refresh_hands_off_a_new_account_notification_after_epoch_change() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let mut updates = runtime.subscribe_updates();
    send(
        &mut writer,
        json!({"method": "account/rateLimits/updated", "params": {}}),
    )
    .await;
    let old_requests = read_native_account_metric_requests(&mut lines).await;

    runtime.advance_account_epoch().await;
    send(
        &mut writer,
        json!({"method": "account/rateLimits/updated", "params": {}}),
    )
    .await;
    respond_native_account_metric_requests(&mut writer, &old_requests, 90.0).await;
    respond_account_quota(&mut writer, &mut lines, 90.0).await;

    respond_account_metrics(&mut writer, &mut lines, 25.0).await;

    let ConversationUpdate::AccountUsageChanged {
        account_epoch,
        usage,
    } = tokio::time::timeout(Duration::from_secs(2), updates.recv())
        .await
        .unwrap()
        .unwrap()
    else {
        panic!("expected new-account usage")
    };
    assert_eq!(account_epoch, 1);
    let catalyst_local_api::RateLimitStatusResource::Available { primary, .. } = usage.rate_limits
    else {
        panic!("expected available rate limit")
    };
    assert_eq!(primary.unwrap().used_percent, 25.0);
    assert!(
        tokio::time::timeout(Duration::from_millis(100), updates.recv())
            .await
            .is_err(),
        "old-account usage was also published"
    );
}

async fn read_native_account_metric_requests(lines: &mut Lines) -> Vec<Value> {
    let mut requests = Vec::new();
    for _ in 0..2 {
        let request = read(lines).await;
        assert!(matches!(
            request["method"].as_str(),
            Some("account/rateLimits/read" | "account/usage/read")
        ));
        requests.push(request);
    }
    requests
}

async fn respond_native_account_metric_requests(
    writer: &mut Writer,
    requests: &[Value],
    used_percent: f64,
) {
    for request in requests {
        let result = account_metric_result(&request["method"], used_percent);
        respond(writer, &request["id"], result).await;
    }
}

async fn respond_account_quota(writer: &mut Writer, lines: &mut Lines, used_percent: f64) {
    let request = read(lines).await;
    assert_eq!(request["method"], "catalyst/account/quota");
    let result = account_metric_result(&request["method"], used_percent);
    respond(writer, &request["id"], result).await;
}

async fn respond_account_metrics(writer: &mut Writer, lines: &mut Lines, used_percent: f64) {
    let requests = read_native_account_metric_requests(lines).await;
    respond_native_account_metric_requests(writer, &requests, used_percent).await;
    respond_account_quota(writer, lines, used_percent).await;
}

fn account_metric_result(method: &Value, used_percent: f64) -> Value {
    match method.as_str().unwrap() {
        "account/rateLimits/read" => json!({
            "rateLimits": {
                "limitId": "codex", "limitName": "Codex",
                "primary": {"usedPercent": used_percent, "windowDurationMins": 300, "resetsAt": 1783651200},
                "secondary": null, "credits": null, "individualLimit": null,
                "planType": null, "rateLimitReachedType": null
            },
            "rateLimitsByLimitId": null, "rateLimitResetCredits": null
        }),
        "account/usage/read" => json!({
            "summary": {"lifetimeTokens": 0, "peakDailyTokens": null, "longestRunningTurnSec": null, "currentStreakDays": null, "longestStreakDays": null},
            "dailyUsageBuckets": null
        }),
        "catalyst/account/quota" => json!({"status": "unavailable"}),
        method => panic!("unexpected method {method}"),
    }
}

#[tokio::test]
async fn projection_error_requests_resync_without_stopping_later_deltas() {
    let (runtime, mut writer, _lines) = initialized_runtime().await;
    let mut updates = runtime.subscribe_updates();

    send(
        &mut writer,
        json!({"method": "turn/started", "params": {"unexpected": true}}),
    )
    .await;
    // A malformed raw notification never enters the authoritative projection, so only resync it.
    assert_eq!(
        updates.recv().await.unwrap(),
        ConversationUpdate::ResyncRequired {
            thread_id: String::new(),
        }
    );
    assert_eq!(runtime.state(), RuntimeState::Ready);

    send(
        &mut writer,
        json!({"method": "thread/started", "params": {"thread": thread("thread-1")}}),
    )
    .await;
    assert!(matches!(
        updates.recv().await.unwrap(),
        ConversationUpdate::ThreadChanged { .. }
    ));
    send(
        &mut writer,
        json!({"method": "turn/started", "params": {
            "threadId": "thread-1",
            "turn": {"id": "turn-1", "status": "inProgress", "error": null, "items": []}
        }}),
    )
    .await;
    // S5: chat notifications are forwarded verbatim and emit no `thread.updated` snapshot.
    assert!(matches!(
        updates.recv().await.unwrap(),
        ConversationUpdate::ChatNotification { method, .. } if method == "turn/started"
    ));
    send(
        &mut writer,
        json!({"method": "error", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "willRetry": true,
            "error": {"message": "retrying"}
        }}),
    )
    .await;
    assert!(matches!(
        updates.recv().await.unwrap(),
        ConversationUpdate::ChatNotification { method, .. } if method == "error"
    ));
    assert!(
        tokio::time::timeout(Duration::from_millis(50), updates.recv())
            .await
            .is_err(),
        "retryable errors must not emit terminal checkpoints"
    );
    assert_eq!(
        runtime.snapshot("thread-1").unwrap().turns[0].id,
        "turn-1",
        "raw publication must not race the projection used by hydrate"
    );
    send(
        &mut writer,
        json!({"method": "item/started", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "startedAtMs": 1,
            "item": {"type": "reasoning", "id": "reasoning-1", "summary": [], "content": []}
        }}),
    )
    .await;
    assert!(matches!(
        updates.recv().await.unwrap(),
        ConversationUpdate::ChatNotification { method, .. } if method == "item/started"
    ));

    send(
        &mut writer,
        json!({"method": "item/agentMessage/delta", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "reasoning-1",
            "delta": "wrong item kind"
        }}),
    )
    .await;
    // A raw event whose projection fold fails is not published as if it were recoverable by replay.
    assert_eq!(
        updates.recv().await.unwrap(),
        ConversationUpdate::ResyncRequired {
            thread_id: "thread-1".to_string(),
        }
    );
    assert_eq!(runtime.state(), RuntimeState::Ready);

    send(
        &mut writer,
        json!({"method": "item/reasoning/summaryTextDelta", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "reasoning-1",
            "delta": "still streaming", "summaryIndex": 0
        }}),
    )
    .await;
    assert!(matches!(
        updates.recv().await.unwrap(),
        ConversationUpdate::ChatNotification { method, .. }
            if method == "item/reasoning/summaryTextDelta"
    ));
    // The projection still folds the delta (used for seed/resync/billing) even without a snapshot.
    assert_eq!(
        runtime.snapshot("thread-1").unwrap().turns[0].items[0].reasoning_summary,
        ["still streaming"]
    );

    send(
        &mut writer,
        json!({"method": "turn/completed", "params": {
            "threadId": "thread-1",
            "turn": {"id": "turn-1", "status": "completed", "error": null, "items": []}
        }}),
    )
    .await;
    // Terminal UI delivery is deliberately last: internal projection and usage settlement are the
    // barrier that makes an immediate next turn observe the completed turn's spend.
    assert_eq!(
        updates.recv().await.unwrap(),
        ConversationUpdate::TerminalCheckpoint {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
        }
    );
    assert!(matches!(
        updates.recv().await.unwrap(),
        ConversationUpdate::ChatNotification { method, .. } if method == "turn/completed"
    ));
    assert_eq!(
        runtime.snapshot("thread-1").unwrap().turns[0].state,
        catalyst_projections::TurnState::Completed
    );
    send(
        &mut writer,
        json!({"method": "error", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "willRetry": false,
            "error": {"message": "terminal"}
        }}),
    )
    .await;
    assert!(matches!(
        updates.recv().await.unwrap(),
        ConversationUpdate::ChatNotification { method, .. } if method == "error"
    ));
    assert_eq!(
        updates.recv().await.unwrap(),
        ConversationUpdate::TerminalCheckpoint {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
        }
    );
    assert_eq!(runtime.state(), RuntimeState::Ready);
}

#[tokio::test]
async fn repeated_projection_gaps_publish_one_resync_per_thread() {
    let (runtime, mut writer, _lines) = initialized_runtime().await;
    let mut updates = runtime.subscribe_updates();

    send(
        &mut writer,
        json!({"method": "thread/started", "params": {"thread": thread("thread-1")}}),
    )
    .await;
    assert!(matches!(
        updates.recv().await.unwrap(),
        ConversationUpdate::ThreadChanged { .. }
    ));
    send(
        &mut writer,
        json!({"method": "turn/started", "params": {
            "threadId": "thread-1",
            "turn": {"id": "turn-1", "status": "inProgress", "error": null, "items": []}
        }}),
    )
    .await;
    assert!(matches!(
        updates.recv().await.unwrap(),
        ConversationUpdate::ChatNotification { method, .. } if method == "turn/started"
    ));
    send(
        &mut writer,
        json!({"method": "item/started", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "startedAtMs": 1,
            "item": {"type": "reasoning", "id": "reasoning-1", "summary": [], "content": []}
        }}),
    )
    .await;
    assert!(matches!(
        updates.recv().await.unwrap(),
        ConversationUpdate::ChatNotification { method, .. } if method == "item/started"
    ));

    let unprojectable = json!({"method": "item/agentMessage/delta", "params": {
        "threadId": "thread-1", "turnId": "turn-1", "itemId": "reasoning-1",
        "delta": "wrong item kind"
    }});
    send(&mut writer, unprojectable.clone()).await;
    assert_eq!(
        updates.recv().await.unwrap(),
        ConversationUpdate::ResyncRequired {
            thread_id: "thread-1".to_string(),
        }
    );

    // A projection gap is one fact about the thread. Republishing it per streamed delta made the
    // Renderer hydrate the whole product several times a second for as long as the turn ran.
    send(&mut writer, unprojectable.clone()).await;
    send(&mut writer, unprojectable.clone()).await;
    assert!(
        tokio::time::timeout(Duration::from_millis(150), updates.recv())
            .await
            .is_err(),
        "a thread already in a projection gap must not republish resync per notification"
    );

    // A notification the projection can absorb closes the gap, so a later one reopens it.
    send(
        &mut writer,
        json!({"method": "item/reasoning/summaryTextDelta", "params": {
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "reasoning-1",
            "delta": "still streaming", "summaryIndex": 0
        }}),
    )
    .await;
    assert!(matches!(
        updates.recv().await.unwrap(),
        ConversationUpdate::ChatNotification { method, .. }
            if method == "item/reasoning/summaryTextDelta"
    ));
    send(&mut writer, unprojectable).await;
    assert_eq!(
        updates.recv().await.unwrap(),
        ConversationUpdate::ResyncRequired {
            thread_id: "thread-1".to_string(),
        }
    );
    assert_eq!(runtime.state(), RuntimeState::Ready);
}

#[tokio::test]
async fn degraded_state_transition_is_published_once() {
    let (runtime, mut writer, _lines) = initialized_runtime().await;
    let mut updates = runtime.subscribe_updates();
    runtime.prepare_shutdown().await;
    assert_eq!(
        updates.recv().await.unwrap(),
        ConversationUpdate::StateChanged(RuntimeState::Degraded)
    );
    writer.shutdown().await.unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(150), updates.recv())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn name_and_lifecycle_notifications_publish_explicit_updates() {
    let (runtime, mut writer, _lines) = initialized_runtime().await;
    let mut updates = runtime.subscribe_updates();
    send(
        &mut writer,
        json!({"method": "thread/started", "params": {"thread": thread("thread-1")}}),
    )
    .await;
    assert!(matches!(
        updates.recv().await.unwrap(),
        ConversationUpdate::ThreadChanged { .. }
    ));

    send(
        &mut writer,
        json!({"method": "thread/name/updated", "params": {
            "threadId": "thread-1", "threadName": "Research"
        }}),
    )
    .await;
    assert_eq!(
        updates.recv().await.unwrap(),
        ConversationUpdate::ThreadChanged {
            thread_id: "thread-1".to_string()
        }
    );
    assert_eq!(
        runtime.snapshot("thread-1").unwrap().name.as_deref(),
        Some("Research")
    );

    send(
        &mut writer,
        json!({"method": "thread/archived", "params": {"threadId": "thread-1"}}),
    )
    .await;
    assert_eq!(
        updates.recv().await.unwrap(),
        ConversationUpdate::ThreadArchived {
            thread_id: "thread-1".to_string()
        }
    );

    send(
        &mut writer,
        json!({"method": "thread/unarchived", "params": {"threadId": "thread-1"}}),
    )
    .await;
    assert_eq!(
        updates.recv().await.unwrap(),
        ConversationUpdate::ThreadUnarchived {
            thread_id: "thread-1".to_string()
        }
    );
}

#[tokio::test]
async fn fork_and_rollback_use_authoritative_snapshots_with_populated_turns() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;

    let fork = tokio::spawn({
        let runtime = runtime.clone();
        async move {
            runtime
                .fork_thread("thread-1", Some("turn-1".to_string()))
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/fork");
    respond(
        &mut writer,
        &request["id"],
        thread_with_runtime_model(
            json!({
                "id": "thread-2", "name": "Fork", "turns": [{
                    "id": "turn-1", "status": "completed", "items": []
                }]
            }),
            "deepseek/deepseek-v4-flash",
        ),
    )
    .await;
    respond_empty_turn_inputs(&mut writer, &mut lines, "thread-2", &["turn-1"]).await;
    let forked = fork.await.unwrap().unwrap();
    assert_eq!(forked.turns[0].id, "turn-1");
    assert_eq!(forked.model.as_deref(), Some("deepseek/deepseek-v4-flash"));
    assert_eq!(forked.model_provider, "catalyst");

    let rollback = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.rollback_thread("thread-2", 1).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/rollback");
    respond(
        &mut writer,
        &request["id"],
        json!({"thread": {
            "id": "thread-2", "name": "Fork", "turns": [{
                "id": "turn-restored", "status": "completed", "items": []
            }]
        }}),
    )
    .await;
    respond_empty_turn_inputs(&mut writer, &mut lines, "thread-2", &["turn-restored"]).await;
    let rolled_back = rollback.await.unwrap().unwrap();
    assert_eq!(rolled_back.turns[0].id, "turn-restored");
}

// `catalyst/turn-inputs/list` answers a fork with the ancestor's stored snapshot, so a copied
// turn's input carries the source thread id. Hydration must accept that instead of treating it
// as a corrupt response.
#[tokio::test]
async fn fork_accepts_turn_inputs_recovered_from_the_source_thread() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;

    let fork = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.fork_thread("thread-1", None).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/fork");
    respond(
        &mut writer,
        &request["id"],
        thread_with_runtime_model(
            json!({
                "id": "thread-2", "name": "Fork", "turns": [{
                    "id": "turn-1", "status": "completed", "items": []
                }]
            }),
            "deepseek/deepseek-v4-flash",
        ),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/turn-inputs/list");
    assert_eq!(
        request["params"],
        json!({"threadId": "thread-2", "turnIds": ["turn-1"]})
    );
    respond(
        &mut writer,
        &request["id"],
        json!({"inputs": [{
            "clientRequestId": "request-a",
            "threadId": "thread-1",
            "turnId": "turn-1",
            "attachments": []
        }]}),
    )
    .await;

    let forked = fork.await.unwrap().unwrap();
    assert_eq!(
        forked.turns[0]
            .input
            .as_ref()
            .map(|input| input.client_request_id.as_str()),
        Some("request-a")
    );
}

// The Runtime has already persisted the fork by the time hydration runs, so a failure there must
// take the new thread with it; otherwise the copy survives with no owner registry row.
#[tokio::test]
async fn fork_discards_the_new_thread_when_turn_input_hydration_fails() {
    let (runtime, mut writer, mut lines) = initialized_runtime().await;

    let fork = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.fork_thread("thread-1", None).await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/fork");
    respond(
        &mut writer,
        &request["id"],
        thread_with_runtime_model(
            json!({
                "id": "thread-2", "name": "Fork", "turns": [{
                    "id": "turn-1", "status": "completed", "items": []
                }]
            }),
            "deepseek/deepseek-v4-flash",
        ),
    )
    .await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/turn-inputs/list");
    respond(
        &mut writer,
        &request["id"],
        json!({"inputs": [{
            "clientRequestId": "request-a",
            "threadId": "thread-2",
            "turnId": "turn-unrequested",
            "attachments": []
        }]}),
    )
    .await;

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "thread/delete");
    assert_eq!(request["params"], json!({"threadId": "thread-2"}));
    respond(&mut writer, &request["id"], json!({})).await;

    assert!(matches!(
        fork.await.unwrap(),
        Err(RuntimeError::ProjectionUnavailable)
    ));
}

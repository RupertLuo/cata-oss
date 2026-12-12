use catalyst_codex_runtime_client::{
    CodexRuntimeSession, RpcConnection, SessionConfig, SessionError, UsageClientPlatform,
    UsageEvent,
};
use catalyst_protocol::{DesktopArchitecture, DesktopPlatform, ProtocolIdentity};
use chrono::Utc;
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

async fn initialized_session() -> (CodexRuntimeSession, Writer, Lines) {
    let identity = ProtocolIdentity::pinned();
    let (client_io, server_io) = tokio::io::duplex(512 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (client, _events) = RpcConnection::from_io(client_read, client_write);
    let task = tokio::spawn(CodexRuntimeSession::initialize(
        client,
        SessionConfig::new(
            "0.1.4",
            DesktopPlatform::Windows,
            DesktopArchitecture::X64,
            vec!["catalystPrivateRpc".to_string()],
        ),
    ));
    let mut lines = BufReader::new(server_read).lines();
    let initialize = read(&mut lines).await;
    respond(&mut server_write, &initialize["id"], json!({})).await;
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
            "capabilities": ["catalystPrivateRpc"],
            "schemaDigest": identity.schema_digest
        }),
    )
    .await;
    (task.await.unwrap().unwrap(), server_write, lines)
}

fn event() -> UsageEvent {
    UsageEvent {
        schema_version: 3,
        event_id: "00000000-0000-4000-8000-000000000001".into(),
        occurred_at: Utc::now().to_rfc3339(),
        installation_id: "11111111-1111-4111-8111-111111111111".into(),
        client_platform: UsageClientPlatform::WindowsX64,
        desktop_version: "0.1.4".into(),
        provider_id: "deepseek".into(),
        requested_model_id: "deepseek-chat".into(),
        effective_model_id: "deepseek-reasoner".into(),
        input_tokens: 100,
        cached_input_tokens: 20,
        uncached_input_tokens: 80,
        output_tokens: 30,
        reasoning_output_tokens: 5,
        call_count: Some(2),
        max_call_input_tokens: Some(90),
        max_active_context_tokens: Some(110),
        cache_reset_count: Some(0),
        max_call_gap_ms: Some(42),
        cache_detail_available: Some(true),
        reasoning_detail_available: Some(false),
    }
}

#[tokio::test]
async fn usage_batches_use_the_single_typed_private_rpc() {
    let (session, mut writer, mut lines) = initialized_session().await;
    let task = tokio::spawn(async move { session.submit_usage_events(vec![event()]).await });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/usage/events/submit");
    assert_eq!(request["params"]["events"][0]["cachedInputTokens"], 20);
    assert_eq!(request["params"]["events"][0]["cacheDetailAvailable"], true);
    assert_eq!(
        request["params"]["events"][0]["reasoningDetailAvailable"],
        false
    );
    assert!(request["params"]["events"][0].get("threadId").is_none());
    respond(
        &mut writer,
        &request["id"],
        json!({"accepted":[event().event_id],"duplicate":[],"rejected":[]}),
    )
    .await;
    assert_eq!(task.await.unwrap().unwrap().accepted.len(), 1);
}

#[tokio::test]
async fn usage_client_rejects_unknown_response_fields_and_invalid_local_batches() {
    let (session, mut writer, mut lines) = initialized_session().await;
    assert_eq!(
        session.submit_usage_events(Vec::new()).await,
        Err(SessionError::InvalidResponse)
    );
    assert_eq!(
        session.submit_usage_events(vec![event(); 101]).await,
        Err(SessionError::InvalidResponse)
    );
    let mut oversized = event();
    oversized.effective_model_id = "x".repeat(256 * 1024);
    assert_eq!(
        session.submit_usage_events(vec![oversized]).await,
        Err(SessionError::InvalidResponse)
    );
    let task = tokio::spawn(async move { session.submit_usage_events(vec![event()]).await });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({"accepted":[],"duplicate":[],"rejected":[],"secret":"no"}),
    )
    .await;
    assert_eq!(task.await.unwrap(), Err(SessionError::InvalidResponse));
}

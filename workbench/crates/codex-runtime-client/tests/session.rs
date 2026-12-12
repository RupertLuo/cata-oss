use catalyst_codex_runtime_client::{
    CodexRuntimeSession, RpcConnection, SessionConfig, SessionError,
};
use catalyst_protocol::{
    AccountAccessState, DesktopArchitecture, DesktopPlatform, ProtocolIdentity,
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

fn config() -> SessionConfig {
    SessionConfig::new(
        "0.1.0",
        DesktopPlatform::Windows,
        DesktopArchitecture::X64,
        vec!["nativeCodexThreads".to_string()],
    )
}

fn matching_handshake() -> Value {
    let identity = ProtocolIdentity::pinned();
    json!({
        "appServerVersion": identity.catalyst_package_version,
            "codexRevision": identity.codex_revision,
            "minimumProtocolVersion": identity.private_protocol_version,
            "maximumProtocolVersion": identity.private_protocol_version,
        "capabilities": ["nativeCodexThreads", "catalystPrivateRpc", "desktopProtocolExport"],
            "schemaDigest": identity.schema_digest
    })
}

async fn drive(handshake_result: Value) -> Result<CodexRuntimeSession, SessionError> {
    let identity = ProtocolIdentity::pinned();
    let (client_io, server_io) = tokio::io::duplex(64 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (client, _events) = RpcConnection::from_io(client_read, client_write);
    let task = tokio::spawn(CodexRuntimeSession::initialize(client, config()));
    let mut lines = BufReader::new(server_read).lines();

    let initialize = read(&mut lines).await;
    assert_eq!(initialize["method"], "initialize");
    assert_eq!(
        initialize["params"]["clientInfo"]["name"],
        "catalyst_workbench"
    );
    assert_eq!(
        initialize["params"]["clientInfo"]["title"],
        "Catalyst Workbench"
    );
    assert_eq!(initialize["params"]["clientInfo"]["version"], "0.1.0");
    assert_eq!(
        initialize["params"]["capabilities"]["experimentalApi"],
        true
    );
    respond(
        &mut server_write,
        &initialize["id"],
        json!({"userAgent": "test"}),
    )
    .await;

    assert_eq!(
        read(&mut lines).await,
        json!({"method": "initialized", "params": {}})
    );
    let handshake = read(&mut lines).await;
    assert_eq!(handshake["method"], "catalyst/desktop/handshake");
    assert_eq!(
        handshake["params"]["protocolVersion"],
        identity.private_protocol_version
    );
    assert_eq!(handshake["params"]["schemaDigest"], identity.schema_digest);
    respond(&mut server_write, &handshake["id"], handshake_result).await;
    task.await.unwrap()
}

#[tokio::test]
async fn initializes_in_order_and_reduces_account_status() {
    let (client_io, server_io) = tokio::io::duplex(64 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (client, _events) = RpcConnection::from_io(client_read, client_write);
    let task = tokio::spawn(CodexRuntimeSession::initialize(client, config()));
    let mut lines = BufReader::new(server_read).lines();
    let initialize = read(&mut lines).await;
    respond(
        &mut server_write,
        &initialize["id"],
        json!({"userAgent": "test"}),
    )
    .await;
    assert_eq!(read(&mut lines).await["method"], "initialized");
    let handshake = read(&mut lines).await;
    respond(&mut server_write, &handshake["id"], matching_handshake()).await;
    let session = task.await.unwrap().unwrap();

    let account_task = tokio::spawn(async move { session.account_status().await });
    let account = read(&mut lines).await;
    assert_eq!(account["method"], "catalyst/account/status");
    respond(
        &mut server_write,
        &account["id"],
        json!({
            "authenticated": true, "access": "active",
            "user": {
                "id": "sentinel-user", "email": "sentinel@example.test",
                "name": "Sentinel User", "role": "user"
            },
            "deviceId": "sentinel-device",
            "token": "sentinel-token", "password": "sentinel-password",
            "credential": "sentinel-credential"
        }),
    )
    .await;
    let reduced = account_task.await.unwrap().unwrap();
    assert!(reduced.authenticated);
    assert_eq!(reduced.access, Some(AccountAccessState::Active));
    let debug = format!("{reduced:?}");
    for secret in [
        "sentinel@example.test",
        "sentinel-token",
        "sentinel-password",
        "sentinel-credential",
    ] {
        assert!(!debug.contains(secret));
    }
}

#[tokio::test]
async fn rejects_mismatched_schema_digest() {
    let mut response = matching_handshake();
    response["schemaDigest"] = json!("wrong");
    assert_eq!(
        drive(response).await.unwrap_err(),
        SessionError::Incompatible("schemaDigest")
    );
}

#[tokio::test]
async fn rejects_protocol_range_that_excludes_the_client() {
    let mut response = matching_handshake();
    let incompatible = ProtocolIdentity::pinned()
        .private_protocol_version
        .saturating_add(1);
    response["minimumProtocolVersion"] = json!(incompatible);
    response["maximumProtocolVersion"] = json!(incompatible);
    assert_eq!(
        drive(response).await.unwrap_err(),
        SessionError::Incompatible("protocolVersion")
    );
}

#[tokio::test]
async fn rejects_mismatched_codex_revision() {
    let mut response = matching_handshake();
    response["codexRevision"] = json!("different");
    assert_eq!(
        drive(response).await.unwrap_err(),
        SessionError::Incompatible("codexRevision")
    );
}

#[tokio::test]
async fn optional_task_source_gate_is_bound_to_the_initialized_runtime() {
    let legacy = drive(matching_handshake()).await.unwrap();
    assert!(!legacy.supports_capability("taskDataSourceGateV1"));
    let mut handshake = matching_handshake();
    handshake["capabilities"]
        .as_array_mut()
        .unwrap()
        .push(json!("taskDataSourceGateV1"));
    let current = drive(handshake).await.unwrap();
    assert!(current.supports_capability("taskDataSourceGateV1"));
}

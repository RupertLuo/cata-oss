use catalyst_codex_runtime_client::{
    CodexRuntimeSession, RpcConnection, ServerNotification, SessionConfig, SessionError,
    decode_windows_sandbox_setup_completed,
};
use catalyst_protocol::{
    DesktopArchitecture, DesktopPlatform, ProtocolIdentity, WindowsSandboxReadiness,
    WindowsSandboxSetupCompletedNotification, WindowsSandboxSetupMode,
};
use serde_json::{Value, json};
use std::path::Path;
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
    let (client_io, server_io) = tokio::io::duplex(128 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (client, _events) = RpcConnection::from_io(client_read, client_write);
    let task = tokio::spawn(CodexRuntimeSession::initialize(
        client,
        SessionConfig::new(
            "0.1.4",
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
        json!({"userAgent":"test"}),
    )
    .await;
    assert_eq!(read(&mut lines).await["method"], "initialized");
    let handshake = read(&mut lines).await;
    respond(
        &mut server_write,
        &handshake["id"],
        json!({
            "appServerVersion": identity.catalyst_package_version,
            "codexRevision": identity.codex_revision,
            "minimumProtocolVersion": identity.private_protocol_version,
            "maximumProtocolVersion": identity.private_protocol_version,
            "capabilities": ["nativeCodexThreads"],
            "schemaDigest": identity.schema_digest,
        }),
    )
    .await;
    (task.await.unwrap().unwrap(), server_write, lines)
}

#[tokio::test]
async fn windows_sandbox_calls_use_exact_native_methods_and_params() {
    let (session, mut writer, mut lines) = initialized_session().await;

    let readiness = tokio::spawn({
        let session = session.clone();
        async move { session.windows_sandbox_readiness().await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "windowsSandbox/readiness");
    assert_eq!(request["params"], Value::Null);
    respond(
        &mut writer,
        &request["id"],
        json!({"status":"notConfigured"}),
    )
    .await;
    assert_eq!(
        readiness.await.unwrap().unwrap(),
        WindowsSandboxReadiness::NotConfigured,
    );

    let setup = tokio::spawn(async move {
        session
            .windows_sandbox_setup_start(
                WindowsSandboxSetupMode::Unelevated,
                Some(Path::new(r"C:\catalyst-workspaces")),
            )
            .await
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "windowsSandbox/setupStart");
    assert_eq!(
        request["params"],
        json!({"mode":"unelevated", "cwd":r"C:\catalyst-workspaces"})
    );
    respond(&mut writer, &request["id"], json!({"started":true})).await;
    setup.await.unwrap().unwrap();
}

#[tokio::test]
async fn windows_sandbox_client_rejects_malformed_authority() {
    let malformed = [
        json!({"status":"futureState"}),
        json!({"status":"ready", "credential":"must-not-pass"}),
        json!({}),
    ];
    for response in malformed {
        let (session, mut writer, mut lines) = initialized_session().await;
        let task = tokio::spawn(async move { session.windows_sandbox_readiness().await });
        let request = read(&mut lines).await;
        respond(&mut writer, &request["id"], response).await;
        assert_eq!(task.await.unwrap(), Err(SessionError::InvalidResponse));
    }

    let (session, mut writer, mut lines) = initialized_session().await;
    let task = tokio::spawn(async move {
        session
            .windows_sandbox_setup_start(WindowsSandboxSetupMode::Unelevated, None)
            .await
    });
    let request = read(&mut lines).await;
    respond(&mut writer, &request["id"], json!({"started":false})).await;
    assert_eq!(task.await.unwrap(), Err(SessionError::InvalidResponse));
}

#[test]
fn setup_completion_adapter_ignores_unrelated_notifications_and_decodes_exact_shape() {
    let unrelated = ServerNotification {
        method: "account/updated".to_string(),
        params: json!({}),
    };
    assert_eq!(
        decode_windows_sandbox_setup_completed(&unrelated).unwrap(),
        None
    );

    let completed = ServerNotification {
        method: "windowsSandbox/setupCompleted".to_string(),
        params: json!({"mode":"unelevated", "success":true, "error":null}),
    };
    assert_eq!(
        decode_windows_sandbox_setup_completed(&completed).unwrap(),
        Some(WindowsSandboxSetupCompletedNotification {
            mode: WindowsSandboxSetupMode::Unelevated,
            success: true,
            error: None,
        }),
    );

    let malformed = ServerNotification {
        method: "windowsSandbox/setupCompleted".to_string(),
        params: json!({"mode":"unelevated", "success":true, "error":null, "extra":1}),
    };
    assert_eq!(
        decode_windows_sandbox_setup_completed(&malformed),
        Err(SessionError::InvalidResponse),
    );
}

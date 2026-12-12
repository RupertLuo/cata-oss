use catalyst_codex_runtime_client::{
    CodexRuntimeSession, RpcConnection, SessionConfig, SessionError,
};
use catalyst_protocol::{
    CredentialDeleteResponse, CredentialMutationResponse, CredentialProviderParams,
    CredentialStatus, CredentialStoreParams, DesktopArchitecture, DesktopPlatform,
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

async fn initialized_session() -> (CodexRuntimeSession, Writer, Lines) {
    let identity = ProtocolIdentity::pinned();
    let (client_io, server_io) = tokio::io::duplex(128 * 1024);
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
    (task.await.unwrap().unwrap(), server_write, lines)
}

#[tokio::test]
async fn provider_catalog_merges_native_model_metadata_without_changing_ids() {
    let (session, mut writer, mut lines) = initialized_session().await;

    let providers = tokio::spawn({
        let session = session.clone();
        async move { session.list_providers().await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/provider/list");
    assert_eq!(request["params"], json!({}));
    respond(&mut writer, &request["id"], json!({
        "defaultModel": "deepseek/deepseek-v4-pro",
        "modelProviders": [{"id":"deepseek","displayName":"DeepSeek","selectable":true,"credentialStatus":"verified","models":[{"id":"deepseek/deepseek-v4-pro","displayName":"DeepSeek V4 Pro"}]}],
        "searchServices": []
    })).await;
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "model/list");
    assert_eq!(
        request["params"],
        json!({"cursor":null,"limit":100,"includeHidden":true})
    );
    respond(
        &mut writer,
        &request["id"],
        json!({
            "data": [{
                "model": "deepseek/deepseek-v4-pro",
                "supportedReasoningEfforts": [
                    {"reasoningEffort":"high","description":"High"},
                    {"reasoningEffort":"max","description":"Maximum"}
                ],
                "defaultReasoningEffort": "high"
            }],
            "nextCursor": null
        }),
    )
    .await;
    let providers = providers.await.unwrap().unwrap();
    assert_eq!(
        providers.model_providers[0].credential_status,
        CredentialStatus::Verified
    );
    let model = &providers.model_providers[0].models[0];
    assert_eq!(model.id, "deepseek/deepseek-v4-pro");
    assert_eq!(model.supported_reasoning_efforts, ["high", "max"]);
    assert_eq!(model.default_reasoning_effort.as_deref(), Some("high"));

    let credentials = tokio::spawn({
        let session = session.clone();
        async move { session.list_credentials().await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/credential/list");
    respond(&mut writer, &request["id"], json!({"credentials": []})).await;
    assert!(credentials.await.unwrap().unwrap().credentials.is_empty());

    let store = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .store_credential(CredentialStoreParams::new("deepseek", "secret"))
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/credential/store");
    assert_eq!(
        request["params"],
        json!({"providerId":"deepseek","value":"secret"})
    );
    respond(&mut writer, &request["id"], json!({"status":"verified"})).await;
    assert_eq!(
        store.await.unwrap().unwrap(),
        CredentialMutationResponse::Verified
    );

    let revalidate = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .revalidate_credential(CredentialProviderParams::new("deepseek"))
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/credential/revalidate");
    respond(
        &mut writer,
        &request["id"],
        json!({"status":"savedUnverified","warning":"retry later"}),
    )
    .await;
    assert!(matches!(
        revalidate.await.unwrap().unwrap(),
        CredentialMutationResponse::SavedUnverified { .. }
    ));

    let delete = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .delete_credential(CredentialProviderParams::new("deepseek"))
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/credential/delete");
    respond(&mut writer, &request["id"], json!({"deleted":true})).await;
    assert_eq!(
        delete.await.unwrap().unwrap(),
        CredentialDeleteResponse { deleted: true }
    );
}

#[tokio::test]
async fn provider_client_rejects_malformed_responses_instead_of_discarding_fields() {
    let (session, mut writer, mut lines) = initialized_session().await;

    let providers = tokio::spawn({
        let session = session.clone();
        async move { session.list_providers().await }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({
            "defaultModel": "deepseek/model",
            "modelProviders": [],
            "searchServices": [],
            "future": true
        }),
    )
    .await;
    assert_eq!(providers.await.unwrap(), Err(SessionError::InvalidResponse));

    let credentials = tokio::spawn({
        let session = session.clone();
        async move { session.list_credentials().await }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({"credentials": [{
            "providerId": "deepseek",
            "displayName": "DeepSeek",
            "group": "modelProviders",
            "environmentVariable": "CATALYST_DEEPSEEK_API_KEY",
            "status": "verified",
            "value": "must-not-be-accepted"
        }]}),
    )
    .await;
    assert_eq!(
        credentials.await.unwrap(),
        Err(SessionError::InvalidResponse)
    );

    let mutation = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .revalidate_credential(CredentialProviderParams::new("deepseek"))
                .await
        }
    });
    let request = read(&mut lines).await;
    respond(
        &mut writer,
        &request["id"],
        json!({"status": "verified", "future": true}),
    )
    .await;
    assert_eq!(mutation.await.unwrap(), Err(SessionError::InvalidResponse));
}

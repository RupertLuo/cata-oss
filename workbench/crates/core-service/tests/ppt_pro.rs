// Boundary: Local Backend PPT Pro integration tests for native Agent Runtime guards and workspace copies.

use std::{path::PathBuf, sync::Arc, time::Duration};

use catalyst_codex_runtime_client::{CodexRuntimeSession, RpcConnection, SessionConfig};
use catalyst_core_service::{
    CodexConversationRuntime, ConversationWorkspaceStore, LocalBackendCommandPort,
    PPT_PRO_DEFAULT_MODEL_ID, PPT_PRO_MODEL_ID, PPT_PRO_MODEL_PROVIDER, PPT_PRO_SKILL_ID,
    PPT_PRO_SKILL_VERSION, PPT_PRO_TEMPLATE_COMPILE_THREAD_SOURCE, PPT_PRO_THREAD_SOURCE,
};
use catalyst_local_api::ppt_pro::{
    PptProApiError, PptProCapabilityReason, PptProConversationStartRequest, PptProPort,
    PptProStartRequest, PptProTemplateImportRequest,
};
use catalyst_local_api::{
    AccountAuthoritySource, ApiCommand, ApiCommandPort, ExpectedAccountAuthority,
    ThreadModelRequest, ThreadSkillDefaultsUpdateRequest, ThreadStartRequest, TurnStartRequest,
};
use catalyst_ppt_pro::{FRAME_PACK_COMPILER_VERSION, PptOwnerContext, PptProStore};
use catalyst_protocol::{
    AccountAccessState, AccountRoleSnapshot, AccountStatusResponse, AccountUserSnapshot,
    DesktopArchitecture, DesktopPlatform, ProtocolIdentity,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::tempdir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};

type Lines = tokio::io::Lines<BufReader<tokio::io::ReadHalf<DuplexStream>>>;
type Writer = tokio::io::WriteHalf<DuplexStream>;
const VALID_PPTX: &[u8] = include_bytes!("../../ppt-pro/assets/builtin-white-light-v1.pptx");

async fn read(lines: &mut Lines) -> Value {
    serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap()
}

async fn respond(writer: &mut Writer, id: &Value, result: Value) {
    writer
        .write_all(format!("{}\n", json!({"id": id, "result": result})).as_bytes())
        .await
        .unwrap();
}

async fn respond_error(writer: &mut Writer, id: &Value, message: &str) {
    writer
        .write_all(
            format!(
                "{}\n",
                json!({"id": id, "error": {"code": -32000, "message": message}})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
}

async fn respond_turn_quota(writer: &mut Writer, lines: &mut Lines) {
    let request = read(lines).await;
    assert_eq!(request["method"], "catalyst/account/quota");
    respond(
        writer,
        &request["id"],
        json!({
            "status": "available",
            "remainingPoints": 1000.0,
            "grantedPoints": 1000.0,
            "resetsAt": null
        }),
    )
    .await;
}

fn write_frame_pack(root: &std::path::Path, source: &std::path::Path) {
    std::fs::create_dir_all(root.join("frames")).unwrap();
    std::fs::create_dir_all(root.join("native")).unwrap();
    std::fs::create_dir_all(root.join("profile")).unwrap();
    for role in ["cover", "body"] {
        let body_geometry = if role == "body" {
            " data-catalyst-content-safe-area=\"10,110,1200,560\" data-catalyst-header-bottom=\"100\""
        } else {
            ""
        };
        std::fs::write(
            root.join(format!("frames/{role}.svg")),
            format!(
                "<svg xmlns=\"http://www.w3.org/2000/svg\" data-catalyst-frame-clean=\"true\" data-catalyst-frame-role=\"{role}\" data-catalyst-title-safe-area=\"10,10,500,80\"{body_geometry} data-pptx-master=\"master_01\" data-pptx-layout=\"layout_{role}\"><rect data-pptx-layer=\"layout\"/></svg>"
            ),
        )
        .unwrap();
    }
    std::fs::write(root.join("native/native_structure.json"), b"{}").unwrap();
    std::fs::write(root.join("profile/brand_profile.json"), b"{}").unwrap();
    let paths = [
        "frames/body.svg",
        "frames/cover.svg",
        "native/native_structure.json",
        "profile/brand_profile.json",
    ];
    let files = paths
        .iter()
        .map(|path| {
            let bytes = std::fs::read(root.join(path)).unwrap();
            json!({
                "path": path,
                "sha256": format!("{:x}", Sha256::digest(&bytes)),
                "size_bytes": bytes.len()
            })
        })
        .collect::<Vec<_>>();
    let source_bytes = std::fs::read(source).unwrap();
    let role = |name: &str, slide: usize| {
        json!({
            "source_slide": slide,
            "master_key": "master_01",
            "layout_key": format!("layout_{name}"),
            "prototype": format!("frames/{name}.svg"),
            "title_safe_area": {"x": 10, "y": 10, "width": 500, "height": 80},
            "content_safe_area": if name == "body" {
                json!({"x": 10, "y": 110, "width": 1200, "height": 560})
            } else {
                Value::Null
            },
            "header_bottom": if name == "body" {
                json!(100)
            } else {
                Value::Null
            },
            "protected_asset_sha256": []
        })
    };
    std::fs::write(
        root.join("frame-pack.json"),
        serde_json::to_vec(&json!({
            "schema": "catalyst.ppt-template-frame-pack.v1",
            "compiler_version": FRAME_PACK_COMPILER_VERSION,
            "source_pptx": {
                "sha256": format!("{:x}", Sha256::digest(&source_bytes)),
                "size_bytes": source_bytes.len()
            },
            "slide_size": {"width_px": 1280, "height_px": 720},
            "roles": {
                "cover": role("cover", 1), "body": role("body", 2),
                "toc": null, "section": null, "ending": null
            },
            "native_structure": "native/native_structure.json",
            "brand_profile": "profile/brand_profile.json",
            "files": files,
            "timings_ms": {"inventory": 1, "role_selection": 1, "compile": 1}
        }))
        .unwrap(),
    )
    .unwrap();
}

async fn initialized_runtime() -> (CodexConversationRuntime, Writer, Lines) {
    initialized_runtime_with_artifact_capture(true).await
}

async fn initialized_runtime_with_artifact_capture(
    supported: bool,
) -> (CodexConversationRuntime, Writer, Lines) {
    let identity = ProtocolIdentity::pinned();
    let (client_io, server_io) = tokio::io::duplex(128 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (client, events) = RpcConnection::from_io(client_read, client_write);
    let task = tokio::spawn(CodexRuntimeSession::initialize(
        client,
        SessionConfig::new(
            "0.1.0",
            DesktopPlatform::Macos,
            DesktopArchitecture::Arm64,
            vec!["nativeCodexThreads".to_owned()],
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
            "capabilities": if supported { vec!["nativeCodexThreads", "catalystPrivateRpc", "completedArtifactCaptureV1"] } else { vec!["nativeCodexThreads", "catalystPrivateRpc"] },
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

fn account() -> AccountStatusResponse {
    AccountStatusResponse {
        authenticated: true,
        code: None,
        user: Some(AccountUserSnapshot {
            id: "user-ppt".to_owned(),
            email: "ppt@example.invalid".to_owned(),
            name: "PPT User".to_owned(),
            role: AccountRoleSnapshot::User,
        }),
        device_id: Some("device-ppt".to_owned()),
        access: Some(AccountAccessState::Active),
        capabilities: vec![],
    }
}

fn expected() -> ExpectedAccountAuthority {
    ExpectedAccountAuthority::new("user-ppt", 0, AccountAuthoritySource::Live).unwrap()
}

fn request() -> PptProStartRequest {
    serde_json::from_value(json!({
        "mode": "create",
        "scenario": "investmentCommittee",
        "focuses": ["competitiveLandscape"],
        "pages": {"type": "adaptive"},
        "template": {"type": "smartDesign"},
        "referenceFileIds": [],
        "otherRequirements": "强调投资结论"
    }))
    .unwrap()
}

fn conversation_request(intake: PptProStartRequest) -> PptProConversationStartRequest {
    PptProConversationStartRequest {
        intake,
        model: None,
        reasoning_effort: None,
    }
}

fn port(
    runtime: CodexConversationRuntime,
    workspace_root: PathBuf,
    template_root: PathBuf,
) -> Arc<LocalBackendCommandPort> {
    let store = PptProStore::open_for_owner(
        template_root,
        PptOwnerContext::new("user-ppt", "owner_ppt").unwrap(),
    )
    .unwrap();
    Arc::new(LocalBackendCommandPort::new_with_ppt_pro(
        runtime,
        account(),
        ConversationWorkspaceStore::new(workspace_root),
        store,
    ))
}

fn port_without_template_store(
    runtime: CodexConversationRuntime,
    workspace_root: PathBuf,
) -> Arc<LocalBackendCommandPort> {
    Arc::new(LocalBackendCommandPort::new_with_workspace_store(
        runtime,
        account(),
        ConversationWorkspaceStore::new(workspace_root),
    ))
}

async fn respond_ready_model(writer: &mut Writer, lines: &mut Lines) {
    let model = read(lines).await;
    assert_eq!(model["method"], "catalyst/provider/list");
    respond(
        writer,
        &model["id"],
        json!({
            "defaultModel": PPT_PRO_DEFAULT_MODEL_ID,
            "modelProviders": [{
                "id": "deepseek", "displayName": "DeepSeek", "selectable": true,
                "credentialStatus": "managed",
                "models": [{"id": PPT_PRO_DEFAULT_MODEL_ID, "displayName": "Flash", "supportedReasoningEfforts": ["high", "max"], "defaultReasoningEffort": "high"}]
            }, {
                "id": "openai",
                "displayName": "OpenAI",
                "selectable": true,
                "credentialStatus": "managed",
                "models": [{"id": PPT_PRO_MODEL_ID, "displayName": "GPT-5.6", "supportedReasoningEfforts": ["high"], "defaultReasoningEffort": "high"}]
            }],
            "searchServices": []
        }),
    )
    .await;
}

async fn respond_skill_catalog(writer: &mut Writer, lines: &mut Lines) {
    let catalog = read(lines).await;
    assert_eq!(catalog["method"], "catalyst/capabilities/catalog/list");
    respond(
        writer,
        &catalog["id"],
        json!({"packages": [{
            "id": PPT_PRO_SKILL_ID,
            "version": PPT_PRO_SKILL_VERSION,
            "kind": "skill",
            "delivery": "privateEncrypted",
            "origin": "catalyst-private",
            "exposure": "user",
            "metadata": {
                "displayName": "PPT Pro",
                "description": "PPT Pro workflow",
                "shortDescription": null
            },
            "invocationPolicy": "explicitOnly"
        }]}),
    )
    .await;
}

async fn respond_ready_skill(writer: &mut Writer, lines: &mut Lines) {
    respond_skill_catalog(writer, lines).await;
    let prewarm = read(lines).await;
    assert_eq!(prewarm["method"], "catalyst/capabilities/prewarm");
    assert_eq!(
        prewarm["params"],
        json!({
            "releases": [{
                "id": PPT_PRO_SKILL_ID,
                "version": PPT_PRO_SKILL_VERSION
            }]
        })
    );
    respond(
        writer,
        &prewarm["id"],
        json!({
            "ready": [{
                "id": PPT_PRO_SKILL_ID,
                "version": PPT_PRO_SKILL_VERSION
            }]
        }),
    )
    .await;
}

async fn advance_atomic_create_to_first_turn(
    writer: &mut Writer,
    lines: &mut Lines,
    thread_id: &str,
) -> (PathBuf, Value) {
    respond_ready_model(writer, lines).await;
    respond_ready_skill(writer, lines).await;
    let start = read(lines).await;
    assert_eq!(start["method"], "thread/start");
    let cwd = PathBuf::from(start["params"]["cwd"].as_str().unwrap());
    respond(
        writer,
        &start["id"],
        json!({
            "thread": {
                "id": thread_id, "preview": "", "ephemeral": false,
                "modelProvider": PPT_PRO_MODEL_PROVIDER, "model": start["params"]["model"],
                "cwd": cwd, "threadSource": PPT_PRO_THREAD_SOURCE, "turns": []
            },
            "model": start["params"]["model"],
            "modelProvider": PPT_PRO_MODEL_PROVIDER
        }),
    )
    .await;
    let defaults_read = read(lines).await;
    respond(
        writer,
        &defaults_read["id"],
        json!({"threadId":thread_id,"revision":0,"skills":[]}),
    )
    .await;
    let defaults_update = read(lines).await;
    respond(
        writer,
        &defaults_update["id"],
        json!({
            "threadId":thread_id,"revision":1,
            "skills":[{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION}]
        }),
    )
    .await;

    respond_ready_skill(writer, lines).await;
    let defaults_read = read(lines).await;
    respond(
        writer,
        &defaults_read["id"],
        json!({
            "threadId":thread_id,"revision":1,
            "skills":[{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION}]
        }),
    )
    .await;
    let defaults_update = read(lines).await;
    respond(
        writer,
        &defaults_update["id"],
        json!({
            "threadId":thread_id,"revision":2,
            "skills":[{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION}]
        }),
    )
    .await;
    let placement = read(lines).await;
    assert_eq!(placement["method"], "catalyst/placement/read");
    respond(
        writer,
        &placement["id"],
        json!({"placement":{
            "threadId":thread_id,"target":{"type":"temporary"},
            "revision":0,"updatedAt":1
        }}),
    )
    .await;
    respond_turn_quota(writer, lines).await;
    let turn = read(lines).await;
    assert_eq!(turn["method"], "catalyst/turn/start");
    (cwd, turn)
}

#[tokio::test]
async fn capability_reuses_native_model_catalog_and_skill_prewarm() {
    let temp = tempdir().unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = port(runtime, temp.path().join("cw"), temp.path().join("ppt-pro"));
    let task = tokio::spawn({
        let port = port.clone();
        async move { port.capability().await }
    });

    respond_ready_model(&mut writer, &mut lines).await;
    respond_ready_skill(&mut writer, &mut lines).await;
    let capability = task.await.unwrap().unwrap();
    assert!(capability.available);
    assert_eq!(capability.reason, None);
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn capability_reports_missing_core_template_store_without_runtime_work() {
    let temp = tempdir().unwrap();
    let (runtime, _writer, mut lines) = initialized_runtime().await;
    let port = port_without_template_store(runtime, temp.path().join("cw"));

    let capability = port.capability().await.unwrap();
    assert!(!capability.available);
    assert_eq!(
        capability.reason,
        Some(PptProCapabilityReason::TemplateStoreUnavailable)
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn template_upload_returns_after_durable_staging_then_compiles_in_the_background() {
    let temp = tempdir().unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = port(runtime, temp.path().join("cw"), temp.path().join("ppt-pro"));
    let imported = port
        .import_file(expected(), "客户模板.pptx".to_owned(), VALID_PPTX.to_vec())
        .await
        .unwrap();
    let import_task = tokio::spawn({
        let port = port.clone();
        async move {
            port.import_template(
                expected(),
                PptProTemplateImportRequest {
                    file_id: imported.id,
                    display_name: "客户模板".to_owned(),
                },
            )
            .await
        }
    });

    let staged = import_task.await.unwrap().unwrap();
    assert_eq!(staged.status, catalyst_ppt_pro::TemplateStatus::Compiling);
    assert!(staged.compiler_version.is_none());
    assert!(staged.available_roles.is_empty());

    respond_ready_skill(&mut writer, &mut lines).await;
    let compile = read(&mut lines).await;
    assert_eq!(compile["method"], "catalyst/ppt/template/compile");
    assert_eq!(compile["params"]["version"], PPT_PRO_SKILL_VERSION);
    let output = PathBuf::from(compile["params"]["output"].as_str().unwrap());
    let source = PathBuf::from(compile["params"]["source"].as_str().unwrap());
    write_frame_pack(&output, &source);
    respond(&mut writer, &compile["id"], json!({"compiled":true})).await;
    // Publication is asynchronous; wait on observable state, not a native Turn.
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if port.list_templates().await.unwrap()[0].status
                == catalyst_ppt_pro::TemplateStatus::Ready
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(!output.exists());
    assert!(
        tokio::time::timeout(Duration::from_millis(30), lines.next_line())
            .await
            .is_err(),
        "no thread or turn should be created"
    );

    let templates = port.list_templates().await.unwrap();
    assert_eq!(templates.len(), 1);
    assert_eq!(templates[0].id, staged.id);
    assert_eq!(templates[0].status, catalyst_ppt_pro::TemplateStatus::Ready);
    assert_eq!(
        templates[0].compiler_version.as_deref(),
        Some(FRAME_PACK_COMPILER_VERSION)
    );
    assert_eq!(templates[0].available_roles.len(), 2);
    assert!(templates[0].preview_media_type.is_none());
    assert!(templates[0].preview_base64.is_none());
    let preview = port
        .read_template_preview(staged.id, "user-ppt".to_owned())
        .await
        .unwrap();
    assert_eq!(preview.media_type, "image/svg+xml");
    assert!(preview.bytes.len() > 100);
}

#[tokio::test]
async fn start_and_followups_default_to_flash_with_fixed_skill_and_visible_intake_prompt() {
    assert_start_and_followups(None, None).await;
}

#[tokio::test]
async fn ppt_pro_can_start_on_pro_at_max_depth() {
    assert_start_and_followups(
        Some(PPT_PRO_MODEL_ID.to_owned()),
        Some(catalyst_local_api::ReasoningEffortResource::Max),
    )
    .await;
}

async fn assert_start_and_followups(
    model: Option<String>,
    reasoning_effort: Option<catalyst_local_api::ReasoningEffortResource>,
) {
    let expected_model = model
        .clone()
        .unwrap_or_else(|| PPT_PRO_DEFAULT_MODEL_ID.to_owned());
    let expected_effort = reasoning_effort
        .unwrap_or(catalyst_local_api::ReasoningEffortResource::High)
        .as_str();
    let temp = tempdir().unwrap();
    let workspace_root = temp.path().join("cw");
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = port(runtime, workspace_root.clone(), temp.path().join("ppt-pro"));
    let start_task = tokio::spawn({
        let port = port.clone();
        async move {
            port.start_conversation(
                expected(),
                "first-turn-request".to_owned(),
                PptProConversationStartRequest {
                    intake: request(),
                    model,
                    reasoning_effort,
                },
            )
            .await
        }
    });

    respond_ready_model(&mut writer, &mut lines).await;
    respond_ready_skill(&mut writer, &mut lines).await;

    let start = read(&mut lines).await;
    assert_eq!(start["method"], "thread/start");
    assert_eq!(start["params"]["model"], expected_model);
    assert_eq!(start["params"]["modelProvider"], PPT_PRO_MODEL_PROVIDER);
    assert_eq!(
        start["params"]["config"]["model_reasoning_effort"],
        expected_effort
    );
    assert_eq!(start["params"]["approvalPolicy"], "never");
    assert_eq!(start["params"]["approvalsReviewer"], "user");
    assert_eq!(start["params"]["sandbox"], "danger-full-access");
    assert_eq!(start["params"]["threadSource"], PPT_PRO_THREAD_SOURCE);
    let cwd = PathBuf::from(start["params"]["cwd"].as_str().unwrap());
    assert!(cwd.starts_with(std::fs::canonicalize(&workspace_root).unwrap()));
    respond(
        &mut writer,
        &start["id"],
        json!({
            "thread": {
                "id": "thread-ppt", "preview": "", "ephemeral": false,
                "modelProvider": "catalyst", "model": start["params"]["model"],
                "cwd": cwd, "threadSource": PPT_PRO_THREAD_SOURCE, "turns": []
            },
            "model": start["params"]["model"],
            "modelProvider": PPT_PRO_MODEL_PROVIDER
        }),
    )
    .await;

    let defaults_read = read(&mut lines).await;
    assert_eq!(
        defaults_read["method"],
        "catalyst/skills/thread/defaults/read"
    );
    respond(
        &mut writer,
        &defaults_read["id"],
        json!({"threadId":"thread-ppt","revision":0,"skills":[]}),
    )
    .await;
    let defaults_update = read(&mut lines).await;
    assert_eq!(
        defaults_update["params"]["skills"],
        json!([{"id": PPT_PRO_SKILL_ID, "version": PPT_PRO_SKILL_VERSION}])
    );
    respond(
        &mut writer,
        &defaults_update["id"],
        json!({
            "threadId":"thread-ppt","revision":2,
            "skills":[{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION}]
        }),
    )
    .await;

    respond_ready_skill(&mut writer, &mut lines).await;
    assert!(cwd.join("ppt-pro-inputs/manifest.json").is_file());
    let defaults_read = read(&mut lines).await;
    respond(
        &mut writer,
        &defaults_read["id"],
        json!({
            "threadId":"thread-ppt","revision":1,
            "skills":[{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION}]
        }),
    )
    .await;
    let defaults_update = read(&mut lines).await;
    respond(
        &mut writer,
        &defaults_update["id"],
        json!({
            "threadId":"thread-ppt","revision":2,
            "skills":[{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION}]
        }),
    )
    .await;
    let placement = read(&mut lines).await;
    assert_eq!(placement["method"], "catalyst/placement/read");
    respond(
        &mut writer,
        &placement["id"],
        json!({"placement":{
            "threadId":"thread-ppt","target":{"type":"temporary"},
            "revision":0,"updatedAt":1
        }}),
    )
    .await;
    respond_turn_quota(&mut writer, &mut lines).await;
    let turn = read(&mut lines).await;
    assert_eq!(turn["method"], "catalyst/turn/start");
    let prompt = turn["params"]["prompt"].as_str().unwrap();
    assert!(prompt.contains("应用场景：投委会汇报材料"));
    assert!(!prompt.contains("九组前置偏好确认"));
    assert!(!prompt.contains("请用户确认"));
    assert!(!prompt.contains("以上项目已经由用户确认，请勿重复询问。"));
    assert_eq!(
        turn["params"]["explicitSkills"],
        json!([{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION}])
    );
    let client_request_id = turn["params"]["clientRequestId"].clone();
    respond(
        &mut writer,
        &turn["id"],
        json!({
            "clientRequestId": client_request_id,
            "threadId":"thread-ppt","turnId":"turn-ppt",
            "presentation":{
                "turnId":"turn-ppt",
                "visibleSkills":[{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION,"displayName":"PPT Pro"}],
                "selectedSkills":[{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION,"displayName":"PPT Pro","source":"explicit"}]
            },
            "input":{
                "clientRequestId":client_request_id,"threadId":"thread-ppt","turnId":"turn-ppt",
                "attachments":[]
            }
        }),
    )
    .await;

    let started = start_task.await.unwrap().unwrap();
    assert_eq!(started.thread_id, "thread-ppt");
    assert_eq!(started.turn_id, "turn-ppt");
    assert!(cwd.is_dir());

    let model_error = port
        .execute(ApiCommand::ThreadModel {
            thread_id: "thread-ppt".to_owned(),
            request: ThreadModelRequest {
                model: "openai/another-model".to_owned(),
                reasoning_effort: None,
            },
        })
        .await
        .unwrap_err();
    assert_eq!(model_error.code, "ppt_pro_model_locked");

    let skill_error = port
        .execute(ApiCommand::ThreadSkillDefaultsUpdate {
            thread_id: "thread-ppt".to_owned(),
            request: ThreadSkillDefaultsUpdateRequest {
                expected_revision: 2,
                skills: vec![],
            },
        })
        .await
        .unwrap_err();
    assert_eq!(skill_error.code, "ppt_pro_skill_locked");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );

    // Both directions update the native settings, and follow-ups retain the PPT skill.
    for next_model in [PPT_PRO_MODEL_ID, PPT_PRO_DEFAULT_MODEL_ID] {
        let switch = tokio::spawn({
            let port = port.clone();
            async move {
                port.execute(ApiCommand::ThreadModel {
                    thread_id: "thread-ppt".to_owned(),
                    request: ThreadModelRequest {
                        model: next_model.to_owned(),
                        reasoning_effort: Some(catalyst_local_api::ReasoningEffortResource::Max),
                    },
                })
                .await
            }
        });
        respond_ready_model(&mut writer, &mut lines).await;
        let settings = read(&mut lines).await;
        assert_eq!(settings["method"], "thread/settings/update");
        assert_eq!(settings["params"]["model"], next_model);
        assert_eq!(settings["params"]["effort"], "max");
        respond(&mut writer, &settings["id"], json!({})).await;
        assert!(switch.await.unwrap().is_ok());
    }

    let followup_source = temp.path().join("补充材料.pdf");
    std::fs::write(&followup_source, b"followup reference").unwrap();
    let followup: TurnStartRequest = serde_json::from_value(json!({
        "prompt":"请结合补充材料继续",
        "explicitSkills":[],
        "externalCapabilities":[],
        "attachments":[{
            "name":"补充材料.pdf",
            "path":followup_source,
            "kind":"file"
        }]
    }))
    .unwrap();
    let followup_task = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::TurnStart {
                client_request_id: "followup-request".to_owned(),
                thread_id: "thread-ppt".to_owned(),
                request: followup,
            })
            .await
        }
    });
    respond_ready_skill(&mut writer, &mut lines).await;
    let defaults_read = read(&mut lines).await;
    assert_eq!(
        defaults_read["method"],
        "catalyst/skills/thread/defaults/read"
    );
    respond(
        &mut writer,
        &defaults_read["id"],
        json!({
            "threadId":"thread-ppt","revision":2,
            "skills":[{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION}]
        }),
    )
    .await;
    let defaults_update = read(&mut lines).await;
    assert_eq!(
        defaults_update["params"]["skills"],
        json!([{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION}])
    );
    respond(
        &mut writer,
        &defaults_update["id"],
        json!({
            "threadId":"thread-ppt","revision":3,
            "skills":[{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION}]
        }),
    )
    .await;
    let placement = read(&mut lines).await;
    assert_eq!(placement["method"], "catalyst/placement/read");
    respond(
        &mut writer,
        &placement["id"],
        json!({"placement":{
            "threadId":"thread-ppt","target":{"type":"temporary"},
            "revision":0,"updatedAt":2
        }}),
    )
    .await;
    respond_turn_quota(&mut writer, &mut lines).await;
    let followup_turn = read(&mut lines).await;
    assert_eq!(followup_turn["method"], "catalyst/turn/start");
    assert_eq!(
        followup_turn["params"]["explicitSkills"],
        json!([{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION}])
    );
    let forwarded_reference = PathBuf::from(
        followup_turn["params"]["attachments"][0]["path"]
            .as_str()
            .unwrap(),
    );
    assert_eq!(
        followup_turn["params"]["attachments"][0]["name"],
        "补充材料.pdf"
    );
    assert_eq!(forwarded_reference, followup_source);
    assert!(!cwd.join("ppt-pro-inputs/references").exists());
    respond(
        &mut writer,
        &followup_turn["id"],
        json!({
            "clientRequestId":"followup-request",
            "threadId":"thread-ppt","turnId":"turn-followup",
            "presentation":{
                "turnId":"turn-followup",
                "visibleSkills":[{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION,"displayName":"PPT Pro"}],
                "selectedSkills":[{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION,"displayName":"PPT Pro","source":"explicit"}]
            },
            "input":{
                "clientRequestId":"followup-request","threadId":"thread-ppt",
                "turnId":"turn-followup",
                "attachments":[{
                    "name":"补充材料.pdf","path":forwarded_reference,"kind":"file"
                }]
            }
        }),
    )
    .await;
    assert!(followup_task.await.unwrap().is_ok());
    std::fs::remove_file(followup_source).unwrap();
    assert!(!forwarded_reference.is_file());

    let wrong_skill: TurnStartRequest = serde_json::from_value(json!({
        "prompt":"继续",
        "explicitSkills":[{"id":PPT_PRO_SKILL_ID,"version":"9.9.9"}],
        "externalCapabilities":[]
    }))
    .unwrap();
    let wrong_skill_task = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::TurnStart {
                client_request_id: "wrong-skill-request".to_owned(),
                thread_id: "thread-ppt".to_owned(),
                request: wrong_skill,
            })
            .await
        }
    });
    respond_ready_skill(&mut writer, &mut lines).await;
    let error = wrong_skill_task.await.unwrap().unwrap_err();
    assert_eq!(error.code, "ppt_pro_skill_locked");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );

    let alternate: TurnStartRequest = serde_json::from_value(json!({
        "prompt":"继续",
        "explicitSkills":[],
        "externalCapabilities":[{
            "pluginId":"plugin","version":"1.0.0","capabilityRootId":"root"
        }]
    }))
    .unwrap();
    let error = port
        .execute(ApiCommand::TurnStart {
            client_request_id: "external-request".to_owned(),
            thread_id: "thread-ppt".to_owned(),
            request: alternate,
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, "ppt_pro_capability_locked");
}

#[tokio::test]
async fn unavailable_fixed_skill_creates_no_ppt_pro_thread() {
    let temp = tempdir().unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let workspace_root = temp.path().join("cw");
    let port = port(runtime, workspace_root.clone(), temp.path().join("ppt-pro"));
    let request: ThreadStartRequest = serde_json::from_value(json!({
        "modelProvider": "catalyst",
        "model": PPT_PRO_MODEL_ID,
        "ephemeral": false,
        "threadSource": PPT_PRO_THREAD_SOURCE,
        "initialPlacement": {"type": "temporary"}
    }))
    .unwrap();
    let missing = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::ThreadStart(request)).await }
    });
    respond_ready_model(&mut writer, &mut lines).await;
    respond_skill_catalog(&mut writer, &mut lines).await;
    let prewarm = read(&mut lines).await;
    assert_eq!(prewarm["method"], "catalyst/capabilities/prewarm");
    assert_eq!(
        prewarm["params"],
        json!({
            "releases": [{
                "id": PPT_PRO_SKILL_ID,
                "version": PPT_PRO_SKILL_VERSION
            }]
        })
    );
    writer
        .write_all(
            format!(
                "{}\n",
                json!({
                    "id": prewarm["id"],
                    "error": {
                        "code": -32000,
                        "message": "fixed skill unavailable"
                    }
                })
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let error = missing.await.unwrap().unwrap_err();
    assert_eq!(error.code, "ppt_pro_skill_unavailable");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
    assert!(!workspace_root.exists());
}

#[tokio::test]
async fn the_ppt_pro_model_is_unreachable_from_ordinary_threads() {
    // The model stays in the provider catalog on purpose — removing it would break the
    // model gate for PPT Pro and make its spend unattributable — so reachability has to
    // be fenced off at the command port instead.
    let temp = tempdir().unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = port(runtime, temp.path().join("cw"), temp.path().join("ppt-pro"));

    let start: ThreadStartRequest = serde_json::from_value(json!({
        "modelProvider": PPT_PRO_MODEL_PROVIDER,
        "model": PPT_PRO_MODEL_ID,
        "ephemeral": false,
        "initialPlacement": {"type": "temporary"}
    }))
    .unwrap();
    let start_error = port
        .execute(ApiCommand::ThreadStart(start))
        .await
        .unwrap_err();
    assert_eq!(start_error.code, "ppt_pro_model_reserved");

    let switch = tokio::spawn({
        let port = port.clone();
        async move {
            port.execute(ApiCommand::ThreadModel {
                thread_id: "thread-ordinary".to_owned(),
                request: ThreadModelRequest {
                    model: PPT_PRO_MODEL_ID.to_owned(),
                    reasoning_effort: None,
                },
            })
            .await
        }
    });
    let read_thread = read(&mut lines).await;
    assert_eq!(read_thread["method"], "thread/resume");
    respond(
        &mut writer,
        &read_thread["id"],
        json!({"thread": {
            "id": "thread-ordinary", "preview": "", "modelProvider": "catalyst",
            "model": PPT_PRO_DEFAULT_MODEL_ID, "cwd": temp.path(), "turns": []
        }, "model": PPT_PRO_DEFAULT_MODEL_ID, "modelProvider": "catalyst",
        "initialTurnsPage": {"data": [], "nextCursor": null}}),
    )
    .await;
    let model_error = switch.await.unwrap().unwrap_err();
    assert_eq!(model_error.code, "ppt_pro_model_reserved");

    // Reading the authoritative source is allowed; no model mutation may reach Runtime.
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn atomic_revision_start_enforces_runtime_guards_and_preserves_the_source() {
    let temp = tempdir().unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let template_root = temp.path().join("ppt-pro");
    let port = port(runtime, temp.path().join("cw"), template_root.clone());
    let source = temp.path().join("existing-deck.pptx");
    std::fs::write(&source, VALID_PPTX).unwrap();
    let original_bytes = std::fs::read(&source).unwrap();
    let imported = port
        .import_file(
            expected(),
            "existing-deck.pptx".to_owned(),
            original_bytes.clone(),
        )
        .await
        .unwrap();
    let imported_id = imported.id.clone();
    let revision: PptProStartRequest = serde_json::from_value(json!({
        "mode": "reviseExisting",
        "sourcePptxFileId": imported.id,
        "referenceFileIds": [],
        "otherRequirements": "只修改第 4 页结论"
    }))
    .unwrap();

    let start_task = tokio::spawn({
        let port = port.clone();
        async move {
            port.start_conversation(
                expected(),
                "revision-start-request".to_owned(),
                conversation_request(revision),
            )
            .await
        }
    });

    let first = tokio::time::timeout(Duration::from_secs(1), lines.next_line())
        .await
        .expect("PPT Pro ThreadStart should validate the fixed model")
        .unwrap()
        .unwrap();
    let model: Value = serde_json::from_str(&first).unwrap();
    assert_eq!(model["method"], "catalyst/provider/list");
    respond(
        &mut writer,
        &model["id"],
        json!({
            "defaultModel": PPT_PRO_DEFAULT_MODEL_ID,
            "modelProviders": [{
                "id": "deepseek", "displayName": "DeepSeek", "selectable": true,
                "credentialStatus": "managed",
                "models": [{"id": PPT_PRO_DEFAULT_MODEL_ID, "displayName": "Flash", "supportedReasoningEfforts": ["high", "max"], "defaultReasoningEffort": "high"}]
            }, {
                "id": "openai",
                "displayName": "OpenAI",
                "selectable": true,
                "credentialStatus": "managed",
                "models": [{"id": PPT_PRO_MODEL_ID, "displayName": "GPT-5.6", "supportedReasoningEfforts": ["high"], "defaultReasoningEffort": "high"}]
            }],
            "searchServices": []
        }),
    )
    .await;
    respond_ready_skill(&mut writer, &mut lines).await;
    let start = read(&mut lines).await;
    assert_eq!(start["method"], "thread/start");
    assert_eq!(start["params"]["modelProvider"], PPT_PRO_MODEL_PROVIDER);
    assert_eq!(start["params"]["model"], PPT_PRO_DEFAULT_MODEL_ID);
    assert_eq!(start["params"]["threadSource"], PPT_PRO_THREAD_SOURCE);
    let cwd = PathBuf::from(start["params"]["cwd"].as_str().unwrap());
    respond(
        &mut writer,
        &start["id"],
        json!({
            "thread": {
                "id": "thread-ppt-standard", "preview": "", "ephemeral": false,
                "modelProvider": PPT_PRO_MODEL_PROVIDER, "model": start["params"]["model"],
                "cwd": cwd, "threadSource": PPT_PRO_THREAD_SOURCE, "turns": []
            },
            "model": start["params"]["model"],
            "modelProvider": PPT_PRO_MODEL_PROVIDER
        }),
    )
    .await;
    let defaults_read = read(&mut lines).await;
    respond(
        &mut writer,
        &defaults_read["id"],
        json!({"threadId":"thread-ppt-standard","revision":0,"skills":[]}),
    )
    .await;
    let defaults_update = read(&mut lines).await;
    assert_eq!(
        defaults_update["params"]["skills"],
        json!([{"id": PPT_PRO_SKILL_ID, "version": PPT_PRO_SKILL_VERSION}])
    );
    respond(
        &mut writer,
        &defaults_update["id"],
        json!({
            "threadId":"thread-ppt-standard","revision":1,
            "skills":[{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION}]
        }),
    )
    .await;

    respond_ready_skill(&mut writer, &mut lines).await;
    let defaults_read = read(&mut lines).await;
    respond(
        &mut writer,
        &defaults_read["id"],
        json!({
            "threadId":"thread-ppt-standard","revision":1,
            "skills":[{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION}]
        }),
    )
    .await;
    let defaults_update = read(&mut lines).await;
    respond(
        &mut writer,
        &defaults_update["id"],
        json!({
            "threadId":"thread-ppt-standard","revision":2,
            "skills":[{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION}]
        }),
    )
    .await;
    let placement = read(&mut lines).await;
    respond(
        &mut writer,
        &placement["id"],
        json!({"placement":{
            "threadId":"thread-ppt-standard","target":{"type":"temporary"},
            "revision":0,"updatedAt":1
        }}),
    )
    .await;
    respond_turn_quota(&mut writer, &mut lines).await;
    let turn = read(&mut lines).await;
    let prompt = turn["params"]["prompt"].as_str().unwrap();
    assert!(prompt.contains("工作模式：修改现有 PPT（reviseExisting）"));
    assert!(prompt.contains("只修改第 4 页结论"));
    respond(
        &mut writer,
        &turn["id"],
        json!({
            "clientRequestId":"revision-start-request",
            "threadId":"thread-ppt-standard","turnId":"turn-revision",
            "presentation":{
                "turnId":"turn-revision",
                "visibleSkills":[{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION,"displayName":"PPT Pro"}],
                "selectedSkills":[{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION,"displayName":"PPT Pro","source":"explicit"}]
            },
            "input":{
                "clientRequestId":"revision-start-request","threadId":"thread-ppt-standard",
                "turnId":"turn-revision","attachments":[]
            }
        }),
    )
    .await;
    let started = start_task.await.unwrap().unwrap();
    assert_eq!(started.turn_id, "turn-revision");
    assert!(
        cwd.join("ppt-pro-inputs/source/existing-deck.pptx")
            .is_file()
    );
    let manifest: Value =
        serde_json::from_slice(&std::fs::read(cwd.join("ppt-pro-inputs/manifest.json")).unwrap())
            .unwrap();
    assert_eq!(manifest["inputs"][0]["role"], "sourcePresentation");
    assert_eq!(std::fs::read(&source).unwrap(), original_bytes);
    let reopened = PptProStore::open_for_owner(
        template_root,
        PptOwnerContext::new("user-ppt", "owner_ppt").unwrap(),
    )
    .unwrap();
    assert!(
        reopened.resolve_import(&imported_id).is_err(),
        "an accepted Turn must consume its Materialized source handle"
    );
}

#[tokio::test]
async fn atomic_start_archives_the_empty_thread_when_input_materialization_fails() {
    let temp = tempdir().unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = port(runtime, temp.path().join("cw"), temp.path().join("ppt-pro"));
    let revision: PptProStartRequest = serde_json::from_value(json!({
        "mode": "reviseExisting",
        "sourcePptxFileId": format!("file-{}", "a".repeat(64)),
        "referenceFileIds": [],
        "otherRequirements": "只修改局部页面"
    }))
    .unwrap();
    let start_task = tokio::spawn({
        let port = port.clone();
        async move {
            port.start_conversation(
                expected(),
                "invalid-source-request".to_owned(),
                conversation_request(revision),
            )
            .await
        }
    });

    respond_ready_model(&mut writer, &mut lines).await;
    respond_ready_skill(&mut writer, &mut lines).await;
    let start = read(&mut lines).await;
    assert_eq!(start["method"], "thread/start");
    let cwd = start["params"]["cwd"].clone();
    respond(
        &mut writer,
        &start["id"],
        json!({
            "thread": {
                "id": "thread-invalid-input", "preview": "", "ephemeral": false,
                "modelProvider": PPT_PRO_MODEL_PROVIDER, "model": start["params"]["model"],
                "cwd": cwd, "threadSource": PPT_PRO_THREAD_SOURCE, "turns": []
            },
            "model": start["params"]["model"],
            "modelProvider": PPT_PRO_MODEL_PROVIDER
        }),
    )
    .await;
    let defaults_read = read(&mut lines).await;
    respond(
        &mut writer,
        &defaults_read["id"],
        json!({"threadId":"thread-invalid-input","revision":0,"skills":[]}),
    )
    .await;
    let defaults_update = read(&mut lines).await;
    respond(
        &mut writer,
        &defaults_update["id"],
        json!({
            "threadId":"thread-invalid-input","revision":1,
            "skills":[{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION}]
        }),
    )
    .await;

    let archive = read(&mut lines).await;
    assert_eq!(archive["method"], "thread/archive");
    assert_eq!(
        archive["params"],
        json!({"threadId":"thread-invalid-input"})
    );
    respond(&mut writer, &archive["id"], json!({})).await;
    assert_eq!(
        start_task.await.unwrap().unwrap_err(),
        PptProApiError::SourceInvalid
    );
}

#[tokio::test]
async fn atomic_start_recovers_an_accepted_turn_after_an_uncertain_response() {
    let temp = tempdir().unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = port(runtime, temp.path().join("cw"), temp.path().join("ppt-pro"));
    let start_task = tokio::spawn({
        let port = port.clone();
        async move {
            port.start_conversation(
                expected(),
                "uncertain-turn-request".to_owned(),
                conversation_request(request()),
            )
            .await
        }
    });

    let (cwd, turn) =
        advance_atomic_create_to_first_turn(&mut writer, &mut lines, "thread-uncertain-turn").await;
    respond_error(&mut writer, &turn["id"], "response lost after acceptance").await;

    let thread_read = read(&mut lines).await;
    assert_eq!(thread_read["method"], "thread/read");
    assert_eq!(
        thread_read["params"],
        json!({"threadId":"thread-uncertain-turn","includeTurns":true})
    );
    respond(
        &mut writer,
        &thread_read["id"],
        json!({"thread": {
            "id": "thread-uncertain-turn", "preview": "", "ephemeral": false,
            "modelProvider": PPT_PRO_MODEL_PROVIDER, "model": PPT_PRO_MODEL_ID,
            "cwd": cwd, "threadSource": PPT_PRO_THREAD_SOURCE,
            "turns": [{
                "id": "turn-accepted", "status": "inProgress", "error": null, "items": []
            }]
        }}),
    )
    .await;
    let inputs = read(&mut lines).await;
    assert_eq!(inputs["method"], "catalyst/turn-inputs/list");
    respond(&mut writer, &inputs["id"], json!({"inputs":[]})).await;

    let started = start_task.await.unwrap().unwrap();
    assert_eq!(started.thread_id, "thread-uncertain-turn");
    assert_eq!(started.turn_id, "turn-accepted");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn confirmed_empty_turn_start_cleans_workspace_and_preserves_retryable_inputs() {
    let temp = tempdir().unwrap();
    let template_root = temp.path().join("ppt-pro");
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = port(runtime, temp.path().join("cw"), template_root.clone());
    let imported = port
        .import_file(
            expected(),
            "evidence.pdf".to_owned(),
            b"retryable evidence".to_vec(),
        )
        .await
        .unwrap();
    let imported_id = imported.id.clone();
    let intake: PptProStartRequest = serde_json::from_value(json!({
        "mode": "create",
        "scenario": "investmentCommittee",
        "focuses": ["competitiveLandscape"],
        "pages": {"type": "adaptive"},
        "template": {"type": "smartDesign"},
        "referenceFileIds": [imported.id],
        "otherRequirements": "强调投资结论"
    }))
    .unwrap();
    let start_task = tokio::spawn({
        let port = port.clone();
        async move {
            port.start_conversation(
                expected(),
                "empty-turn-request".to_owned(),
                conversation_request(intake),
            )
            .await
        }
    });

    let (cwd, turn) =
        advance_atomic_create_to_first_turn(&mut writer, &mut lines, "thread-empty-turn").await;
    assert!(cwd.join("ppt-pro-inputs/manifest.json").is_file());
    respond_error(&mut writer, &turn["id"], "turn start rejected").await;
    let thread_read = read(&mut lines).await;
    assert_eq!(thread_read["method"], "thread/read");
    respond(
        &mut writer,
        &thread_read["id"],
        json!({"thread": {
            "id": "thread-empty-turn", "preview": "", "ephemeral": false,
            "modelProvider": PPT_PRO_MODEL_PROVIDER, "model": PPT_PRO_MODEL_ID,
            "cwd": cwd, "threadSource": PPT_PRO_THREAD_SOURCE, "turns": []
        }}),
    )
    .await;
    let archive = read(&mut lines).await;
    assert_eq!(archive["method"], "thread/archive");
    respond(&mut writer, &archive["id"], json!({})).await;

    assert_eq!(
        start_task.await.unwrap().unwrap_err(),
        PptProApiError::StartFailed
    );
    assert!(!cwd.join("ppt-pro-inputs").exists());
    let reopened = PptProStore::open_for_owner(
        template_root,
        PptOwnerContext::new("user-ppt", "owner_ppt").unwrap(),
    )
    .unwrap();
    let retryable = reopened.resolve_import(&imported_id).unwrap();
    assert_eq!(retryable.lease, catalyst_ppt_pro::ImportLease::Available);
}

#[tokio::test]
async fn ppt_pro_guards_do_not_depend_on_the_template_store() {
    let temp = tempdir().unwrap();
    let (runtime, mut writer, mut lines) = initialized_runtime().await;
    let port = port_without_template_store(runtime, temp.path().join("cw"));
    let request: ThreadStartRequest = serde_json::from_value(json!({
        "modelProvider": "catalyst",
        "model": PPT_PRO_MODEL_ID,
        "ephemeral": false,
        "threadSource": PPT_PRO_THREAD_SOURCE,
        "initialPlacement": {"type": "temporary"}
    }))
    .unwrap();
    let task = tokio::spawn({
        let port = port.clone();
        async move { port.execute(ApiCommand::ThreadStart(request)).await }
    });
    respond_ready_model(&mut writer, &mut lines).await;
    respond_ready_skill(&mut writer, &mut lines).await;
    let start = read(&mut lines).await;
    let cwd = start["params"]["cwd"].clone();
    respond(
        &mut writer,
        &start["id"],
        json!({
            "thread": {
                "id": "thread-ppt-no-store", "preview": "", "ephemeral": false,
                "modelProvider": PPT_PRO_MODEL_PROVIDER, "model": start["params"]["model"],
                "cwd": cwd, "threadSource": PPT_PRO_THREAD_SOURCE, "turns": []
            },
            "model": start["params"]["model"],
            "modelProvider": PPT_PRO_MODEL_PROVIDER
        }),
    )
    .await;
    let defaults_read = read(&mut lines).await;
    respond(
        &mut writer,
        &defaults_read["id"],
        json!({"threadId":"thread-ppt-no-store","revision":0,"skills":[]}),
    )
    .await;
    let defaults_update = read(&mut lines).await;
    respond(
        &mut writer,
        &defaults_update["id"],
        json!({
            "threadId":"thread-ppt-no-store","revision":1,
            "skills":[{"id":PPT_PRO_SKILL_ID,"version":PPT_PRO_SKILL_VERSION}]
        }),
    )
    .await;
    assert!(task.await.unwrap().is_ok());

    let error = tokio::time::timeout(
        Duration::from_millis(100),
        port.execute(ApiCommand::ThreadModel {
            thread_id: "thread-ppt-no-store".to_owned(),
            request: ThreadModelRequest {
                model: "openai/another-model".to_owned(),
                reasoning_effort: None,
            },
        }),
    )
    .await
    .expect("PPT Pro model guard should not call the runtime")
    .unwrap_err();
    assert_eq!(error.code, "ppt_pro_model_locked");
}

#[tokio::test]
async fn ppt_pro_rejects_unsupported_models_and_depths_before_starting_runtime_work() {
    let temp = tempdir().unwrap();
    let (runtime, _writer, mut lines) = initialized_runtime().await;
    let port = port(runtime, temp.path().join("cw"), temp.path().join("ppt-pro"));
    for (model, effort) in [
        (
            "qwen/qwen3.8-max",
            catalyst_local_api::ReasoningEffortResource::High,
        ),
        (
            PPT_PRO_DEFAULT_MODEL_ID,
            catalyst_local_api::ReasoningEffortResource::Low,
        ),
        (
            PPT_PRO_MODEL_ID,
            catalyst_local_api::ReasoningEffortResource::Xhigh,
        ),
    ] {
        let result = port
            .start_conversation(
                expected(),
                "invalid-selection".to_owned(),
                PptProConversationStartRequest {
                    intake: request(),
                    model: Some(model.to_owned()),
                    reasoning_effort: Some(effort),
                },
            )
            .await;
        assert_eq!(result.unwrap_err(), PptProApiError::ModelLocked);
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn chat_cannot_spawn_a_ppt_child_before_any_native_request() {
    use catalyst_local_api::ppt_pro::{PptProChatAction, PptProChatRequest};
    let temp = tempdir().unwrap();
    let (runtime, _writer, mut lines) = initialized_runtime_with_artifact_capture(false).await;
    let port = port(runtime, temp.path().join("cw"), temp.path().join("ppt-pro"));
    assert!(!port.supports_completed_artifact_capture());
    let result = port
        .chat_operation(
            expected(),
            PptProChatRequest {
                thread_id: "origin".into(),
                turn_id: "turn".into(),
                item_id: "item".into(),
                operation: PptProChatAction::Start {
                    request_id: "legacy-attempt".into(),
                    intake: request(),
                    reference_paths: vec![],
                },
            },
        )
        .await;
    assert_eq!(result.unwrap_err(), PptProApiError::InvalidRequest);
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
}

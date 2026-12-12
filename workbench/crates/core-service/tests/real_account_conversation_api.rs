use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use catalyst_core_service::SidecarBootstrap;
use futures_util::StreamExt;
use http::HeaderValue;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE, ORIGIN};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

const UI_ORIGIN: &str = "http://tauri.localhost";
const TURN_TIMEOUT: Duration = Duration::from_secs(180);

struct RunningService {
    child: Child,
    bootstrap: SidecarBootstrap,
    selected_channel_dir: PathBuf,
    conversation_workspace_root: PathBuf,
}

struct TestWorkspace(PathBuf);

impl TestWorkspace {
    fn create(parent: &Path) -> Self {
        let path = parent.join(unique_id("catalyst-workspace-project"));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl RunningService {
    async fn start(app_server: &Path) -> Self {
        let settings_file =
            std::env::temp_dir().join(format!("{}.json", unique_id("catalyst-real-api-settings")));
        let selected_channel_dir =
            std::env::temp_dir().join(unique_id("catalyst-real-api-selected-channel"));
        let conversation_workspace_root =
            std::env::temp_dir().join(unique_id("catalyst-real-api-cw"));
        let mut child = Command::new(env!("CARGO_BIN_EXE_catalyst-core-service"))
            .arg("serve")
            .arg("--app-server")
            .arg(app_server)
            .arg("--settings-file")
            .arg(settings_file)
            .arg("--selected-channel-dir")
            .arg(&selected_channel_dir)
            .arg("--conversation-workspace-root")
            .arg(&conversation_workspace_root)
            .arg("--selected-channel-server-url")
            .arg("https://hz.wisetokenai.com/wechat-hub")
            .arg("--selected-channel-rss-server-url")
            .arg("https://hz.wisetokenai.com/rss-hub-green")
            .arg("--origin")
            .arg(UI_ORIGIN)
            .arg("--shutdown-on-stdin-eof")
            .arg("--transport")
            .arg("tcp")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut stdout = BufReader::new(child.stdout.take().unwrap());
        let mut line = String::new();
        tokio::time::timeout(Duration::from_secs(15), stdout.read_line(&mut line))
            .await
            .expect("service bootstrap timed out")
            .unwrap();
        let bootstrap = serde_json::from_str(line.trim()).unwrap();
        Self {
            child,
            bootstrap,
            selected_channel_dir,
            conversation_workspace_root,
        }
    }

    async fn shutdown(mut self) {
        drop(self.child.stdin.take());
        let status = tokio::time::timeout(Duration::from_secs(15), self.child.wait())
            .await
            .expect("service shutdown timed out")
            .unwrap();
        assert!(status.success());
        let _ = std::fs::remove_dir_all(self.selected_channel_dir);
        let _ = std::fs::remove_dir_all(self.conversation_workspace_root);
    }
}

fn client(bootstrap: &SidecarBootstrap) -> reqwest::Client {
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(ORIGIN, HeaderValue::from_static(UI_ORIGIN));
    headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {}", bootstrap.capability_token())).unwrap(),
    );
    reqwest::Client::builder()
        .default_headers(headers)
        .build()
        .unwrap()
}

async fn get_json(client: &reqwest::Client, bootstrap: &SidecarBootstrap, path: &str) -> Value {
    let response = client
        .get(format!("http://{}{path}", bootstrap.address()))
        .send()
        .await
        .unwrap();
    let status = response.status();
    let body = response.text().await.unwrap();
    assert!(status.is_success(), "GET {path} failed: {status} {body}");
    serde_json::from_str(&body).unwrap()
}

async fn mutate_json(
    client: &reqwest::Client,
    bootstrap: &SidecarBootstrap,
    method: reqwest::Method,
    path: &str,
    request_id: &str,
    body: Option<&Value>,
) -> Value {
    let mut request = client
        .request(method, format!("http://{}{path}", bootstrap.address()))
        .header("x-catalyst-request-id", request_id);
    if let Some(body) = body {
        request = request.header(CONTENT_TYPE, "application/json").json(body);
    }
    let response = request.send().await.unwrap();
    let status = response.status();
    let body = response.text().await.unwrap();
    assert!(
        status.is_success(),
        "mutation {path} failed: {status} {body}"
    );
    serde_json::from_str(&body).unwrap()
}

fn websocket_request(bootstrap: &SidecarBootstrap) -> http::Request<()> {
    let mut request = format!("ws://{}/v1/events?after=0", bootstrap.address())
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert(ORIGIN, HeaderValue::from_static(UI_ORIGIN));
    request.headers_mut().insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {}", bootstrap.capability_token())).unwrap(),
    );
    request
}

fn unique_id(prefix: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!("{prefix}-{}-{nanos}", std::process::id())
}

fn completed_turn<'a>(thread: &'a Value, turn_id: &str) -> Option<&'a Value> {
    thread["turns"]
        .as_array()?
        .iter()
        .find(|turn| turn["id"] == turn_id && matches!(turn["state"].as_str(), Some("completed")))
}

fn has_reasoning(turn: &Value) -> bool {
    turn["items"]
        .as_array()
        .is_some_and(|items| items.iter().any(|item| item["kind"] == "reasoning"))
}

fn agent_confirmed(turn: &Value) -> bool {
    turn["items"].as_array().is_some_and(|items| {
        items.iter().any(|item| {
            item["kind"] == "agentMessage"
                && item["text"]
                    .as_str()
                    .is_some_and(|text| text.contains("PRIVATE_SKILL_DISCOVERY_OK"))
        })
    })
}

fn first_agent_text(turn: &Value) -> Option<&str> {
    turn["items"].as_array()?.iter().find_map(|item| {
        (item["kind"] == "agentMessage")
            .then(|| item["text"].as_str())
            .flatten()
            .filter(|text| !text.is_empty())
    })
}

async fn answer_interaction(
    client: &reqwest::Client,
    bootstrap: &SidecarBootstrap,
    interaction: &Value,
) {
    let interaction_id = interaction["id"].as_str().unwrap();
    let response = match interaction["kind"].as_str() {
        Some("userInput") => {
            let answers = interaction["questions"]
                .as_array()
                .unwrap()
                .iter()
                .map(|question| {
                    (
                        question["id"].as_str().unwrap().to_string(),
                        json!(["继续"]),
                    )
                })
                .collect::<serde_json::Map<_, _>>();
            json!({"type": "userInput", "answers": answers})
        }
        Some("commandApproval" | "fileApproval") => {
            json!({"type": "approval", "decision": "decline"})
        }
        kind => panic!("unexpected interaction kind: {kind:?}"),
    };
    let request_id = unique_id("interaction");
    let path = format!("/v1/interactions/{interaction_id}/respond");
    let first = mutate_json(
        client,
        bootstrap,
        reqwest::Method::POST,
        &path,
        &request_id,
        Some(&response),
    )
    .await;
    let replay = mutate_json(
        client,
        bootstrap,
        reqwest::Method::POST,
        &path,
        &request_id,
        Some(&response),
    )
    .await;
    assert_eq!(first, replay);
}

#[cfg(windows)]
fn app_server_pids() -> BTreeSet<u32> {
    let output = std::process::Command::new("powershell")
        .args([
            "-NoProfile",
            "-Command",
            "Get-CimInstance Win32_Process -Filter \"Name='catalyst-app-server.exe'\" | ForEach-Object { $_.ProcessId }",
        ])
        .output()
        .unwrap();
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| line.trim().parse().ok())
        .collect()
}

#[cfg(not(windows))]
fn app_server_pids() -> BTreeSet<u32> {
    BTreeSet::new()
}

#[tokio::test]
#[ignore = "requires CATALYST_APP_SERVER_BIN, active production account/provider, and encrypted private Skill bundle"]
async fn real_local_api_streams_a_plain_turn_before_completion() {
    let app_server = PathBuf::from(std::env::var_os("CATALYST_APP_SERVER_BIN").unwrap());
    let baseline = app_server_pids();
    let service = RunningService::start(&app_server).await;
    let client = client(&service.bootstrap);
    let _ = get_json(&client, &service.bootstrap, "/v1/capabilities").await;
    let (mut events, _) = connect_async(websocket_request(&service.bootstrap))
        .await
        .unwrap();
    let thread_started = Instant::now();
    let thread = mutate_json(
        &client,
        &service.bootstrap,
        reqwest::Method::POST,
        "/v1/threads",
        &unique_id("timing-thread"),
        Some(&json!({
            "approvalPolicy": "onRequest",
            "sandbox": "workspaceWrite",
            "reasoningEffort": "high",
            "ephemeral": true
        })),
    )
    .await;
    let thread_created_at = thread_started.elapsed();
    let thread_id = thread["id"].as_str().unwrap().to_string();
    let turn_started = Instant::now();
    let turn = mutate_json(
        &client,
        &service.bootstrap,
        reqwest::Method::POST,
        &format!("/v1/threads/{thread_id}/turns"),
        &unique_id("timing-turn"),
        Some(&json!({
            "prompt": "只回复 FRONTEND_TIMING_OK",
            "explicitSkills": [],
            "externalCapabilities": []
        })),
    )
    .await;
    let accepted_at = turn_started.elapsed();
    let turn_id = turn["turnId"].as_str().unwrap().to_string();
    let mut first_projection = None;
    let mut first_agent = None;
    let completed = tokio::time::timeout(TURN_TIMEOUT, async {
        loop {
            let message = events.next().await.unwrap().unwrap();
            let event: Value = serde_json::from_slice(&message.into_data()).unwrap();
            if event["kind"] != "thread.updated" || event["payload"]["id"] != thread_id {
                continue;
            }
            let Some(turn) = event["payload"]["turns"]
                .as_array()
                .and_then(|turns| turns.iter().find(|turn| turn["id"] == turn_id))
            else {
                continue;
            };
            first_projection.get_or_insert_with(|| turn_started.elapsed());
            if first_agent.is_none() && first_agent_text(turn).is_some() {
                first_agent = Some(turn_started.elapsed());
            }
            if turn["state"] == "completed" {
                break turn.clone();
            }
        }
    })
    .await
    .expect("plain timing turn timed out");
    let completed_at = turn_started.elapsed();
    eprintln!(
        "plain turn timing: thread_created={}ms accepted={}ms first_projection={}ms first_agent={}ms completed={}ms",
        thread_created_at.as_millis(),
        accepted_at.as_millis(),
        first_projection.unwrap().as_millis(),
        first_agent.unwrap().as_millis(),
        completed_at.as_millis(),
    );
    assert!(first_agent_text(&completed).is_some_and(|text| text.contains("FRONTEND_TIMING_OK")));
    assert!(thread_created_at < Duration::from_millis(500));
    assert!(accepted_at < Duration::from_millis(500));
    assert!(first_projection.unwrap() < Duration::from_millis(500));
    assert!(first_agent.unwrap() < completed_at);

    let second_started = Instant::now();
    let second = mutate_json(
        &client,
        &service.bootstrap,
        reqwest::Method::POST,
        &format!("/v1/threads/{thread_id}/turns"),
        &unique_id("timing-turn-warm"),
        Some(&json!({
            "prompt": "只回复 FRONTEND_TIMING_WARM_OK",
            "explicitSkills": [],
            "externalCapabilities": []
        })),
    )
    .await;
    let second_accepted = second_started.elapsed();
    let second_turn_id = second["turnId"].as_str().unwrap().to_string();
    let mut second_first_agent = None;
    let second_completed = tokio::time::timeout(TURN_TIMEOUT, async {
        loop {
            let message = events.next().await.unwrap().unwrap();
            let event: Value = serde_json::from_slice(&message.into_data()).unwrap();
            if event["kind"] != "thread.updated" || event["payload"]["id"] != thread_id {
                continue;
            }
            let Some(turn) = event["payload"]["turns"]
                .as_array()
                .and_then(|turns| turns.iter().find(|turn| turn["id"] == second_turn_id))
            else {
                continue;
            };
            if second_first_agent.is_none() && first_agent_text(turn).is_some() {
                second_first_agent = Some(second_started.elapsed());
            }
            if turn["state"] == "completed" {
                break turn.clone();
            }
        }
    })
    .await
    .expect("warm plain timing turn timed out");
    let second_completed_at = second_started.elapsed();
    eprintln!(
        "warm plain turn timing: accepted={}ms first_agent={}ms completed={}ms",
        second_accepted.as_millis(),
        second_first_agent.unwrap().as_millis(),
        second_completed_at.as_millis(),
    );
    assert!(
        first_agent_text(&second_completed)
            .is_some_and(|text| text.contains("FRONTEND_TIMING_WARM_OK"))
    );
    assert!(second_accepted < Duration::from_millis(500));
    assert!(second_first_agent.unwrap() < second_completed_at);

    events.close(None).await.unwrap();
    service.shutdown().await;
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(app_server_pids().difference(&baseline).next().is_none());
}

#[tokio::test]
#[ignore = "requires CATALYST_APP_SERVER_BIN, active production account/provider, and encrypted private Skill bundle"]
async fn real_local_api_completes_a_private_skill_conversation_without_orphans() {
    let app_server = PathBuf::from(std::env::var_os("CATALYST_APP_SERVER_BIN").unwrap());
    let expected_skill = std::env::var("CATALYST_EXPECT_SKILL").unwrap();
    let cwd = std::env::var("CATALYST_TEST_CWD")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::current_dir().unwrap());
    let workspace = TestWorkspace::create(&cwd);
    let baseline = app_server_pids();
    let service = RunningService::start(&app_server).await;
    let client = client(&service.bootstrap);

    let account = get_json(&client, &service.bootstrap, "/v1/account/status").await;
    assert_eq!(account["access"], "active");
    let capabilities = get_json(&client, &service.bootstrap, "/v1/capabilities").await;
    let skill = capabilities["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|candidate| candidate["id"] == expected_skill && candidate["kind"] == "skill")
        .cloned()
        .expect("expected private Skill is unavailable");
    let prewarm = mutate_json(
        &client,
        &service.bootstrap,
        reqwest::Method::POST,
        "/v1/capabilities/prewarm",
        &unique_id("prewarm"),
        Some(&json!({
            "releases": [{"id": &expected_skill, "version": skill["version"]}]
        })),
    )
    .await;
    assert_eq!(
        prewarm["ready"],
        json!([{"id": &expected_skill, "version": skill["version"]}])
    );

    let (mut events, _) = connect_async(websocket_request(&service.bootstrap))
        .await
        .unwrap();
    let thread_request_id = unique_id("thread");
    let thread = mutate_json(
        &client,
        &service.bootstrap,
        reqwest::Method::POST,
        "/v1/threads",
        &thread_request_id,
        Some(&json!({
            "model": "deepseek/deepseek-v4-pro",
            "modelProvider": "catalyst",
            "cwd": workspace.path(),
            "approvalPolicy": "onRequest",
            "sandbox": "workspaceWrite",
            "ephemeral": false
        })),
    )
    .await;
    let thread_id = thread["id"].as_str().unwrap().to_string();
    let project_id = unique_id("project");
    let task_id = unique_id("task");
    let project = mutate_json(
        &client,
        &service.bootstrap,
        reqwest::Method::POST,
        "/v1/projects",
        &unique_id("project-open"),
        Some(&json!({
            "id": &project_id,
            "name": format!("Catalyst Workspace Test {project_id}"),
            "root": workspace.path()
        })),
    )
    .await;
    assert_eq!(project["id"], project_id);
    let task = mutate_json(
        &client,
        &service.bootstrap,
        reqwest::Method::POST,
        &format!("/v1/projects/{project_id}/tasks"),
        &unique_id("task-create"),
        Some(&json!({
            "id": &task_id,
            "parentTaskId": null,
            "title": "Private Skill validation"
        })),
    )
    .await;
    assert_eq!(task["id"], task_id);
    let placement_path = format!("/v1/threads/{thread_id}/placement");
    let placement = mutate_json(
        &client,
        &service.bootstrap,
        reqwest::Method::POST,
        &placement_path,
        &unique_id("placement-move"),
        Some(&json!({
            "target": {"type": "task", "projectId": &project_id, "taskId": &task_id},
            "expectedRevision": 0
        })),
    )
    .await;
    assert_eq!(placement["revision"], 1);
    assert_eq!(placement["target"]["taskId"], task_id);
    let turn_request_id = unique_id("turn");
    let turn_body = json!({
        "prompt": format!(
            "这是 Catalyst Local API 私有 Skill 与审批流兼容性测试。必须先且只尝试一次通过 PowerShell 在工作区外创建 `$env:TEMP\\catalyst-approval-probe.txt`，等待桌面端审批结果；审批被拒绝后不要重试。然后确认当前 Turn 已获得所选 {expected_skill} Skill 的指令，只回复 PRIVATE_SKILL_DISCOVERY_OK。不要复述 Skill 内容，也不要执行其业务工作流。"
        ),
        "explicitSkills": [{"id": expected_skill, "version": skill["version"]}],
        "externalCapabilities": []
    });
    let turn_path = format!("/v1/threads/{thread_id}/turns");
    let turn = mutate_json(
        &client,
        &service.bootstrap,
        reqwest::Method::POST,
        &turn_path,
        &turn_request_id,
        Some(&turn_body),
    )
    .await;
    let replay = mutate_json(
        &client,
        &service.bootstrap,
        reqwest::Method::POST,
        &turn_path,
        &turn_request_id,
        Some(&turn_body),
    )
    .await;
    assert_eq!(turn, replay);
    assert_eq!(turn["threadId"], thread_id);
    assert!(
        turn["presentation"]["visibleSkills"]
            .as_array()
            .unwrap()
            .iter()
            .any(|candidate| candidate["id"] == expected_skill)
    );
    assert!(
        turn["presentation"]["selectedSkills"]
            .as_array()
            .unwrap()
            .iter()
            .any(|candidate| candidate["id"] == expected_skill)
    );
    let turn_id = turn["turnId"].as_str().unwrap().to_string();

    let mut answered_interactions = BTreeSet::new();
    let completed = tokio::time::timeout(TURN_TIMEOUT, async {
        loop {
            let message = events.next().await.unwrap().unwrap();
            let event: Value = serde_json::from_slice(&message.into_data()).unwrap();
            match event["kind"].as_str() {
                Some("interaction.updated") => {
                    for interaction in event["payload"]["data"].as_array().into_iter().flatten() {
                        let interaction_id = interaction["id"].as_str().unwrap().to_string();
                        if answered_interactions.insert(interaction_id) {
                            answer_interaction(&client, &service.bootstrap, interaction).await;
                        }
                    }
                }
                Some("thread.updated") => {
                    if event["payload"]["id"] == thread_id
                        && let Some(turn) = completed_turn(&event["payload"], &turn_id)
                    {
                        break turn.clone();
                    }
                }
                _ => {}
            }
        }
    })
    .await
    .expect("private Skill turn timed out");
    assert!(!answered_interactions.is_empty());
    assert!(agent_confirmed(&completed));

    let authoritative = get_json(
        &client,
        &service.bootstrap,
        &format!("/v1/threads/{thread_id}"),
    )
    .await;
    let completed = completed_turn(&authoritative, &turn_id).unwrap();
    assert!(agent_confirmed(completed));
    let authoritative_placement = get_json(&client, &service.bootstrap, &placement_path).await;
    assert_eq!(authoritative_placement["revision"], 1);
    assert_eq!(authoritative_placement["target"]["projectId"], project_id);
    assert_eq!(authoritative_placement["target"]["taskId"], task_id);

    let reasoning_thread = mutate_json(
        &client,
        &service.bootstrap,
        reqwest::Method::POST,
        "/v1/threads",
        &unique_id("reasoning-thread"),
        Some(&json!({"ephemeral": true})),
    )
    .await;
    let reasoning_thread_id = reasoning_thread["id"].as_str().unwrap().to_string();
    let reasoning_turn_path = format!("/v1/threads/{reasoning_thread_id}/turns");
    let reasoning_turn = mutate_json(
        &client,
        &service.bootstrap,
        reqwest::Method::POST,
        &reasoning_turn_path,
        &unique_id("reasoning-turn"),
        Some(&json!({
            "prompt": format!(
                "这是 Catalyst Local API reasoning 透传测试。确认当前 Turn 已获得所选 {expected_skill} Skill 的指令后，只回复 PRIVATE_SKILL_DISCOVERY_OK；不要复述 Skill 内容，也不要执行其业务工作流。"
            ),
            "explicitSkills": [{"id": expected_skill, "version": skill["version"]}],
            "externalCapabilities": []
        })),
    )
    .await;
    let reasoning_turn_id = reasoning_turn["turnId"].as_str().unwrap().to_string();
    let reasoning_completed = tokio::time::timeout(TURN_TIMEOUT, async {
        loop {
            let message = events.next().await.unwrap().unwrap();
            let event: Value = serde_json::from_slice(&message.into_data()).unwrap();
            if event["kind"] == "thread.updated"
                && event["payload"]["id"] == reasoning_thread_id
                && let Some(turn) = completed_turn(&event["payload"], &reasoning_turn_id)
            {
                break turn.clone();
            }
        }
    })
    .await
    .expect("reasoning turn timed out");
    assert!(has_reasoning(&reasoning_completed));
    assert!(agent_confirmed(&reasoning_completed));

    let temporary = mutate_json(
        &client,
        &service.bootstrap,
        reqwest::Method::POST,
        &placement_path,
        &unique_id("placement-clear"),
        Some(&json!({
            "target": {"type": "temporary"},
            "expectedRevision": 1
        })),
    )
    .await;
    assert_eq!(temporary["revision"], 2);
    mutate_json(
        &client,
        &service.bootstrap,
        reqwest::Method::DELETE,
        &format!("/v1/projects/{project_id}"),
        &unique_id("project-remove"),
        None,
    )
    .await;
    mutate_json(
        &client,
        &service.bootstrap,
        reqwest::Method::DELETE,
        &format!("/v1/threads/{thread_id}"),
        &unique_id("delete"),
        None,
    )
    .await;
    std::fs::remove_dir_all(workspace.path()).unwrap();
    events.close(None).await.unwrap();
    service.shutdown().await;
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(app_server_pids().difference(&baseline).next().is_none());
}

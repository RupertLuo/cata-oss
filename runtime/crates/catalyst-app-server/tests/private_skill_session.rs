use std::ffi::OsString;
use std::fs;
use std::future::Future;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use catalyst_app_server::process_overrides;
use catalyst_runtime::config_overrides::catalyst_config_overrides;
use catalyst_runtime::test_support::TestProductRuntime;
use catalyst_runtime::test_support::recorded_provider_requests;
use catalyst_runtime::test_support::test_product_runtime_with_private_skill_session_fixture;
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
use codex_app_server_protocol::ThreadStartParams;
use codex_app_server_protocol::ThreadStartResponse;
use codex_app_server_protocol::Turn;
use codex_app_server_protocol::TurnStartParams;
use codex_app_server_protocol::TurnStartResponse;
use codex_app_server_protocol::TurnStatus;
use codex_app_server_protocol::UserInput;
use codex_arg0::Arg0DispatchPaths;
use codex_skills_extension::SkillProvider;
use codex_skills_extension::catalog::SkillAuthority;
use codex_skills_extension::catalog::SkillPackageId;
use codex_skills_extension::catalog::SkillResourceId;
use codex_skills_extension::catalog::SkillSourceKind;
use codex_skills_extension::provider::SkillReadRequest;
use serde_json::Value;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

static CODEX_HOME_LOCK: Mutex<()> = Mutex::const_new(());
const EVENT_TIMEOUT: Duration = Duration::from_secs(30);
const CHILD_TIMEOUT: Duration = Duration::from_secs(60);
const CHILD_MODE_ENV: &str = "CATALYST_PRIVATE_SKILL_SESSION_CHILD";
const CHILD_PHASE_ENV: &str = "CATALYST_PRIVATE_SKILL_SESSION_PHASE";
const CHILD_RESULT_ENV: &str = "CATALYST_PRIVATE_SKILL_SESSION_RESULT";
const CHILD_MODE_VALUE: &str = "task7-v1";
const MAX_CHILD_DIAGNOSTIC_BYTES: u64 = 64 * 1024;
const MAX_RESULT_BYTES: u64 = 4 * 1024;

#[test]
fn packaged_private_skills_survive_turns_and_threads_until_logout() {
    run_on_large_stack(|| async {
        let ipc = tempfile::tempdir().unwrap();
        let first = run_child_phase("session", ipc.path()).await.unwrap();
        let fresh = run_child_phase("fresh", ipc.path()).await.unwrap();

        assert_ne!(first["pid"], std::process::id());
        assert_ne!(fresh["pid"], std::process::id());
        assert_ne!(first["pid"], fresh["pid"]);
        assert_eq!(
            first["successfulTurnStatuses"],
            serde_json::json!(["completed", "completed", "completed"])
        );
        assert_eq!(first["logoutRpcSucceeded"], true);
        assert_eq!(first["postLogoutStatus"], "completed");
        assert_eq!(
            first["postLogoutErrorCode"],
            "private_skill_authorization_unavailable"
        );
        assert_eq!(first["parentPackage"], "private/parent");
        assert_eq!(
            first["dependencies"],
            serde_json::json!(["private/child-a", "private/child-b"])
        );
        assert_eq!(first["keyRequests"], serde_json::json!([1, 1, 1]));
        assert_eq!(first["packageFills"], 3);
        assert_eq!(first["packageEntriesAfterLogout"], 0);
        assert_eq!(
            fresh["successfulTurnStatuses"],
            serde_json::json!(["completed"])
        );
        assert_eq!(fresh["keyRequests"], serde_json::json!([1, 1, 1]));
        assert_eq!(fresh["packageFills"], 3);
    });
}

#[test]
#[ignore = "spawned in an isolated OS process by the parent Task 7 test"]
fn private_skill_session_child() {
    assert_eq!(
        std::env::var(CHILD_MODE_ENV).as_deref(),
        Ok(CHILD_MODE_VALUE),
        "private Skill session child must only run through its parent harness"
    );
    let phase = std::env::var(CHILD_PHASE_ENV).expect("child phase");
    let result_path = std::env::var_os(CHILD_RESULT_ENV).expect("child result path");
    let result = run_on_large_stack(move || async move {
        match phase.as_str() {
            "session" => run_session_phase().await,
            "fresh" => run_fresh_phase().await,
            _ => panic!("unsupported private Skill session child phase `{phase}`"),
        }
    });
    let encoded = serde_json::to_vec(&result).expect("encode bounded child result");
    assert!(encoded.len() <= MAX_RESULT_BYTES as usize);
    fs::write(result_path, encoded).expect("write child result");
}

async fn run_child_phase(phase: &str, ipc: &Path) -> anyhow::Result<Value> {
    if !matches!(phase, "session" | "fresh") {
        anyhow::bail!("unsupported child phase `{phase}`");
    }
    // The parent owns every child temporary path, including home/materializer
    // roots whose destructors cannot run when the child is killed.
    let phase_root = tempfile::tempdir()?;
    let result_path = ipc.join(format!("{phase}.json"));
    let mut child = Command::new(std::env::current_exe()?)
        .arg("--ignored")
        .arg("--exact")
        .arg("private_skill_session_child")
        .arg("--nocapture")
        .env(CHILD_MODE_ENV, CHILD_MODE_VALUE)
        .env(CHILD_PHASE_ENV, phase)
        .env(CHILD_RESULT_ENV, &result_path)
        .env("TMPDIR", phase_root.path())
        .env("TMP", phase_root.path())
        .env("TEMP", phase_root.path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let stdout = diagnostic_reader(child.stdout.take().expect("piped child stdout"));
    let stderr = diagnostic_reader(child.stderr.take().expect("piped child stderr"));

    let status = match tokio::time::timeout(CHILD_TIMEOUT, child.wait()).await {
        Ok(status) => status?,
        Err(_) => {
            child.kill().await?;
            let status = child.wait().await?;
            let (stdout, stderr) = tokio::join!(stdout, stderr);
            anyhow::bail!(
                "private Skill `{phase}` child timed out and was reaped with {status}; stdout: {}; stderr: {}",
                diagnostic_text(stdout),
                diagnostic_text(stderr)
            );
        }
    };
    let (stdout, stderr) = tokio::join!(stdout, stderr);
    if !status.success() {
        anyhow::bail!(
            "private Skill `{phase}` child exited with {status}; stdout: {}; stderr: {}",
            diagnostic_text(stdout),
            diagnostic_text(stderr)
        );
    }
    let metadata = fs::metadata(&result_path)?;
    if metadata.len() > MAX_RESULT_BYTES {
        anyhow::bail!("private Skill `{phase}` child result exceeds the size bound");
    }
    Ok(serde_json::from_slice(&fs::read(result_path)?)?)
}

fn diagnostic_reader(
    mut reader: impl tokio::io::AsyncRead + Unpin + Send + 'static,
) -> JoinHandle<Vec<u8>> {
    tokio::spawn(async move {
        let mut bytes = Vec::new();
        let mut buffer = [0_u8; 4096];
        loop {
            match reader.read(&mut buffer).await {
                Ok(0) => break,
                Ok(read) => {
                    let remaining = MAX_CHILD_DIAGNOSTIC_BYTES as usize - bytes.len();
                    bytes.extend_from_slice(&buffer[..read.min(remaining)]);
                }
                Err(error) => {
                    let message = format!("\ndiagnostic read failed: {error}");
                    let remaining = MAX_CHILD_DIAGNOSTIC_BYTES as usize - bytes.len();
                    bytes.extend_from_slice(&message.as_bytes()[..message.len().min(remaining)]);
                    break;
                }
            }
        }
        bytes
    })
}

fn diagnostic_text(result: Result<Vec<u8>, tokio::task::JoinError>) -> String {
    match result {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(error) => format!("diagnostic reader failed: {error}"),
    }
}

async fn run_session_phase() -> Value {
    let runtime = test_product_runtime_with_private_skill_session_fixture();
    runtime.queue_private_skill_list_and_reads(&["parent"]);
    runtime.queue_private_skill_reads(&["child-a"]);
    runtime.queue_private_skill_reads(&["parent", "child-b"]);
    runtime.queue_private_skill_reads(&["parent"]);
    let mut app = TestAppServer::start(&runtime).await.unwrap();
    let thread_a = app.start_thread().await.unwrap();
    let turn_a = app.start_turn_and_wait(&thread_a, "turn-a").await.unwrap();
    let turn_b = app.start_turn_and_wait(&thread_a, "turn-b").await.unwrap();
    let thread_b = app.start_thread().await.unwrap();
    let turn_c = app.start_turn_and_wait(&thread_b, "turn-c").await.unwrap();
    for turn in [&turn_a, &turn_b, &turn_c] {
        assert_eq!(turn.turn.status, TurnStatus::Completed);
    }

    let requests = recorded_provider_requests(&runtime);
    let listed: Value =
        serde_json::from_str(tool_result(&requests[1], "call_private_skills_list")).unwrap();
    let parent = listed["skills"]
        .as_array()
        .unwrap()
        .iter()
        .find(|skill| skill["name"] == "parent")
        .unwrap();
    for (request, call_id, marker) in [
        (
            &requests[2],
            "call_private_skill_read_parent",
            "PARENT_BODY",
        ),
        (
            &requests[4],
            "call_private_skill_read_child_a",
            "CHILD_A_BODY",
        ),
        (
            &requests[6],
            "call_private_skill_read_parent",
            "PARENT_BODY",
        ),
        (
            &requests[7],
            "call_private_skill_read_child_b",
            "CHILD_B_BODY",
        ),
    ] {
        assert!(tool_result(request, call_id).contains(marker));
    }
    let dependencies = parent["dependencies"]
        .as_array()
        .unwrap()
        .iter()
        .map(|dependency| dependency["package"].clone())
        .collect::<Vec<_>>();
    let parent_package = parent["package"].clone();
    let key_requests = key_requests(&runtime);
    let package_fills = runtime.private_skill_provider.cache_stats().package_fills;

    app.rpc(catalyst_app_server_protocol::ACCOUNT_LOGOUT_METHOD, None)
        .await
        .expect("logout RPC succeeds before testing fail-closed reads");
    let post_logout = app
        .start_turn_and_wait(&thread_b, "after logout")
        .await
        .unwrap();
    assert_eq!(post_logout.turn.status, TurnStatus::Completed);
    let direct_error = runtime
        .private_skill_provider
        .read(SkillReadRequest {
            _lifetime: std::marker::PhantomData,
            authority: SkillAuthority::new(
                SkillSourceKind::Custom("catalyst-private".to_string()),
                "catalyst-private",
            ),
            package: SkillPackageId("private/parent".to_string()),
            resource: SkillResourceId::new("skill://catalyst-private/parent/SKILL.md"),
            resolved_executor_roots: Vec::new(),
            sandbox: None,
            host_snapshot: None,
            mcp_resources: None,
        })
        .await
        .unwrap_err();
    let error_code = direct_error
        .code
        .expect("failed logout read has an exact provider code");
    assert_eq!(error_code, "private_skill_authorization_unavailable");
    assert_eq!(runtime.private_skill_key_requests_for("parent"), 1);
    let package_entries_after_logout = runtime.private_skill_provider.cache_stats().package_entries;
    app.shutdown().await.unwrap();

    serde_json::json!({
        "pid": std::process::id(),
        "successfulTurnStatuses": ["completed", "completed", "completed"],
        "logoutRpcSucceeded": true,
        "postLogoutStatus": "completed",
        "postLogoutErrorCode": error_code,
        "parentPackage": parent_package,
        "dependencies": dependencies,
        "keyRequests": key_requests,
        "packageFills": package_fills,
        "packageEntriesAfterLogout": package_entries_after_logout,
    })
}

async fn run_fresh_phase() -> Value {
    let runtime = test_product_runtime_with_private_skill_session_fixture();
    runtime.queue_private_skill_list_and_reads(&["parent", "child-a", "child-b"]);
    let mut app = TestAppServer::start(&runtime).await.unwrap();
    let thread = app.start_thread().await.unwrap();
    let turn = app
        .start_turn_and_wait(&thread, "fresh process")
        .await
        .unwrap();
    assert_eq!(turn.turn.status, TurnStatus::Completed);
    let result = serde_json::json!({
        "pid": std::process::id(),
        "successfulTurnStatuses": ["completed"],
        "keyRequests": key_requests(&runtime),
        "packageFills": runtime.private_skill_provider.cache_stats().package_fills,
    });
    app.shutdown().await.unwrap();
    result
}

fn key_requests(runtime: &TestProductRuntime) -> [usize; 3] {
    [
        runtime.private_skill_key_requests_for("parent"),
        runtime.private_skill_key_requests_for("child-a"),
        runtime.private_skill_key_requests_for("child-b"),
    ]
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

fn run_on_large_stack<F, Fut, Output>(test: F) -> Output
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: Future<Output = Output> + 'static,
    Output: Send + 'static,
{
    std::thread::Builder::new()
        .name("catalyst-private-skill-session".to_string())
        .stack_size(16 * 1024 * 1024)
        .spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(test())
        })
        .unwrap()
        .join()
        .unwrap()
}

struct TestAppServer {
    _home: tempfile::TempDir,
    client: Option<RemoteAppServerClient>,
    server: Option<JoinHandle<anyhow::Result<()>>>,
    next_request_id: i64,
}

struct TurnOutcome {
    turn: Turn,
}

impl TestAppServer {
    async fn start(runtime: &TestProductRuntime) -> anyhow::Result<Self> {
        let home = tempfile::tempdir()?;
        let socket = home.path().join("app-server.sock");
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
        let server =
            tokio::spawn(
                async move { run_app_server_serve(serve, arg0_paths, true, overrides).await },
            );
        let mut app = Self {
            _home: home,
            client: None,
            server: Some(server),
            next_request_id: 2,
        };
        wait_for_socket(&socket, app.server.as_mut().expect("server started")).await?;
        let client = RemoteAppServerClient::connect(RemoteAppServerConnectArgs {
            endpoint: RemoteAppServerEndpoint::UnixSocket {
                socket_path: socket.try_into()?,
            },
            client_name: "catalyst_private_skill_session_test".to_string(),
            client_version: "0.1.0".to_string(),
            experimental_api: true,
            mcp_server_openai_form_elicitation: false,
            opt_out_notification_methods: Vec::new(),
            channel_capacity: 256,
        })
        .await?;
        drop(env);
        drop(home_lock);
        app.client = Some(client);
        Ok(app)
    }

    async fn start_thread(&mut self) -> anyhow::Result<String> {
        let request_id = self.request_id();
        let response: ThreadStartResponse = self
            .client()
            .request_typed(ClientRequest::ThreadStart {
                request_id,
                params: ThreadStartParams {
                    model: Some("deepseek/deepseek-v4-pro".to_string()),
                    model_provider: Some("catalyst".to_string()),
                    cwd: Some(self._home.path().display().to_string()),
                    ephemeral: Some(true),
                    ..ThreadStartParams::default()
                },
            })
            .await?;
        Ok(response.thread.id)
    }

    async fn start_turn_and_wait(
        &mut self,
        thread_id: &str,
        text: &str,
    ) -> anyhow::Result<TurnOutcome> {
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
                    ..TurnStartParams::default()
                },
            })
            .await?;
        loop {
            let event = tokio::time::timeout(EVENT_TIMEOUT, self.client_mut().next_event())
                .await?
                .ok_or_else(|| anyhow::anyhow!("app server event stream disconnected"))?;
            match event {
                AppServerEvent::ServerNotification(notification) => match notification.as_ref() {
                    ServerNotification::TurnCompleted(done) if done.thread_id == thread_id => {
                        return Ok(TurnOutcome {
                            turn: done.turn.clone(),
                        });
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

    async fn rpc(&mut self, method: &str, params: Option<Value>) -> anyhow::Result<Value> {
        let request_id = self.request_id();
        self.client()
            .request_handle()
            .request_json_rpc(JSONRPCRequest {
                id: request_id,
                method: method.to_string(),
                params,
                trace: None,
            })
            .await?
            .map_err(|error| anyhow::anyhow!("Catalyst RPC failed: {error:?}"))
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
        self.client.as_ref().unwrap()
    }

    fn client_mut(&mut self) -> &mut RemoteAppServerClient {
        self.client.as_mut().unwrap()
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
    tokio::time::timeout(EVENT_TIMEOUT, async {
        loop {
            if socket.exists() {
                return Ok(());
            }
            if server.is_finished() {
                let result = server.await?;
                return result.and_then(|()| {
                    Err(anyhow::anyhow!(
                        "app server stopped before creating its Unix socket"
                    ))
                });
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .map_err(|_| anyhow::anyhow!("timed out waiting for Unix socket {}", socket.display()))?
}

struct EnvGuard {
    name: &'static str,
    previous: Option<OsString>,
}

impl EnvGuard {
    fn set(name: &'static str, value: &std::ffi::OsStr) -> Self {
        let previous = std::env::var_os(name);
        // SAFETY: this test serializes the process-global override.
        unsafe { std::env::set_var(name, value) };
        Self { name, previous }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        // SAFETY: the serialized section remains held until this guard is dropped.
        unsafe {
            match &self.previous {
                Some(value) => std::env::set_var(self.name, value),
                None => std::env::remove_var(self.name),
            }
        }
    }
}

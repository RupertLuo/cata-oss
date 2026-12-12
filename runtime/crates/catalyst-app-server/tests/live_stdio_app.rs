use std::collections::BTreeMap;
use std::collections::VecDeque;
use std::io::BufRead;
use std::io::BufReader;
use std::io::Write;
use std::process::Child;
use std::process::ChildStdin;
use std::process::Command;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::mpsc;
use std::thread;
use std::time::Duration;
use std::time::Instant;

use codex_app_server_protocol::ThreadResumeParams;
use codex_app_server_protocol::ThreadSettingsUpdateParams;
use codex_app_server_protocol::ThreadStartParams;
use codex_app_server_protocol::TurnStartParams;
use codex_app_server_protocol::UserInput;
use serde_json::Value;

const RESPONSE_TIMEOUT: Duration = Duration::from_secs(30);
const TURN_TIMEOUT: Duration = Duration::from_secs(180);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(10);

struct LiveServer {
    child: Child,
    stdin: Option<ChildStdin>,
    messages: mpsc::Receiver<Value>,
    pending_responses: BTreeMap<i64, Value>,
    pending_notifications: VecDeque<Value>,
    stdout_reader: Option<thread::JoinHandle<()>>,
    stderr_reader: Option<thread::JoinHandle<()>>,
    stderr: Arc<Mutex<Vec<String>>>,
}

struct TurnOutcome {
    status: String,
    item_types: Vec<String>,
    error_code: Option<String>,
    error_message: Option<String>,
}

impl LiveServer {
    fn start(home: &std::path::Path) -> Self {
        let mut command = Command::new(env!("CARGO_BIN_EXE_catalyst-app-server"));
        command
            .args([
                "--listen",
                "stdio://",
                "--disable-plugin-startup-tasks-for-tests",
            ])
            .env("CODEX_HOME", home)
            .env("CODEX_APP_SERVER_DISABLE_MANAGED_CONFIG", "1")
            .env("CATALYST_E2E_EMPTY_KEYRING", "1")
            .env("CATALYST_AUTH_BASE_URL", "http://127.0.0.1:9/")
            .env("CATALYST_LEGACY_AUTH_BASE_URL", "http://127.0.0.1:9/")
            .env(
                "CATALYST_PROVIDER_CATALOG_FILE",
                std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../example.toml"),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = command.spawn().expect("spawn live Catalyst app-server");
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr_pipe = child.stderr.take().expect("piped stderr");
        let (sender, messages) = mpsc::channel();
        let stdout_reader = thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else {
                    break;
                };
                let Ok(value) = serde_json::from_str(&line) else {
                    continue;
                };
                if sender.send(value).is_err() {
                    break;
                }
            }
        });
        let stderr = Arc::new(Mutex::new(Vec::new()));
        let stderr_sink = Arc::clone(&stderr);
        let stderr_reader = thread::spawn(move || {
            for line in BufReader::new(stderr_pipe).lines().map_while(Result::ok) {
                let mut lines = stderr_sink.lock().expect("stderr lock");
                if lines.len() == 512 {
                    lines.remove(0);
                }
                lines.push(line);
            }
        });

        Self {
            child,
            stdin: Some(stdin),
            messages,
            pending_responses: BTreeMap::new(),
            pending_notifications: VecDeque::new(),
            stdout_reader: Some(stdout_reader),
            stderr_reader: Some(stderr_reader),
            stderr,
        }
    }

    fn initialize(&mut self) {
        self.send(serde_json::json!({
            "method": "initialize",
            "id": 1,
            "params": {
                "clientInfo": {
                    "name": "catalyst_live_stdio_test",
                    "title": "Catalyst Live Stdio Test",
                    "version": "0.1.0"
                },
                "capabilities": {"experimentalApi": true}
            }
        }));
        assert!(self.response(1)["result"].is_object());
        self.send(serde_json::json!({"method": "initialized", "params": {}}));
    }

    fn send(&mut self, message: Value) {
        let stdin = self.stdin.as_mut().expect("server stdin is open");
        serde_json::to_writer(&mut *stdin, &message).expect("write JSON request");
        stdin.write_all(b"\n").expect("finish JSON request");
        stdin.flush().expect("flush JSON request");
    }

    fn response(&mut self, id: i64) -> Value {
        if let Some(response) = self.pending_responses.remove(&id) {
            return response;
        }
        loop {
            let message = self.recv(RESPONSE_TIMEOUT, "response");
            if let Some(response_id) = message.get("id").and_then(Value::as_i64) {
                if response_id == id {
                    return message;
                }
                self.pending_responses.insert(response_id, message);
            } else {
                self.pending_notifications.push_back(message);
            }
        }
    }

    fn wait_for_turn(&mut self) -> TurnOutcome {
        let deadline = Instant::now() + TURN_TIMEOUT;
        let mut item_types = Vec::new();
        loop {
            let message = if let Some(notification) = self.pending_notifications.pop_front() {
                notification
            } else {
                let remaining = deadline.saturating_duration_since(Instant::now());
                assert!(!remaining.is_zero(), "timed out waiting for turn/completed");
                self.recv(remaining, "turn notification")
            };
            if let Some(response_id) = message.get("id").and_then(Value::as_i64) {
                self.pending_responses.insert(response_id, message);
                continue;
            }
            match message.get("method").and_then(Value::as_str) {
                Some("item/completed") => {
                    if let Some(item_type) = message["params"]["item"]["type"].as_str() {
                        item_types.push(item_type.to_string());
                    }
                }
                Some("turn/completed") => {
                    let status = message["params"]["turn"]["status"]
                        .as_str()
                        .unwrap_or("missing")
                        .to_string();
                    let error_code = message["params"]["turn"]["error"]["code"]
                        .as_str()
                        .map(str::to_string);
                    let error_message = message["params"]["turn"]["error"]["message"]
                        .as_str()
                        .map(str::to_string)
                        .or_else(|| {
                            message["params"]["turn"]["error"]
                                .as_str()
                                .map(str::to_string)
                        });
                    return TurnOutcome {
                        status,
                        item_types,
                        error_code,
                        error_message,
                    };
                }
                _ => {}
            }
        }
    }

    fn recv(&mut self, timeout: Duration, expected: &str) -> Value {
        self.messages.recv_timeout(timeout).unwrap_or_else(|error| {
            let child = self.child.try_wait().ok().flatten();
            let stderr = self.stderr_text();
            panic!("timed out waiting for {expected}: {error}; child={child:?}; stderr={stderr}")
        })
    }

    fn close_stdin_and_wait(&mut self) {
        self.stdin.take();
        let deadline = Instant::now() + SHUTDOWN_TIMEOUT;
        loop {
            if self.child.try_wait().expect("query child status").is_some() {
                break;
            }
            if Instant::now() >= deadline {
                self.child.kill().expect("kill app-server after timeout");
                self.child.wait().expect("wait for killed app-server");
                panic!("app-server did not exit after stdin EOF");
            }
            thread::sleep(Duration::from_millis(50));
        }
        self.join_readers();
    }

    fn kill_and_expect_disconnect(&mut self) {
        self.stdin.take();
        self.child.kill().expect("kill app-server");
        self.child.wait().expect("wait for killed app-server");
        let deadline = Instant::now() + SHUTDOWN_TIMEOUT;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            assert!(
                !remaining.is_zero(),
                "stdout channel stayed open after kill"
            );
            match self.messages.recv_timeout(remaining) {
                Ok(_) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    panic!("stdout channel stayed open after kill")
                }
            }
        }
        self.join_readers();
    }

    fn stderr_text(&self) -> String {
        self.stderr.lock().expect("stderr lock").join("\n")
    }

    fn join_readers(&mut self) {
        if let Some(reader) = self.stdout_reader.take() {
            reader.join().expect("join stdout reader");
        }
        if let Some(reader) = self.stderr_reader.take() {
            reader.join().expect("join stderr reader");
        }
    }
}

impl Drop for LiveServer {
    fn drop(&mut self) {
        self.stdin.take();
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
        self.join_readers();
    }
}

fn require_live_credentials() -> Vec<String> {
    [
        "CATALYST_DEEPSEEK_API_KEY",
        "CATALYST_QWEN_API_KEY",
        "CATALYST_TAVILY_API_KEY",
    ]
    .into_iter()
    .map(|name| {
        std::env::var(name)
            .ok()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| panic!("set {name} before running the ignored live test"))
    })
    .collect()
}

fn params<T: serde::Serialize>(value: T) -> Value {
    serde_json::to_value(value).expect("serialize app-server params")
}

fn assert_success(response: &Value) {
    assert!(
        response.get("result").is_some(),
        "request failed: {response}",
    );
}

#[test]
fn stdio_client_detects_exit_and_can_restart() {
    let home = tempfile::tempdir().expect("temporary CODEX_HOME");
    let mut first = LiveServer::start(home.path());
    first.initialize();
    first.send(serde_json::json!({
        "method": "catalyst/runtime/read",
        "id": 2,
        "params": {}
    }));
    let runtime = first.response(2);
    assert_success(&runtime);
    assert_eq!(
        runtime["result"]["capabilities"]["privateSkills"],
        serde_json::json!({ "status": "authorizationUnavailable" })
    );
    let stderr = first.stderr_text();
    assert!(stderr.contains("PRIVATE_SKILL_AUTHORIZATION_UNAVAILABLE"));
    assert!(!stderr.contains("Sign in and restart"));
    first.kill_and_expect_disconnect();

    let mut restarted = LiveServer::start(home.path());
    restarted.initialize();
    restarted.send(serde_json::json!({
        "method": "catalyst/runtime/read",
        "id": 2,
        "params": {}
    }));
    let runtime = restarted.response(2);
    assert_success(&runtime);
    assert_eq!(
        runtime["result"]["capabilities"]["privateSkills"],
        serde_json::json!({ "status": "authorizationUnavailable" })
    );
    restarted.close_stdin_and_wait();
}

#[test]
#[ignore = "requires explicitly authorized Qwen, DeepSeek, and Tavily live credentials"]
fn live_stdio_conversation_switch_search_and_resume() {
    let secrets = require_live_credentials();
    let home = tempfile::tempdir().expect("temporary live CODEX_HOME");
    let workspace = tempfile::tempdir().expect("temporary live workspace");
    let mut server = LiveServer::start(home.path());
    server.initialize();

    for (id, method) in [
        (10, "catalyst/runtime/read"),
        (11, "catalyst/provider/list"),
        (12, "catalyst/credential/list"),
        (13, "model/list"),
    ] {
        server.send(serde_json::json!({"method": method, "id": id, "params": {}}));
    }
    let models = server.response(13);
    let credentials = server.response(12);
    let runtime = server.response(10);
    let providers = server.response(11);
    for response in [&models, &credentials, &runtime, &providers] {
        assert_success(response);
        let encoded = response.to_string();
        assert!(
            secrets.iter().all(|secret| !encoded.contains(secret)),
            "discovery response exposed a credential"
        );
    }
    assert_eq!(runtime["result"]["product"], "Catalyst");
    assert!(models["result"]["data"].as_array().is_some_and(|models| {
        models
            .iter()
            .any(|model| model["model"] == "deepseek/deepseek-v4-pro")
    }));

    server.send(serde_json::json!({
        "method": "thread/start",
        "id": 20,
        "params": params(ThreadStartParams {
            model: Some("deepseek/deepseek-v4-pro".to_string()),
            model_provider: Some("catalyst".to_string()),
            cwd: Some(workspace.path().display().to_string()),
            ephemeral: Some(false),
            ..ThreadStartParams::default()
        })
    }));
    let started = server.response(20);
    assert_success(&started);
    let thread_id = started["result"]["thread"]["id"]
        .as_str()
        .expect("thread/start returns an id")
        .to_string();

    start_turn(
        &mut server,
        21,
        &thread_id,
        "Reply with exactly APP_SERVER_DEEPSEEK_OK.",
    );
    let deepseek = server.wait_for_turn();
    assert_eq!(
        deepseek.status, "completed",
        "DeepSeek turn error code: {:?}",
        deepseek.error_code
    );
    assert!(
        deepseek
            .item_types
            .iter()
            .any(|item| item == "agentMessage")
    );

    server.send(serde_json::json!({
        "method": "thread/settings/update",
        "id": 22,
        "params": params(ThreadSettingsUpdateParams {
            thread_id: thread_id.clone(),
            model: Some("qwen/qwen3.8-max".to_string()),
            ..ThreadSettingsUpdateParams::default()
        })
    }));
    assert_success(&server.response(22));
    start_turn(
        &mut server,
        23,
        &thread_id,
        "Reply with exactly APP_SERVER_QWEN_OK.",
    );
    let qwen = server.wait_for_turn();
    assert_eq!(
        qwen.status, "completed",
        "Qwen turn error code: {:?}; message: {:?}; item types: {:?}",
        qwen.error_code, qwen.error_message, qwen.item_types
    );
    assert!(qwen.item_types.iter().any(|item| item == "agentMessage"));

    server.send(serde_json::json!({
        "method": "thread/settings/update",
        "id": 24,
        "params": params(ThreadSettingsUpdateParams {
            thread_id: thread_id.clone(),
            model: Some("deepseek/deepseek-flash".to_string()),
            ..ThreadSettingsUpdateParams::default()
        })
    }));
    assert_success(&server.response(24));
    start_turn(
        &mut server,
        25,
        &thread_id,
        "Use catalyst_web.run once to search for the official IANA example domain, then answer with one source URL.",
    );
    let search = server.wait_for_turn();
    assert_eq!(
        search.status, "completed",
        "search turn error code: {:?}",
        search.error_code
    );
    assert!(search.item_types.iter().any(|item| item == "webSearch"));
    assert!(search.item_types.iter().any(|item| item == "agentMessage"));

    server.close_stdin_and_wait();
    let first_stderr = server.stderr_text();
    assert!(
        secrets.iter().all(|secret| !first_stderr.contains(secret)),
        "app-server stderr exposed a credential"
    );

    let mut resumed = LiveServer::start(home.path());
    resumed.initialize();
    resumed.send(serde_json::json!({
        "method": "thread/resume",
        "id": 30,
        "params": params(ThreadResumeParams {
            thread_id: thread_id.clone(),
            ..ThreadResumeParams::default()
        })
    }));
    let response = resumed.response(30);
    assert_success(&response);
    assert_eq!(response["result"]["thread"]["id"], thread_id);
    resumed.close_stdin_and_wait();
    let resumed_stderr = resumed.stderr_text();
    assert!(
        secrets
            .iter()
            .all(|secret| !resumed_stderr.contains(secret)),
        "resumed app-server stderr exposed a credential"
    );
}

fn start_turn(server: &mut LiveServer, id: i64, thread_id: &str, text: &str) {
    server.send(serde_json::json!({
        "method": "turn/start",
        "id": id,
        "params": params(TurnStartParams {
            thread_id: thread_id.to_string(),
            input: vec![UserInput::Text {
                text: text.to_string(),
                text_elements: Vec::new(),
            }],
            ..TurnStartParams::default()
        })
    }));
    assert_success(&server.response(id));
}

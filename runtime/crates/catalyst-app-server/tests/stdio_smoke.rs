use std::collections::BTreeMap;
use std::io::BufRead;
use std::io::BufReader;
use std::io::Write;
use std::process::Child;
use std::process::ChildStdin;
use std::process::Command;
use std::process::Stdio;
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use serde_json::Value;

const RESPONSE_TIMEOUT: Duration = Duration::from_secs(30);

struct SpawnedServer {
    _home: tempfile::TempDir,
    child: Child,
    stdin: ChildStdin,
    responses: mpsc::Receiver<Value>,
    pending: BTreeMap<i64, Value>,
    reader: Option<thread::JoinHandle<()>>,
}

impl SpawnedServer {
    fn start() -> Self {
        let home = tempfile::tempdir().expect("temporary CODEX_HOME");
        let mut command = Command::new(env!("CARGO_BIN_EXE_catalyst-app-server"));
        command
            .args([
                "--listen",
                "stdio://",
                "--disable-plugin-startup-tasks-for-tests",
            ])
            .env("CODEX_HOME", home.path())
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
            .stderr(Stdio::null());
        for environment in [
            "CATALYST_GLM_API_KEY",
            "CATALYST_MINIMAX_API_KEY",
            "CATALYST_DEEPSEEK_API_KEY",
            "CATALYST_QWEN_API_KEY",
            "CATALYST_OPENAI_API_KEY",
            "CATALYST_AICOMING_API_KEY",
            "CATALYST_TAVILY_API_KEY",
        ] {
            command.env(environment, "test-credential");
        }
        let mut child = command.spawn().expect("spawn Catalyst app server");
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let (sender, responses) = mpsc::channel();
        let reader = thread::spawn(move || {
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
        Self {
            _home: home,
            child,
            stdin,
            responses,
            pending: BTreeMap::new(),
            reader: Some(reader),
        }
    }

    fn send(&mut self, message: Value) {
        serde_json::to_writer(&mut self.stdin, &message).expect("write JSON request");
        self.stdin.write_all(b"\n").expect("finish JSON request");
        self.stdin.flush().expect("flush JSON request");
    }

    fn response(&mut self, id: i64) -> Value {
        if let Some(response) = self.pending.remove(&id) {
            return response;
        }
        loop {
            let response = self
                .responses
                .recv_timeout(RESPONSE_TIMEOUT)
                .unwrap_or_else(|error| {
                    let status = self.child.try_wait().ok().flatten();
                    panic!("timed out waiting for response {id}: {error}; child={status:?}")
                });
            let response_id = response.get("id").and_then(Value::as_i64);
            if response_id == Some(id) {
                return response;
            }
            if let Some(response_id) = response_id {
                self.pending.insert(response_id, response);
            }
        }
    }

    fn terminate(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}

impl Drop for SpawnedServer {
    fn drop(&mut self) {
        self.terminate();
    }
}

#[test]
fn startup_requires_a_provider_catalog_file() {
    let home = tempfile::tempdir().expect("temporary CODEX_HOME");
    let output = Command::new(env!("CARGO_BIN_EXE_catalyst-app-server"))
        .args([
            "--listen",
            "stdio://",
            "--disable-plugin-startup-tasks-for-tests",
        ])
        .env("CODEX_HOME", home.path())
        .env("CODEX_APP_SERVER_DISABLE_MANAGED_CONFIG", "1")
        .env("CATALYST_E2E_EMPTY_KEYRING", "1")
        .env_remove("CATALYST_PROVIDER_CATALOG_FILE")
        .output()
        .expect("start Catalyst app server without a provider catalog");

    assert!(!output.status.success());
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("CATALYST_REGISTRY_INVALID"),
        "unexpected stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn native_and_catalyst_methods_share_the_stdio_server() {
    let mut server = SpawnedServer::start();
    server.send(serde_json::json!({
        "method": "initialize",
        "id": 1,
        "params": {
            "clientInfo": {
                "name": "catalyst_test",
                "title": "Catalyst Test",
                "version": "0.1.0"
            },
            "capabilities": {"experimentalApi": true}
        }
    }));
    assert!(server.response(1).get("result").is_some());
    server.send(serde_json::json!({"method": "initialized", "params": {}}));
    server.send(serde_json::json!({"method": "catalyst/runtime/read", "id": 2}));
    server.send(serde_json::json!({"method": "catalyst/provider/list", "id": 3}));
    server.send(serde_json::json!({"method": "model/list", "id": 4, "params": {}}));
    server.send(serde_json::json!({"method": "catalyst/skills/thread/defaults/read", "id": 5, "params": {"threadId": "smoke-thread"}}));
    server.send(serde_json::json!({"method": "catalyst/artifact/list", "id": 6}));

    let runtime = server.response(2);
    let providers = server.response(3);
    let models = server.response(4);
    let selection = server.response(5);
    let artifacts = server.response(6);

    assert_eq!(runtime["result"]["product"], "Catalyst");
    assert!(
        !providers["result"]["modelProviders"]
            .as_array()
            .unwrap()
            .iter()
            .any(|provider| provider["id"] == "aicoming")
    );
    assert!(
        !models["result"]["data"]
            .as_array()
            .unwrap()
            .iter()
            .any(|model| model["model"] == "aicoming/gpt-5.6-sol")
    );
    assert!(
        providers["result"]["modelProviders"]
            .as_array()
            .unwrap()
            .iter()
            .any(|provider| provider["id"] == "deepseek")
    );
    assert!(
        providers["result"]["searchServices"]
            .as_array()
            .unwrap()
            .iter()
            .any(|service| service["id"] == "tavily")
    );
    assert!(
        models["result"]["data"]
            .as_array()
            .unwrap()
            .iter()
            .any(|model| model["model"] == "qwen/qwen3.8-max")
    );
    assert!(
        models["result"]["data"]
            .as_array()
            .unwrap()
            .iter()
            .all(|model| {
                !matches!(
                    model["model"].as_str(),
                    Some("kimi/kimi-k3" | "siliconflow/kimi-k2.7-code" | "siliconflow/glm-5.2")
                )
            })
    );
    assert_eq!(selection["result"]["skills"], serde_json::json!([]));
    assert_eq!(selection["result"]["revision"], 0);
    assert!(!selection.to_string().contains("ciphertext"));
    assert_eq!(artifacts["result"]["artifacts"], serde_json::json!([]));
}

#[test]
fn private_method_requires_initialize() {
    let mut server = SpawnedServer::start();

    server.send(serde_json::json!({
        "method": "catalyst/runtime/read",
        "id": 99
    }));

    assert_eq!(server.response(99)["error"]["message"], "Not initialized");
}

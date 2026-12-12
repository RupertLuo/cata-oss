use std::io::BufRead;
use std::io::BufReader;
use std::io::Write;
use std::process::Child;
use std::process::ChildStdin;
use std::process::ChildStdout;
use std::process::Command;
use std::process::Stdio;
use std::sync::Mutex;

use serde::Serialize;
use serde_json::Value;

pub struct NodeFixture {
    base_url: url::Url,
    process: Mutex<FixtureProcess>,
}

impl NodeFixture {
    pub fn start() -> Self {
        let repo_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(std::path::Path::parent)
            .expect("repository root")
            .to_path_buf();
        let script =
            repo_root.join("services/catalyst-skill-auth/tests/fixtures/rust-client-server.mjs");
        let node = std::env::var_os("NODE").unwrap_or_else(|| "node".into());
        let mut child = Command::new(node)
            .arg(script)
            .current_dir(repo_root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("start Node Skill Auth fixture");
        let stdin = child.stdin.take().expect("capture Node fixture stdin");
        let stdout = child.stdout.take().expect("capture Node fixture stdout");
        let mut process = FixtureProcess {
            child,
            stdin: Some(stdin),
            stdout: BufReader::new(stdout),
        };
        let ready = process.read_response();
        assert_eq!(ready["ok"], true, "Node fixture failed to start");
        let base_url =
            url::Url::parse(ready["base_url"].as_str().expect("Node fixture base URL")).unwrap();
        Self {
            base_url,
            process: Mutex::new(process),
        }
    }

    pub fn base_url(&self) -> url::Url {
        self.base_url.clone()
    }

    /// A client for talking to this fixture.
    ///
    /// The fixture listens on an ephemeral loopback port, and `reqwest::Client::new()` adopts a
    /// proxy on its own — on Windows from the system proxy setting, whose loopback exclusions it
    /// does not honour. On a machine with a proxy configured that hands these requests to a hop
    /// with no route back, and the tests fail intermittently for a reason that has nothing to do
    /// with what they cover. The client Catalyst actually ships opts out of proxy adoption too, so
    /// this also keeps the fixture on the same footing as production.
    #[allow(dead_code)]
    pub fn client() -> reqwest::Client {
        reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("a client with no proxy always builds")
    }

    #[allow(dead_code)]
    pub fn invitation(&self) -> String {
        let response = self.request(serde_json::json!({ "command": "invite" }));
        response["code"]
            .as_str()
            .expect("Node fixture invitation code")
            .to_string()
    }

    #[allow(dead_code)]
    pub fn publish<T: Serialize>(&self, keys: &[T]) {
        let response = self.request(serde_json::json!({
            "command": "publish",
            "keys": keys,
        }));
        assert_eq!(response["ok"], true, "Node fixture release publish failed");
    }

    #[allow(dead_code)]
    pub fn revoke_capability(&self, user_id: &str, capability: &str) {
        let response = self.request(serde_json::json!({
            "command": "revoke_capability",
            "user_id": user_id,
            "capability": capability,
        }));
        assert_eq!(
            response["ok"], true,
            "Node fixture capability revoke failed"
        );
    }

    fn request<T: Serialize>(&self, request: T) -> Value {
        let mut process = self.process.lock().unwrap();
        process.write_request(request);
        let response = process.read_response();
        assert_eq!(response["ok"], true, "Node fixture command failed");
        response
    }
}

impl Drop for NodeFixture {
    fn drop(&mut self) {
        let Ok(mut process) = self.process.lock() else {
            return;
        };
        process.write_request(serde_json::json!({ "command": "shutdown" }));
        let _ = process.read_response();
        process.stdin.take();
        let _ = process.child.wait();
    }
}

struct FixtureProcess {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
}

impl FixtureProcess {
    fn write_request<T: Serialize>(&mut self, request: T) {
        let stdin = self.stdin.as_mut().expect("Node fixture stdin is open");
        serde_json::to_writer(&mut *stdin, &request).unwrap();
        stdin.write_all(b"\n").unwrap();
        stdin.flush().unwrap();
    }

    fn read_response(&mut self) -> Value {
        let mut line = String::new();
        let read = self.stdout.read_line(&mut line).unwrap();
        assert_ne!(read, 0, "Node fixture exited before responding");
        serde_json::from_str(&line).unwrap()
    }
}

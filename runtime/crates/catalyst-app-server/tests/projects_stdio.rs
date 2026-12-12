use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};

struct Server {
    _home: Option<tempfile::TempDir>,
    child: Child,
    stdin: ChildStdin,
    responses: mpsc::Receiver<Value>,
    pending: BTreeMap<i64, Value>,
    reader: Option<thread::JoinHandle<()>>,
}

impl Server {
    fn start() -> Self {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().to_path_buf();
        Self::start_at(&path, Some(home))
    }

    fn start_in(home: &std::path::Path) -> Self {
        Self::start_at(home, None)
    }

    fn start_at(home: &std::path::Path, owned_home: Option<tempfile::TempDir>) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_catalyst-app-server"))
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
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let (sender, responses) = mpsc::channel();
        let reader = thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if let Ok(value) = serde_json::from_str(&line)
                    && sender.send(value).is_err()
                {
                    break;
                }
            }
        });
        let mut server = Self {
            _home: owned_home,
            child,
            stdin,
            responses,
            pending: BTreeMap::new(),
            reader: Some(reader),
        };
        server.send(json!({
            "method": "initialize",
            "id": 1,
            "params": {
                "clientInfo": {"name": "workspace_test", "title": "Workspace Test", "version": "0.1.0"},
                "capabilities": {"experimentalApi": true}
            }
        }));
        assert!(server.response(1).get("result").is_some());
        server.send(json!({"method": "initialized", "params": {}}));
        server
    }

    fn request(&mut self, id: i64, method: &str, params: Value) -> Value {
        self.send(json!({"id": id, "method": method, "params": params}));
        self.response(id)
    }

    fn send(&mut self, value: Value) {
        serde_json::to_writer(&mut self.stdin, &value).unwrap();
        self.stdin.write_all(b"\n").unwrap();
        self.stdin.flush().unwrap();
    }

    fn response(&mut self, id: i64) -> Value {
        if let Some(value) = self.pending.remove(&id) {
            return value;
        }
        loop {
            let value = self
                .responses
                .recv_timeout(Duration::from_secs(30))
                .unwrap_or_else(|error| panic!("response {id} timed out: {error}"));
            if value.get("id").and_then(Value::as_i64) == Some(id) {
                return value;
            }
            if let Some(other_id) = value.get("id").and_then(Value::as_i64) {
                self.pending.insert(other_id, value);
            }
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}

#[test]
fn workspace_methods_are_typed_idempotent_and_revision_safe() {
    let project_root = tempfile::tempdir().unwrap();
    let second_root = tempfile::tempdir().unwrap();
    std::fs::write(project_root.path().join("context.txt"), "context").unwrap();
    let mut server = Server::start();

    let opened = server.request(
        2,
        "catalyst/project/open",
        json!({
            "id": "project-a",
            "name": "Project A",
            "root": project_root.path(),
            "clientRequestId": "open-request"
        }),
    );
    assert_eq!(opened["result"]["project"]["id"], "project-a");
    assert_eq!(opened["result"]["eventSequence"], 1);
    let files = server.request(
        21,
        "catalyst/file/list",
        json!({"projectId": "project-a", "relativeDirectory": "", "offset": 0, "limit": 20}),
    );
    assert_eq!(files["result"]["entries"][0]["relativePath"], "context.txt");
    assert_eq!(files["result"]["entries"][0]["kind"], "file");
    assert_eq!(files["result"]["newEntries"], json!([]));
    std::fs::write(project_root.path().join("new.md"), "new context").unwrap();
    let refreshed_files = server.request(
        211,
        "catalyst/file/list",
        json!({"projectId": "project-a", "relativeDirectory": "", "offset": 0, "limit": 20}),
    );
    assert_eq!(refreshed_files["result"]["newEntries"], json!(["new.md"]));
    let deleted = server.request(
        2101,
        "catalyst/file/delete",
        json!({"projectId": "project-a", "relativePath": "new.md"}),
    );
    assert_eq!(deleted["result"]["deleted"], true);
    assert!(!project_root.path().join("new.md").exists());
    let replayed_delete = server.request(
        2102,
        "catalyst/file/delete",
        json!({"projectId": "project-a", "relativePath": "new.md"}),
    );
    assert_eq!(replayed_delete["result"]["deleted"], false);
    std::fs::write(project_root.path().join("watched.md"), "watched context").unwrap();
    let mut invalidation = Value::Null;
    for attempt in 0..20 {
        invalidation = server.request(
            212 + attempt,
            "catalyst/file/invalidation/read",
            json!({"projectId": "project-a"}),
        );
        if invalidation["result"]["changedPaths"]
            .as_array()
            .is_some_and(|paths| paths.iter().any(|path| path == "watched.md"))
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(
        invalidation["result"]["changedPaths"]
            .as_array()
            .is_some_and(|paths| paths.iter().any(|path| path == "watched.md")),
        "{invalidation}"
    );
    let replay = server.request(
        3,
        "catalyst/project/open",
        json!({
            "id": "project-b",
            "name": "Project B",
            "root": second_root.path(),
            "clientRequestId": "open-request"
        }),
    );
    assert_eq!(replay["result"]["project"]["id"], "project-a");
    assert!(
        replay["result"]["eventSequence"].as_u64().unwrap()
            > opened["result"]["eventSequence"].as_u64().unwrap()
    );

    let task = server.request(
        4,
        "catalyst/task/create",
        json!({
            "id": "task-a",
            "projectId": "project-a",
            "title": "Task A",
            "clientRequestId": "task-request"
        }),
    );
    assert_eq!(task["result"]["task"]["id"], "task-a");
    let listed_tasks = server.request(40, "catalyst/task/list", json!({"projectId": "project-a"}));
    assert_eq!(listed_tasks["result"]["tasks"][0]["id"], "task-a");
    let renamed_task = server.request(
        401,
        "catalyst/task/rename",
        json!({"taskId": "task-a", "title": "Renamed Task"}),
    );
    assert_eq!(renamed_task["result"]["task"]["title"], "Renamed Task");
    server.request(
        41,
        "catalyst/task/create",
        json!({
            "id": "task-b",
            "projectId": "project-a",
            "parentTaskId": "task-a",
            "title": "Task B",
            "clientRequestId": "task-b-request"
        }),
    );
    let moved_task = server.request(
        42,
        "catalyst/task/move",
        json!({"taskId": "task-b", "parentTaskId": null}),
    );
    assert_eq!(moved_task["result"]["task"]["parentTaskId"], Value::Null);
    let archived_task = server.request(
        43,
        "catalyst/task/archive",
        json!({"taskId": "task-b", "strategy": null}),
    );
    assert_eq!(archived_task["result"]["taskId"], "task-b");

    let placement = server.request(
        5,
        "catalyst/placement/move",
        json!({
            "threadId": "thread-a",
            "target": {"type": "task", "projectId": "project-a", "taskId": "task-a"},
            "expectedRevision": 0
        }),
    );
    assert_eq!(
        placement["result"]["placement"]["revision"], 1,
        "{placement}"
    );
    assert!(placement["result"]["eventSequence"].as_u64().unwrap() > 1);

    let conflict = server.request(
        6,
        "catalyst/placement/move",
        json!({
            "threadId": "thread-a",
            "target": {"type": "temporary"},
            "expectedRevision": 0
        }),
    );
    assert_eq!(conflict["error"]["data"]["code"], "revision_conflict");
    assert_eq!(conflict["error"]["data"]["current"]["revision"], 1);
    let placement_snapshot = server.request(
        61,
        "catalyst/placement/read",
        json!({"threadId": "thread-a"}),
    );
    assert_eq!(placement_snapshot["result"]["placement"]["revision"], 1);
    assert_eq!(
        placement_snapshot["result"]["placement"]["target"]["type"],
        "task"
    );
    let listed = server.request(7, "catalyst/project/list", json!({}));
    assert_eq!(listed["result"]["projects"].as_array().unwrap().len(), 1);

    let temporary = server.request(
        8,
        "catalyst/placement/move",
        json!({
            "threadId": "thread-a",
            "target": {"type": "temporary"},
            "expectedRevision": 1
        }),
    );
    assert_eq!(temporary["result"]["placement"]["revision"], 2);
    let removed = server.request(
        9,
        "catalyst/project/remove",
        json!({"projectId": "project-a", "clientRequestId": "remove-project"}),
    );
    assert_eq!(removed["result"]["projectId"], "project-a");
    let empty = server.request(10, "catalyst/project/list", json!({}));
    assert!(empty["result"]["projects"].as_array().unwrap().is_empty());
}

#[test]
fn placement_list_projects_requested_threads_and_rejects_invalid_sets() {
    let project_root = tempfile::tempdir().unwrap();
    let mut server = Server::start();
    let opened = server.request(
        2,
        "catalyst/project/open",
        json!({
            "id": "project-a",
            "name": "Project A",
            "root": project_root.path(),
            "clientRequestId": "open-placement-list-project"
        }),
    );
    assert_eq!(opened["result"]["project"]["id"], "project-a");
    let moved = server.request(
        3,
        "catalyst/placement/move",
        json!({
            "threadId": "thread-a",
            "target": {"type": "projectRoot", "projectId": "project-a"},
            "expectedRevision": 0
        }),
    );
    assert_eq!(
        moved["result"]["placement"]["target"]["type"],
        "projectRoot"
    );

    let listed = server.request(
        4,
        "catalyst/placement/list",
        json!({"threadIds": ["thread-b", "thread-a"]}),
    );
    assert_eq!(listed["result"]["placements"][0]["threadId"], "thread-b");
    assert_eq!(
        listed["result"]["placements"][0]["target"]["type"],
        "temporary"
    );
    assert_eq!(listed["result"]["placements"][1]["threadId"], "thread-a");
    assert_eq!(
        listed["result"]["placements"][1]["target"]["type"],
        "projectRoot"
    );

    let duplicate = server.request(
        5,
        "catalyst/placement/list",
        json!({"threadIds": ["thread-a", "thread-a"]}),
    );
    assert_eq!(
        duplicate["error"]["data"]["code"],
        "invalid_workspace_params"
    );

    let too_many = (0..=2_000)
        .map(|index| format!("thread-{index}"))
        .collect::<Vec<_>>();
    let oversized = server.request(6, "catalyst/placement/list", json!({"threadIds": too_many}));
    assert_eq!(
        oversized["error"]["data"]["code"],
        "invalid_workspace_params"
    );
}

#[test]
fn thread_sidebar_metadata_persists_pin_state_without_thread_content() {
    let home = tempfile::tempdir().unwrap();
    let mut server = Server::start_in(home.path());

    let initial = server.request(
        2,
        "catalyst/thread-metadata/list",
        json!({"threadIds": ["thread-b", "thread-a"]}),
    );
    assert_eq!(
        initial["result"]["threads"],
        json!([
            {"threadId": "thread-b", "pinned": false},
            {"threadId": "thread-a", "pinned": false}
        ])
    );

    let pinned = server.request(
        3,
        "catalyst/thread-metadata/pin/update",
        json!({"threadId": "thread-a", "pinned": true}),
    );
    assert_eq!(
        pinned["result"]["thread"],
        json!({"threadId": "thread-a", "pinned": true})
    );
    drop(server);

    let mut server = Server::start_in(home.path());
    let restored = server.request(
        4,
        "catalyst/thread-metadata/list",
        json!({"threadIds": ["thread-a"]}),
    );
    assert_eq!(restored["result"]["threads"][0]["pinned"], true);
    assert!(!restored.to_string().contains("preview"));
}

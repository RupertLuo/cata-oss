// Core: command construction and process ownership, including host-group containment,
// forced shutdown and overflow retirement. Command-only cases own temporary files/values;
// process cases own real local children, with HostGroupFixture owning the carrier group/root.
// Environment overrides belong only to the self-executed child.
// Trigger: process/command ownership or this fixture changes. Minimum entry from root:
// cargo test --locked -p catalyst-codex-runtime-client --test process <full_case> -- --exact
// The host_group_fixture_reclaims_processes_and_root_on_panic group is a
// specialized fixture regression; select it when HostGroupFixture cleanup changes.
// No real Runtime, Desktop host, Windows process-tree or release qualification is proven.
use std::path::PathBuf;
#[cfg(unix)]
use std::time::Duration;

use catalyst_codex_runtime_client::ClientError;
use catalyst_codex_runtime_client::CodexRuntimeCommand;
use catalyst_codex_runtime_client::CodexRuntimeProcess;
use catalyst_codex_runtime_client::PRIVATE_SKILLS_SOURCE_ENV;
#[cfg(unix)]
use catalyst_codex_runtime_client::RuntimeClientConfig;

#[test]
fn rejects_relative_missing_and_directory_paths() {
    assert_eq!(
        CodexRuntimeCommand::new(PathBuf::from("relative.exe")).unwrap_err(),
        ClientError::InvalidExecutable
    );
    assert_eq!(
        CodexRuntimeCommand::new(PathBuf::from(r"C:\definitely-missing\catalyst.exe")).unwrap_err(),
        ClientError::InvalidExecutable
    );
    let directory = tempfile::tempdir().unwrap();
    assert_eq!(
        CodexRuntimeCommand::new(directory.path().to_path_buf()).unwrap_err(),
        ClientError::InvalidExecutable
    );

    let executable = tempfile::NamedTempFile::new().unwrap();
    let command = CodexRuntimeCommand::new(executable.path().canonicalize().unwrap()).unwrap();
    assert_eq!(
        command
            .with_process_supervisor(PathBuf::from("relative-supervisor.exe"))
            .unwrap_err(),
        ClientError::InvalidExecutable
    );
}

#[test]
fn accepted_command_enables_native_questions_for_the_desktop_process() {
    let file = tempfile::NamedTempFile::new().unwrap();
    let command = CodexRuntimeCommand::new(file.path().canonicalize().unwrap()).unwrap();
    assert_eq!(
        command.arguments(),
        [
            "--listen",
            "stdio://",
            "-c",
            "features.default_mode_request_user_input=true",
        ]
    );
}

#[test]
fn managed_skill_release_is_an_absolute_existing_directory() {
    let file = tempfile::NamedTempFile::new().unwrap();
    let provider_catalog = tempfile::NamedTempFile::new().unwrap();
    let release = tempfile::tempdir().unwrap();
    let command = CodexRuntimeCommand::new(file.path().canonicalize().unwrap())
        .unwrap()
        .with_provider_catalog(provider_catalog.path().canonicalize().unwrap())
        .unwrap()
        .with_private_skills_release(release.path().canonicalize().unwrap())
        .unwrap();
    assert_eq!(
        command.arguments(),
        [
            "--listen".into(),
            "stdio://".into(),
            "--private-skills-release".into(),
            release.path().canonicalize().unwrap().into_os_string(),
            "-c".into(),
            "features.default_mode_request_user_input=true".into(),
        ]
    );

    assert_eq!(
        CodexRuntimeCommand::new(file.path().canonicalize().unwrap())
            .unwrap()
            .with_private_skills_release(PathBuf::from("relative-release"))
            .unwrap_err(),
        ClientError::InvalidPrivateSkillsRelease
    );

    assert_eq!(
        CodexRuntimeCommand::new(file.path().canonicalize().unwrap())
            .unwrap()
            .with_provider_catalog(PathBuf::from("relative-catalog.toml"))
            .unwrap_err(),
        ClientError::InvalidProviderCatalog
    );
}

#[cfg(windows)]
#[test]
fn windows_spawn_fails_closed_without_a_process_supervisor() {
    let executable = tempfile::NamedTempFile::new().unwrap();
    let command = CodexRuntimeCommand::new(executable.path().canonicalize().unwrap()).unwrap();
    assert!(matches!(
        CodexRuntimeProcess::spawn(command),
        Err(ClientError::Spawn)
    ));
}

#[tokio::test]
#[ignore = "requires CATALYST_APP_SERVER_BIN"]
async fn real_process_is_reaped_after_shutdown() {
    let executable = PathBuf::from(std::env::var_os("CATALYST_APP_SERVER_BIN").unwrap());
    let command = CodexRuntimeCommand::new(executable).unwrap();
    let process = CodexRuntimeProcess::spawn(command).unwrap();
    let (_client, _events, guard) = process.connect().unwrap();
    assert!(guard.id().is_some());
    guard.shutdown().await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn detached_shutdown_still_force_stops_and_reaps_the_owned_process_group() {
    use std::future::{Future, poll_fn};
    use std::os::unix::fs::PermissionsExt;
    use std::task::Poll;

    let fixture = tempfile::tempdir().unwrap();
    let executable = fixture.path().join("runtime-fixture.sh");
    std::fs::write(
        &executable,
        r#"#!/bin/sh
fixture_dir=$(dirname "$0")
echo "$$" > "$fixture_dir/root.pid"
sleep 30 &
echo "$!" > "$fixture_dir/child.pid"
wait
"#,
    )
    .unwrap();
    std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();

    let process = CodexRuntimeProcess::spawn(
        CodexRuntimeCommand::new(executable.canonicalize().unwrap()).unwrap(),
    )
    .unwrap();
    let (_client, _events, guard) = process.connect().unwrap();
    let root_pid = wait_for_fixture_pid(&fixture.path().join("root.pid")).await;
    let child_pid = wait_for_fixture_pid(&fixture.path().join("child.pid")).await;

    let mut caller = Box::pin(guard.shutdown());
    // Polling starts the independent cleanup task before the caller detaches.
    assert!(
        poll_fn(|context| Poll::Ready(caller.as_mut().poll(context)))
            .await
            .is_pending()
    );
    drop(caller);

    tokio::time::timeout(Duration::from_secs(7), async {
        while process_exists(root_pid) || process_exists(child_pid) {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("owned process group should be force-stopped after the graceful window");
}

#[cfg(unix)]
#[tokio::test]
async fn graceful_root_exit_still_stops_descendants_in_the_owned_process_group() {
    use std::os::unix::fs::PermissionsExt;

    let fixture = tempfile::tempdir().unwrap();
    let executable = fixture.path().join("runtime-graceful-fixture.sh");
    std::fs::write(
        &executable,
        r#"#!/bin/sh
fixture_dir=$(dirname "$0")
sleep 30 &
echo "$!" > "$fixture_dir/child.pid"
exit 0
"#,
    )
    .unwrap();
    std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();

    let process = CodexRuntimeProcess::spawn(
        CodexRuntimeCommand::new(executable.canonicalize().unwrap()).unwrap(),
    )
    .unwrap();
    let (_client, _events, guard) = process.connect().unwrap();
    let child_pid = wait_for_fixture_pid(&fixture.path().join("child.pid")).await;

    guard.shutdown().await.unwrap();

    assert!(!process_exists(child_pid));
}

#[cfg(unix)]
#[tokio::test]
async fn stderr_overflow_closes_rpc_and_reaps_the_process_generation() {
    use std::os::unix::fs::PermissionsExt;

    let fixture = tempfile::tempdir().unwrap();
    let executable = fixture.path().join("runtime-stderr-overflow-fixture.sh");
    std::fs::write(
        &executable,
        r#"#!/bin/sh
fixture_dir=$(dirname "$0")
echo "$$" > "$fixture_dir/root.pid"
sleep 30 &
echo "$!" > "$fixture_dir/child.pid"
printf 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' >&2
wait
"#,
    )
    .unwrap();
    std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();

    let process = CodexRuntimeProcess::spawn(
        CodexRuntimeCommand::new(executable.canonicalize().unwrap()).unwrap(),
    )
    .unwrap();
    let (_client, mut events, guard) = process
        .connect_with_config(
            None,
            RuntimeClientConfig {
                max_stderr_line_bytes: 16,
                ..RuntimeClientConfig::default()
            },
        )
        .unwrap();
    let root_pid = wait_for_fixture_pid(&fixture.path().join("root.pid")).await;
    let child_pid = wait_for_fixture_pid(&fixture.path().join("child.pid")).await;

    tokio::time::timeout(Duration::from_secs(1), events.closed.changed())
        .await
        .expect("stderr overflow should close RPC")
        .unwrap();
    assert_eq!(
        events.closed.borrow().clone(),
        Some(ClientError::OutputLimitExceeded)
    );
    tokio::time::timeout(Duration::from_secs(7), async {
        while process_exists(root_pid) || process_exists(child_pid) {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("stderr overflow should automatically reap the owned process group");
    guard.shutdown().await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn stdout_overflow_closes_rpc_and_reaps_the_process_generation() {
    use std::os::unix::fs::PermissionsExt;

    let fixture = tempfile::tempdir().unwrap();
    let executable = fixture.path().join("runtime-stdout-overflow-fixture.sh");
    std::fs::write(
        &executable,
        r#"#!/bin/sh
fixture_dir=$(dirname "$0")
echo "$$" > "$fixture_dir/root.pid"
sleep 30 &
echo "$!" > "$fixture_dir/child.pid"
printf 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'
wait
"#,
    )
    .unwrap();
    std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();

    let process = CodexRuntimeProcess::spawn(
        CodexRuntimeCommand::new(executable.canonicalize().unwrap()).unwrap(),
    )
    .unwrap();
    let (_client, mut events, guard) = process
        .connect_with_config(
            None,
            RuntimeClientConfig {
                max_stdout_line_bytes: 16,
                ..RuntimeClientConfig::default()
            },
        )
        .unwrap();
    let root_pid = wait_for_fixture_pid(&fixture.path().join("root.pid")).await;
    let child_pid = wait_for_fixture_pid(&fixture.path().join("child.pid")).await;

    tokio::time::timeout(Duration::from_secs(1), events.closed.changed())
        .await
        .expect("stdout overflow should close RPC")
        .unwrap();
    assert_eq!(
        events.closed.borrow().clone(),
        Some(ClientError::OutputLimitExceeded)
    );
    tokio::time::timeout(Duration::from_secs(7), async {
        while process_exists(root_pid) || process_exists(child_pid) {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("stdout overflow should automatically reap the owned process group");
    guard.shutdown().await.unwrap();
}

#[cfg(unix)]
async fn wait_for_fixture_pid(path: &std::path::Path) -> u32 {
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if let Ok(value) = std::fs::read_to_string(path) {
                break value.trim().parse().unwrap();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("runtime fixture should publish its pid")
}

#[cfg(unix)]
fn process_exists(pid: u32) -> bool {
    std::process::Command::new("kill")
        .args(["-0", &pid.to_string()])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

#[cfg(unix)]
struct HostGroupFixture {
    child: std::process::Child,
    root: Option<tempfile::TempDir>,
    retired: bool,
}

#[cfg(unix)]
impl HostGroupFixture {
    fn spawn() -> Self {
        use std::os::unix::process::CommandExt;

        let root = tempfile::tempdir().unwrap();
        let child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "host_owned_runtime_carrier",
                "--ignored",
                "--nocapture",
            ])
            .env("CATALYST_HOST_GROUP_FIXTURE", root.path())
            .process_group(0)
            .spawn()
            .unwrap();
        // No fallible work between spawn and registering the resource owner.
        Self {
            child,
            root: Some(root),
            retired: false,
        }
    }

    fn path(&self) -> &std::path::Path {
        self.root.as_ref().unwrap().path()
    }

    fn retire(&mut self) -> std::io::Result<()> {
        if self.retired {
            return Ok(());
        }
        let group = format!("-{}", self.child.id());
        // A completed carrier deliberately leaves a descendant for this external owner.
        // Signal the group even if try_wait has already reaped the carrier.
        let _ = std::process::Command::new("kill")
            .args(["-KILL", &group])
            .stderr(std::process::Stdio::null())
            .status()?;
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        loop {
            let reaped = self.child.try_wait()?.is_some();
            let exists = std::process::Command::new("kill")
                .args(["-0", &group])
                .stderr(std::process::Stdio::null())
                .status()?
                .success();
            if reaped && !exists {
                self.retired = true;
                return Ok(());
            }
            if std::time::Instant::now() >= deadline {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "fixture process group did not retire",
                ));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

#[cfg(unix)]
impl Drop for HostGroupFixture {
    fn drop(&mut self) {
        if let Err(error) = self.retire() {
            // Never remove a live writer's root or panic again during unwinding.
            let root = self.root.take().unwrap().keep();
            eprintln!(
                "fixture cleanup failed: {error}; retained root: {}",
                root.display()
            );
        }
        // TempDir drops only after the process group has retired.
    }
}

#[cfg(unix)]
#[tokio::test]
async fn host_owned_runtime_joins_backend_group_and_cleanup_preserves_host() {
    let mut fixture = HostGroupFixture::spawn();
    let finished = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Some(status) = fixture.child.try_wait().unwrap() {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    fixture.retire().unwrap();
    let status = finished.expect("carrier should finish within its deadline");
    assert!(status.success(), "carrier must survive Runtime cleanup");
    assert!(fixture.path().join("host-survived").exists());
    let descendant = wait_for_fixture_pid(&fixture.path().join("child.pid")).await;
    tokio::time::timeout(Duration::from_secs(3), async {
        while process_exists(descendant) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("external owner should retire the remaining group");
}

// Specialized regression for the fixture's early-failure path, not another Runtime
// shutdown matrix. The ignored carrier remains a helper, never an independent pass.
// Observes final resource reclamation; retire-before-root-drop ordering is established
// by reviewing HostGroupFixture::retire/Drop, not by these final-state assertions.
#[cfg(unix)]
#[tokio::test]
async fn host_group_fixture_reclaims_processes_and_root_on_panic() {
    let fixture = HostGroupFixture::spawn();
    let root = fixture.path().to_owned();
    let carrier_pid = fixture.child.id();
    let descendant = wait_for_fixture_pid(&root.join("child.pid")).await;
    let failure = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
        let _owner = fixture;
        panic!("intentional fixture failure after child startup");
    }));
    assert!(failure.is_err());
    assert!(
        !process_exists(carrier_pid),
        "carrier must be reaped on unwind"
    );
    assert!(
        !process_exists(descendant),
        "descendant must retire on unwind"
    );
    assert!(!root.exists(), "temporary root must be removed on unwind");
}

#[cfg(unix)]
#[tokio::test]
async fn host_owned_runtime_rejects_a_host_without_its_own_group() {
    let fixture = tempfile::tempdir().unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "host_owned_runtime_carrier",
            "--ignored",
            "--nocapture",
        ])
        .env("CATALYST_HOST_GROUP_FIXTURE", fixture.path())
        .env("CATALYST_HOST_GROUP_EXPECT_REJECTION", "1")
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.lines().any(|line| line == "running 1 test")
            && stdout.lines().any(|line| {
                line.starts_with("test result: ok. 1 passed; 0 failed; 0 ignored;")
            }),
        "host rejection carrier must execute and pass its exact case: {stdout}"
    );
    assert!(
        output.status.success(),
        "host rejection carrier failed: {stdout}{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "isolated Backend carrier for the host-owned Runtime test"]
async fn host_owned_runtime_carrier() {
    use std::os::unix::fs::PermissionsExt;

    let fixture = PathBuf::from(std::env::var_os("CATALYST_HOST_GROUP_FIXTURE").unwrap());
    let executable = fixture.join("runtime.sh");
    std::fs::write(
        &executable,
        r#"#!/bin/sh
fixture_dir=$(dirname "$0")
sleep 30 &
echo "$!" > "$fixture_dir/child.pid"
cat >/dev/null
exit 0
"#,
    )
    .unwrap();
    std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
    let process = CodexRuntimeProcess::spawn(
        CodexRuntimeCommand::new(executable.canonicalize().unwrap())
            .unwrap()
            .with_host_process_group(),
    );
    if std::env::var_os("CATALYST_HOST_GROUP_EXPECT_REJECTION").is_some() {
        assert!(matches!(process, Err(ClientError::Spawn)));
        return;
    }
    let process = process.unwrap();
    let (_client, _events, guard) = process.connect().unwrap();
    let runtime_pid = guard.id().unwrap();
    let descendant = wait_for_fixture_pid(&fixture.join("child.pid")).await;
    let output = std::process::Command::new("ps")
        .args(["-o", "pgid=", "-p", &runtime_pid.to_string()])
        .output()
        .unwrap();
    let pgid: u32 = String::from_utf8(output.stdout)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_eq!(
        pgid,
        std::process::id(),
        "Runtime must join the Backend group"
    );
    guard.shutdown().await.unwrap();
    assert!(!process_exists(runtime_pid));
    assert!(
        process_exists(descendant),
        "final containment belongs to Main"
    );
    std::fs::write(fixture.join("host-survived"), b"ok").unwrap();
}

#[test]
fn development_source_override_replaces_the_signed_release() {
    const FIXTURE_MODE: &str = "CATALYST_TEST_DEVELOPMENT_SKILLS_SOURCE_MODE";

    // Each child gets its own environment; wait for it before releasing its source root.
    let Some(mode) = std::env::var_os(FIXTURE_MODE) else {
        let source = tempfile::tempdir().unwrap();
        let source_path = source.path().canonicalize().unwrap();
        for (mode, value) in [
            ("source", source_path.as_os_str()),
            ("fallback", std::ffi::OsStr::new("relative/skills")),
        ] {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "development_source_override_replaces_the_signed_release",
                    "--nocapture",
                ])
                .env(FIXTURE_MODE, mode)
                .env(PRIVATE_SKILLS_SOURCE_ENV, value)
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(
                stdout.contains("running 1 test") && stdout.contains("1 passed; 0 failed"),
                "{mode} child must execute its exact case: {stdout}"
            );
            assert!(
                output.status.success(),
                "{mode} fixture failed: {}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            );
        }
        return;
    };

    let file = tempfile::NamedTempFile::new().unwrap();
    let release = tempfile::tempdir().unwrap();
    let executable = file.path().canonicalize().unwrap();
    let release_path = release.path().canonicalize().unwrap();
    let command = CodexRuntimeCommand::new(executable)
        .unwrap()
        .with_private_skills_release(release_path.clone())
        .unwrap()
        .with_development_skills_source();
    let (flag, path) = if mode == "source" {
        (
            "--private-skills-source",
            PathBuf::from(std::env::var_os(PRIVATE_SKILLS_SOURCE_ENV).unwrap()),
        )
    } else {
        assert_eq!(mode, "fallback");
        // An unusable development path leaves the signed release selected.
        ("--private-skills-release", release_path)
    };
    assert_eq!(
        command.arguments(),
        [
            "--listen".into(),
            "stdio://".into(),
            flag.into(),
            path.into_os_string(),
            "-c".into(),
            "features.default_mode_request_user_input=true".into(),
        ]
    );
}

#[test]
fn browser_mcp_uses_app_owned_paths_and_inherited_capabilities() {
    let executable = tempfile::NamedTempFile::new().unwrap();
    let script = tempfile::NamedTempFile::new().unwrap();
    let command = CodexRuntimeCommand::new(executable.path().canonicalize().unwrap())
        .unwrap()
        .with_browser_mcp(executable.path().to_path_buf(), script.path().to_path_buf())
        .unwrap();
    let arguments: Vec<String> = command
        .arguments()
        .iter()
        .map(|arg| arg.to_string_lossy().into())
        .collect();
    assert_eq!(arguments[2], "--process-mcp-server");
    assert!(arguments[3].starts_with("cata_browser={ command = \""));
    assert!(arguments[3].contains("CATALYST_BROWSER_MCP_TOKEN"));
    assert!(arguments[3].contains("required = true"));
    assert_eq!(arguments[4], "--process-mcp-server");
    assert!(arguments[5].starts_with("cata_news={ command = \""));
    assert_eq!(arguments[6], "--process-mcp-server");
    assert!(arguments[7].starts_with("cata_ppt_pro={ command = \""));
    assert!(arguments[7].contains("--ppt-pro"));
    assert!(arguments[5].contains("--news"));
    assert!(
        arguments
            .iter()
            .any(|arg| arg.starts_with("cata-private-markets={")
                && arg.contains("--private-markets")
                && arg.contains("required = false"))
    );
    #[cfg(windows)]
    assert!(arguments[3].contains(&format!("args = {}", serde_json::json!([script.path()]))));
    // Managed MCP servers still use process-only replacement, not config persistence.
    let config_values: Vec<_> = arguments
        .windows(2)
        .filter(|pair| pair[0] == "-c")
        .map(|pair| pair[1].as_str())
        .collect();
    assert_eq!(
        config_values,
        ["features.default_mode_request_user_input=true"]
    );
    assert_eq!(
        command
            .with_browser_mcp("relative".into(), script.path().to_path_buf())
            .unwrap_err(),
        ClientError::InvalidExecutable
    );
}

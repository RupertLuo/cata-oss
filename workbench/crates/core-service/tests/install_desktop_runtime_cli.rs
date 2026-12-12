use std::fs;
use std::process::Command;

use catalyst_release_runtime::{
    DesktopRuntimeComponent, RuntimePlatform, desktop_component_set_id,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::TempDir;

const CONFIG_EXIT: i32 = 30;
const INTEGRITY_EXIT: i32 = 33;
const IO_EXIT: i32 = 34;

fn binary() -> Command {
    Command::new(env!("CARGO_BIN_EXE_catalyst-core-service"))
}

#[test]
fn help_exposes_only_supported_platform_lock_cache_and_json_lines() {
    let output = binary()
        .args(["install-desktop-runtime", "--help"])
        .output()
        .unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).unwrap();
    for expected in ["--platform", "--lock", "--runtime-root", "--json-lines"] {
        assert!(stdout.contains(expected), "missing {expected}: {stdout}");
    }
    assert!(stdout.contains("darwin-arm64"));
    assert!(stdout.contains("windows-x64"));
    assert!(!stdout.contains("darwin-x64"));
    assert!(!stdout.to_ascii_lowercase().contains("token"));
}

#[test]
fn malformed_lock_is_a_redacted_configuration_failure() {
    let temp = TempDir::new().unwrap();
    let lock = temp.path().join("desktop-runtime.lock.json");
    fs::write(&lock, b"not-json-secret-material").unwrap();
    let output = binary()
        .args([
            "install-desktop-runtime",
            "--platform",
            "windows-x64",
            "--lock",
            lock.to_str().unwrap(),
            "--runtime-root",
            temp.path().join("cache").to_str().unwrap(),
            "--json-lines",
        ])
        .env("CATALYST_OSS_SECRET", "must-not-escape")
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(CONFIG_EXIT));
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert_eq!(
        stderr,
        "desktop Runtime installation failed (configuration)\n"
    );
    assert!(!stderr.contains("not-json-secret-material"));
    assert!(!stderr.contains("must-not-escape"));
}

#[test]
fn ready_cache_emits_strict_json_lines_without_network() {
    let fixture = ReadyFixture::new();
    let output = binary()
        .args([
            "install-desktop-runtime",
            "--platform",
            "windows-x64",
            "--lock",
            fixture.lock.to_str().unwrap(),
            "--runtime-root",
            fixture.cache.to_str().unwrap(),
            "--json-lines",
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.stderr.is_empty());
    let lines = String::from_utf8(output.stdout).unwrap();
    let events = lines
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).expect("one JSON object per line"))
        .collect::<Vec<_>>();
    assert_eq!(events.first().unwrap()["type"], "plan");
    assert_eq!(events.last().unwrap()["type"], "completed");
    assert_eq!(events.last().unwrap()["resolution"]["schemaVersion"], 2);
    assert!(events.last().unwrap()["resolution"]["componentSetId"].is_string());
    assert!(
        events.last().unwrap()["resolution"]
            .get("runtimeContentId")
            .is_none()
    );
    assert_eq!(
        events.last().unwrap()["resolution"]["platform"],
        "windows-x64"
    );
    assert!(
        events.last().unwrap()["resolution"]["resolutionPath"]
            .as_str()
            .is_some_and(|path| {
                let path = std::path::Path::new(path);
                path.is_absolute() && path.is_file()
            })
    );
    assert!(
        events.last().unwrap()["resolution"]["components"]
            .as_object()
            .unwrap()
            .values()
            .all(|path| std::path::Path::new(path.as_str().unwrap()).is_absolute())
    );
    assert!(
        events.last().unwrap()["resolution"]["leasePath"]
            .as_str()
            .is_some_and(|path| std::path::Path::new(path).is_file())
    );
    assert!(!fixture.cache.join(".downloads").exists());
}

#[test]
fn corrupt_ready_cache_is_an_integrity_failure_with_a_failed_event() {
    let fixture = ReadyFixture::new();
    let funasr = fs::read_dir(fixture.cache.join("components/funasr"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    fs::write(funasr.join("funasr.bin"), b"tampered").unwrap();
    let output = binary()
        .args([
            "install-desktop-runtime",
            "--platform",
            "windows-x64",
            "--lock",
            fixture.lock.to_str().unwrap(),
            "--runtime-root",
            fixture.cache.to_str().unwrap(),
            "--json-lines",
        ])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(INTEGRITY_EXIT));
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(stdout.lines().last().unwrap()).unwrap()["type"],
        "failed"
    );
    assert_eq!(
        String::from_utf8(output.stderr).unwrap(),
        "desktop Runtime installation failed (integrity)\n"
    );
}

#[test]
fn non_directory_runtime_root_is_an_io_failure() {
    let fixture = ReadyFixture::new();
    let bad_root = fixture._root.path().join("not-a-directory");
    fs::write(&bad_root, b"file").unwrap();
    let output = binary()
        .args([
            "install-desktop-runtime",
            "--platform",
            "windows-x64",
            "--lock",
            fixture.lock.to_str().unwrap(),
            "--runtime-root",
            bad_root.to_str().unwrap(),
            "--json-lines",
        ])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(IO_EXIT));
    assert_eq!(
        String::from_utf8(output.stderr).unwrap(),
        "desktop Runtime installation failed (I/O)\n"
    );
}

#[test]
fn cancellation_signal_and_stable_exit_code_are_wired() {
    let source = include_str!("../src/main.rs");
    assert!(source.contains("tokio::signal::ctrl_c()"));
    assert!(source.contains("Self::Cancelled => 36"));
}

struct ReadyFixture {
    _root: TempDir,
    lock: std::path::PathBuf,
    cache: std::path::PathBuf,
}

impl ReadyFixture {
    fn new() -> Self {
        let root = TempDir::new().unwrap();
        let lock = root.path().join("desktop-runtime.lock.json");
        let cache = root.path().join("cache with spaces");
        let mut components = Vec::new();
        let mut prepared = Vec::new();
        for (index, name) in ["funasr"].into_iter().enumerate() {
            let payload = format!("fixture-{name}").into_bytes();
            let file_name = format!("{name}.bin");
            let manifest = serde_json::to_vec(&json!({
                "schemaVersion": 1,
                "component": name,
                "platform": "windows-x64",
                "files": [{
                    "path": file_name,
                    "length": payload.len(),
                    "sha256": sha256(&payload),
                    "executable": false
                }]
            }))
            .unwrap();
            let content_id = sha256(&manifest);
            let archive_sha = format!("{:x}", index + 1).repeat(64);
            let archive_sha = archive_sha[..64].to_owned();
            components.push(json!({
                "name": name,
                "contentId": content_id,
                "url": format!(
                    "https://catalyst-desktop-runtime-prod-hz.oss-cn-hangzhou.aliyuncs.com/desktop-runtime/v1/windows-x64/{name}/{content_id}/{content_id}.zip"
                ),
                "length": 1,
                "sha256": archive_sha,
                "manifestSha256": content_id,
                "fileCount": 1,
                "unpackedLength": payload.len()
            }));
            let target = cache.join("components").join(name).join(&content_id);
            fs::create_dir_all(&target).unwrap();
            fs::write(target.join("component-manifest.json"), manifest).unwrap();
            fs::write(target.join(&file_name), payload).unwrap();
            prepared.push((name.to_owned(), content_id, archive_sha, target, file_name));
        }
        let typed_components: Vec<DesktopRuntimeComponent> =
            serde_json::from_value(json!(components.clone())).unwrap();
        let component_set_id =
            desktop_component_set_id(RuntimePlatform::WindowsX64, &typed_components);
        let lock_bytes = serde_json::to_vec_pretty(&json!({
                "schemaVersion": 2,
                "published": true,
                "signingKeyId": "fixture",
                "signingPublicKeyPem": "-----BEGIN PUBLIC KEY-----\nfixture\n-----END PUBLIC KEY-----\n",
                "platforms": {
                    "windows-x64": {
                        "componentSetId": component_set_id,
                        "manifestDigest": "6".repeat(64),
                        "components": components
                    }
                }
            }))
        .unwrap();
        let lock_digest = sha256(&lock_bytes);
        fs::write(&lock, lock_bytes).unwrap();
        for (name, content_id, archive_sha, target, file_name) in prepared {
            fs::write(
                target.join("completion.json"),
                serde_json::to_vec_pretty(&json!({
                    "schemaVersion": 2,
                    "component": name,
                    "contentId": content_id,
                    "archiveSha256": archive_sha,
                    "lockDigest": lock_digest,
                    "fileCount": 1,
                    "unpackedLength": fs::metadata(target.join(file_name)).unwrap().len(),
                    "createdAtUnixSeconds": 1
                }))
                .unwrap(),
            )
            .unwrap();
        }
        Self {
            _root: root,
            lock,
            cache,
        }
    }
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

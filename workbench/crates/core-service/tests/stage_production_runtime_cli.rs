use std::collections::{BTreeMap, HashMap};
use std::io::{Cursor, Write};
use std::process::{Command, Output};
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::get;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use catalyst_release_runtime::{
    AssetLock, ProductionStageManifest, RuntimePlatform, RuntimePlatformAssets, RuntimeReleaseLock,
    SkillReleaseLock,
};
use ed25519_dalek::pkcs8::EncodePublicKey;
use ed25519_dalek::pkcs8::spki::der::pem::LineEnding;
use ed25519_dalek::{Signer, SigningKey};
use serde_json::json;
use sha2::{Digest, Sha256};
use tempfile::TempDir;
use tokio::net::TcpListener;
use zip::ZipWriter;
use zip::write::SimpleFileOptions;

const CONFIG_EXIT: i32 = 30;
const INTEGRITY_EXIT: i32 = 33;
const OUTPUT_EXISTS_EXIT: i32 = 35;
const TOKEN: &str = "github_pat_production_fixture_secret";

fn binary() -> Command {
    Command::new(env!("CARGO_BIN_EXE_catalyst-core-service"))
}

#[test]
fn help_accepts_only_supported_platforms_and_has_no_token_argument() {
    let output = binary()
        .args(["stage-production-runtime", "--help"])
        .output()
        .unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(stdout.contains("darwin-arm64"));
    assert!(stdout.contains("windows-x64"));
    assert!(!stdout.contains("darwin-x64"));
    assert!(!stdout.to_ascii_lowercase().contains("token"));
}

#[test]
fn unsupported_platform_is_rejected_by_clap_without_stdout() {
    let output = binary()
        .args([
            "stage-production-runtime",
            "--platform",
            "darwin-x64",
            "--runtime-lock",
            "/missing/runtime.json",
            "--skill-lock",
            "/missing/skills.json",
            "--runtime-cache",
            "/missing/cache",
            "--output",
            "/missing/output",
            "--json",
        ])
        .env("CATALYST_RELEASE_TOKEN", TOKEN)
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(stderr.contains("invalid value 'darwin-x64'"));
    assert!(!stderr.contains(TOKEN));
}

#[test]
fn production_does_not_treat_ambient_github_credentials_as_a_release_token() {
    let temp = tempfile::tempdir().unwrap();
    let output = command_for_paths(
        temp.path().join("runtime.json"),
        temp.path().join("skills.json"),
        temp.path().join("cache"),
        temp.path().join("output"),
    )
    .env_remove("CATALYST_RELEASE_TOKEN")
    .env("GH_TOKEN", "gh_should_not_count")
    .env("GITHUB_TOKEN", "github_should_not_count")
    .output()
    .unwrap();
    assert_eq!(output.status.code(), Some(CONFIG_EXIT));
    assert!(output.stdout.is_empty());
    assert_eq!(
        String::from_utf8(output.stderr).unwrap(),
        "Checking locked production Runtime...\nproduction Runtime staging failed (configuration: invalid input)\n"
    );
}

#[test]
fn malformed_locks_fail_as_configuration_before_network_or_output() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = temp.path().join("runtime.json");
    let skills = temp.path().join("skills.json");
    std::fs::write(&runtime, b"not-json-secret").unwrap();
    std::fs::write(&skills, b"{}").unwrap();
    let output_root = temp.path().join("output");
    let output = command_for_paths(
        runtime,
        skills,
        temp.path().join("cache"),
        output_root.clone(),
    )
    .env("CATALYST_RELEASE_TOKEN", TOKEN)
    .output()
    .unwrap();
    assert_eq!(output.status.code(), Some(CONFIG_EXIT));
    assert!(output.stdout.is_empty());
    assert!(!output_root.exists());
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert_eq!(
        stderr,
        "Checking locked production Runtime...\nproduction Runtime staging failed (configuration: invalid input)\n"
    );
    assert!(!stderr.contains(TOKEN));
    assert!(!stderr.contains("not-json-secret"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn success_writes_one_strict_json_line_and_progress_only_to_stderr() {
    let fixture = Fixture::start(false).await;
    let spaced = fixture.root.path().join("directory with spaces");
    std::fs::create_dir(&spaced).unwrap();
    let output_root = spaced.join("staged output");
    let mut command = command_for_paths(
        fixture.runtime_lock.clone(),
        fixture.skill_lock.clone(),
        spaced.join("runtime cache"),
        output_root.clone(),
    );
    command
        .env("CATALYST_RELEASE_TOKEN", TOKEN)
        .env("GH_TOKEN", "unused-gh-secret");
    let output = run_async(command).await;

    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert_eq!(stdout.lines().count(), 1);
    let manifest: ProductionStageManifest = serde_json::from_str(stdout.trim_end()).unwrap();
    assert_eq!(manifest.platform, RuntimePlatform::WindowsX64);
    assert_eq!(manifest.app_server, "runtime/bin/catalyst-app-server.exe");
    assert_eq!(manifest.private_skills_release, "skills");
    assert_eq!(manifest.runtime_content_id.len(), 64);
    assert_eq!(manifest.skill_content_id.len(), 64);
    assert_eq!(
        serde_json::from_slice::<ProductionStageManifest>(
            &std::fs::read(output_root.join("staging-manifest.json")).unwrap()
        )
        .unwrap(),
        manifest
    );
    let stderr = String::from_utf8(output.stderr).unwrap();
    for expected in [
        "Checking",
        "Downloading",
        "Verifying",
        "Copying",
        "Publishing",
    ] {
        assert!(stderr.contains(expected), "missing {expected}: {stderr}");
    }
    for secret in [
        TOKEN,
        "unused-gh-secret",
        &fixture.base_url,
        "Authorization",
    ] {
        assert!(!stdout.contains(secret));
        assert!(!stderr.contains(secret));
    }
    // Five assets: the Runtime archive, its manifest and signature, plus the
    // Skill bundle and manifest. Skill Releases are not signed.
    assert_eq!(fixture.requests.lock().unwrap().len(), 5);

    let mut plain = binary();
    plain
        .args([
            "stage-production-runtime",
            "--platform",
            "windows-x64",
            "--runtime-lock",
            fixture.runtime_lock.to_str().unwrap(),
            "--skill-lock",
            fixture.skill_lock.to_str().unwrap(),
            "--runtime-cache",
            spaced.join("runtime cache").to_str().unwrap(),
            "--output",
            spaced.join("plain output").to_str().unwrap(),
        ])
        .env_remove("CATALYST_RELEASE_TOKEN")
        .env("GH_TOKEN", "ambient-gh-token-must-not-be-used")
        .env("GITHUB_TOKEN", "ambient-github-token-must-not-be-used");
    let plain = run_async(plain).await;
    assert!(plain.status.success());
    assert!(plain.stdout.is_empty());
    assert!(
        String::from_utf8(plain.stderr)
            .unwrap()
            .ends_with("Production Runtime staged successfully.\n")
    );
    // Five assets: the Runtime archive, its manifest and signature, plus the
    // Skill bundle and manifest. Skill Releases are not signed.
    assert_eq!(fixture.requests.lock().unwrap().len(), 5);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn integrity_failure_leaves_no_output_or_temporary_sibling() {
    let fixture = Fixture::start(true).await;
    let output_root = fixture.root.path().join("staged");
    let mut command = command_for_paths(
        fixture.runtime_lock.clone(),
        fixture.skill_lock.clone(),
        fixture.root.path().join("cache"),
        output_root.clone(),
    );
    command.env("CATALYST_RELEASE_TOKEN", TOKEN);
    let output = run_async(command).await;
    assert_eq!(output.status.code(), Some(INTEGRITY_EXIT));
    assert!(output.stdout.is_empty());
    assert!(!output_root.exists());
    assert!(
        std::fs::read_dir(fixture.root.path())
            .unwrap()
            .all(|entry| !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".catalyst-production-stage-"))
    );
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(stderr.ends_with("production Runtime staging failed (integrity)\n"));
    assert!(!stderr.contains(TOKEN));
    assert!(!stderr.contains(&fixture.base_url));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn existing_output_has_stable_failure_and_is_not_modified() {
    let fixture = Fixture::start(false).await;
    let output_root = fixture.root.path().join("staged");
    std::fs::create_dir(&output_root).unwrap();
    std::fs::write(output_root.join("keep"), b"unchanged").unwrap();
    let mut command = command_for_paths(
        fixture.runtime_lock.clone(),
        fixture.skill_lock.clone(),
        fixture.root.path().join("cache"),
        output_root.clone(),
    );
    command.env("CATALYST_RELEASE_TOKEN", TOKEN);
    let output = run_async(command).await;
    assert_eq!(output.status.code(), Some(OUTPUT_EXISTS_EXIT));
    assert!(output.stdout.is_empty());
    assert_eq!(
        std::fs::read(output_root.join("keep")).unwrap(),
        b"unchanged"
    );
    assert!(fixture.requests.lock().unwrap().is_empty());
}

fn command_for_paths(
    runtime_lock: std::path::PathBuf,
    skill_lock: std::path::PathBuf,
    cache: std::path::PathBuf,
    output: std::path::PathBuf,
) -> Command {
    let mut command = binary();
    command.args([
        "stage-production-runtime",
        "--platform",
        "windows-x64",
        "--runtime-lock",
        runtime_lock.to_str().unwrap(),
        "--skill-lock",
        skill_lock.to_str().unwrap(),
        "--runtime-cache",
        cache.to_str().unwrap(),
        "--output",
        output.to_str().unwrap(),
        "--json",
    ]);
    command
}

async fn run_async(mut command: Command) -> Output {
    tokio::task::spawn_blocking(move || command.output().unwrap())
        .await
        .unwrap()
}

type RequestLog = Arc<Mutex<Vec<(String, Option<String>)>>>;

struct Fixture {
    root: TempDir,
    runtime_lock: std::path::PathBuf,
    skill_lock: std::path::PathBuf,
    base_url: String,
    requests: RequestLog,
    server: tokio::task::JoinHandle<()>,
}

#[derive(Clone)]
struct FixtureState {
    assets: Arc<HashMap<String, Vec<u8>>>,
    requests: RequestLog,
}

impl Fixture {
    async fn start(corrupt_archive: bool) -> Self {
        let root = tempfile::tempdir().unwrap();
        let signing = SigningKey::from_bytes(&[47; 32]);
        let public_key = signing
            .verifying_key()
            .to_public_key_pem(LineEnding::LF)
            .unwrap();
        let app_server = b"production-app-server".to_vec();
        let runtime_manifest = canonical_json(json!({
            "schemaVersion": 1,
            "runtimeVersion": "0.1.0-dev.7",
            "platform": "windows-x64",
            "createdAt": "2026-07-12T00:00:00Z",
            "sourceCommit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "codexRevision": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "catalystPackageVersion": "0.1.0",
            "privateSkillBundleFormat": 2,
            "privateProtocolVersion": 37,
            "protocolSchemaDigest": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
            "files": [{
                "path": "bin/catalyst-app-server.exe",
                "length": app_server.len(),
                "sha256": sha256(&app_server)
            }]
        }));
        let runtime_signature = signature("runtime-root", &signing, &runtime_manifest);
        let runtime_archive = runtime_zip(&app_server, &runtime_manifest, &runtime_signature);
        let bundle = b"production-private-skills".to_vec();
        let skill_manifest = canonical_json(json!({
            "schemaVersion": 2,
            "releaseId": "skills-v2026.07.12.7",
            "releaseSequence": 7,
            "createdAt": "2026-07-12T00:00:00Z",
            "bundleFormatVersion": 2,
            "bundleLength": bundle.len(),
            "bundleSha256": sha256(&bundle),
            "packageCount": 1,
            "minimumAppServerVersion": "0.1.0",
            "maximumAppServerVersion": "0.1.0",
            "minimumPrivateProtocolVersion": 37,
            "maximumPrivateProtocolVersion": 37
        }));
        let skill_signature = signature("skills-root", &signing, &skill_manifest);
        let locked_assets = HashMap::from([
            ("runtime.zip".to_owned(), runtime_archive),
            ("runtime.json".to_owned(), runtime_manifest),
            ("runtime.sig".to_owned(), runtime_signature),
            ("skills.bundle".to_owned(), bundle),
            ("skills.json".to_owned(), skill_manifest),
            ("skills.sig".to_owned(), skill_signature),
        ]);
        let mut served_assets = locked_assets.clone();
        if corrupt_archive {
            served_assets.get_mut("runtime.zip").unwrap().push(0);
        }
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let app = Router::new()
            .route(
                "/repos/acme/runtime/releases/assets/{id}",
                get(asset_handler),
            )
            .with_state(FixtureState {
                assets: Arc::new(served_assets),
                requests: requests.clone(),
            });
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let lock_asset = |name: &str| AssetLock {
            url: format!(
                "{base_url}/repos/acme/runtime/releases/assets/{}",
                asset_id(name)
            ),
            length: locked_assets[name].len() as u64,
            sha256: sha256(&locked_assets[name]),
        };
        let runtime_lock = RuntimeReleaseLock {
            schema_version: 3,
            signing_key_id: "runtime-root".into(),
            signing_public_key_pem: public_key.clone(),
            platforms: BTreeMap::from([(
                RuntimePlatform::WindowsX64,
                RuntimePlatformAssets {
                    release_tag: "runtime-v0.1.0-dev.7".into(),
                    runtime_version: "0.1.0-dev.7".into(),
                    catalyst_package_version: "0.1.0".into(),
                    codex_revision: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".into(),
                    private_skill_bundle_format: 2,
                    private_protocol_version: 37,
                    protocol_schema_digest:
                        "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc".into(),
                    source_commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
                    archive: lock_asset("runtime.zip"),
                    manifest: lock_asset("runtime.json"),
                    signature: lock_asset("runtime.sig"),
                },
            )]),
        };
        let skill_lock = SkillReleaseLock {
            schema_version: 2,
            release_id: "skills-v2026.07.12.7".into(),
            release_sequence: 7,
            bundle_format_version: 2,
            minimum_app_server_version: "0.1.0".into(),
            maximum_app_server_version: "0.1.0".into(),
            minimum_private_protocol_version: 37,
            maximum_private_protocol_version: 37,
            bundle: lock_asset("skills.bundle"),
            manifest: lock_asset("skills.json"),
        };
        let runtime_lock_path = root.path().join("runtime.lock.json");
        let skill_lock_path = root.path().join("skill.lock.json");
        std::fs::write(
            &runtime_lock_path,
            serde_json::to_vec(&runtime_lock).unwrap(),
        )
        .unwrap();
        std::fs::write(&skill_lock_path, serde_json::to_vec(&skill_lock).unwrap()).unwrap();
        Self {
            root,
            runtime_lock: runtime_lock_path,
            skill_lock: skill_lock_path,
            base_url,
            requests,
            server,
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn asset_handler(
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    State(state): State<FixtureState>,
) -> Result<Bytes, StatusCode> {
    let name = asset_name(&id).ok_or(StatusCode::NOT_FOUND)?;
    state.requests.lock().unwrap().push((
        id,
        headers
            .get("authorization")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned),
    ));
    state
        .assets
        .get(name)
        .cloned()
        .map(Bytes::from)
        .ok_or(StatusCode::NOT_FOUND)
}

fn asset_id(name: &str) -> u8 {
    match name {
        "runtime.zip" => 1,
        "runtime.json" => 2,
        "runtime.sig" => 3,
        "skills.bundle" => 4,
        "skills.json" => 5,
        "skills.sig" => 6,
        _ => panic!("unknown fixture asset"),
    }
}

fn asset_name(id: &str) -> Option<&'static str> {
    match id {
        "1" => Some("runtime.zip"),
        "2" => Some("runtime.json"),
        "3" => Some("runtime.sig"),
        "4" => Some("skills.bundle"),
        "5" => Some("skills.json"),
        "6" => Some("skills.sig"),
        _ => None,
    }
}

fn signature(key_id: &str, signing: &SigningKey, manifest: &[u8]) -> Vec<u8> {
    canonical_json(json!({
        "keyId": key_id,
        "signature": URL_SAFE_NO_PAD.encode(signing.sign(manifest).to_bytes())
    }))
}

fn canonical_json(value: serde_json::Value) -> Vec<u8> {
    let mut bytes = serde_json::to_vec_pretty(&value).unwrap();
    bytes.push(b'\n');
    bytes
}

fn runtime_zip(binary: &[u8], manifest: &[u8], signature: &[u8]) -> Vec<u8> {
    let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().unix_permissions(0o755);
    archive
        .start_file("bin/catalyst-app-server.exe", options)
        .unwrap();
    archive.write_all(binary).unwrap();
    archive
        .start_file("runtime-manifest.json", options)
        .unwrap();
    archive.write_all(manifest).unwrap();
    archive.start_file("runtime-manifest.sig", options).unwrap();
    archive.write_all(signature).unwrap();
    archive.finish().unwrap().into_inner()
}

fn sha256(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

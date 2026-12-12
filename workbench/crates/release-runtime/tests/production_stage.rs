use std::collections::{BTreeMap, HashMap};
use std::io::{Cursor, Write};
use std::sync::Arc;
use std::sync::Mutex;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path as AxumPath, State};
use axum::http::HeaderMap;
use axum::http::StatusCode;
use axum::routing::get;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use catalyst_release_runtime::{
    AssetLock, ProductionStageError, ProductionStageProgress, ProductionStageRequest,
    RuntimePlatform, RuntimePlatformAssets, RuntimeReleaseLock, SkillReleaseLock,
    stage_production_runtime, stage_production_runtime_with_progress,
};
use ed25519_dalek::pkcs8::EncodePublicKey;
use ed25519_dalek::pkcs8::spki::der::pem::LineEnding;
use ed25519_dalek::{Signer, SigningKey};
use serde_json::json;
use sha2::{Digest, Sha256};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use zip::ZipWriter;
use zip::write::SimpleFileOptions;

type RequestLog = Arc<Mutex<Vec<(String, Option<String>)>>>;

#[tokio::test]
async fn stages_only_the_exact_locked_native_release_deterministically() {
    let fixture = Fixture::start().await;
    let first = stage_production_runtime(fixture.request("first", RuntimePlatform::WindowsX64))
        .await
        .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let runtime_content = std::fs::read_dir(fixture.root.path().join("cache/runtime"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let skill_content = std::fs::read_dir(fixture.root.path().join("cache/skills"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        std::fs::set_permissions(
            runtime_content.join("bin/catalyst-app-server.exe"),
            std::fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        std::fs::set_permissions(
            skill_content.join("private-skills.bundle"),
            std::fs::Permissions::from_mode(0o7777),
        )
        .unwrap();
    }
    std::fs::create_dir_all(fixture.root.path().join("cache/other-platform/stale")).unwrap();
    std::fs::write(
        fixture
            .root
            .path()
            .join("cache/other-platform/stale/old.exe"),
        b"old",
    )
    .unwrap();
    let second = stage_production_runtime(fixture.request("second", RuntimePlatform::WindowsX64))
        .await
        .unwrap();

    assert_eq!(first.manifest.schema_version, 1);
    assert_eq!(first.manifest.platform, RuntimePlatform::WindowsX64);
    assert_eq!(first.manifest.runtime_content_id.len(), 64);
    assert_eq!(first.manifest.skill_content_id.len(), 64);
    let runtime_lock: RuntimeReleaseLock =
        serde_json::from_slice(&std::fs::read(&fixture.runtime_lock_path).unwrap()).unwrap();
    let skill_lock: SkillReleaseLock =
        serde_json::from_slice(&std::fs::read(&fixture.skill_lock_path).unwrap()).unwrap();
    let runtime_assets = runtime_lock.platform(RuntimePlatform::WindowsX64).unwrap();
    assert_eq!(
        first.manifest.runtime_content_id,
        content_id([
            &runtime_assets.archive,
            &runtime_assets.manifest,
            &runtime_assets.signature
        ])
    );
    assert_eq!(
        first.manifest.skill_content_id,
        content_id([&skill_lock.bundle, &skill_lock.manifest])
    );
    assert_eq!(first.manifest, second.manifest);
    assert!(
        first
            .root
            .join("runtime/bin/catalyst-app-server.exe")
            .is_file()
    );
    assert!(first.root.join("runtime/provider-catalog.toml").is_file());
    assert!(first.root.join("skills/private-skills.bundle").is_file());
    assert!(!first.root.join("runtime/bin/catalyst-app-server").exists());
    assert!(!second.root.join("other-platform").exists());
    assert_eq!(fixture.requests.lock().unwrap().len(), 5);
    assert!(
        !fixture
            .root
            .path()
            .join("cache/active-release.json")
            .exists()
    );
    assert!(fixture.requests.lock().unwrap().iter().all(|(path, auth)| {
        path.starts_with("/repos/acme/runtime/releases/assets/") && auth.is_none()
    }));
    assert_eq!(tree_digest(&first.root), tree_digest(&second.root));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(second.root.join("runtime/bin/catalyst-app-server.exe"))
                .unwrap()
                .permissions()
                .mode()
                & 0o7777,
            0o755
        );
        assert_eq!(
            std::fs::metadata(second.root.join("skills/private-skills.bundle"))
                .unwrap()
                .permissions()
                .mode()
                & 0o7777,
            0o644
        );
    }
    let parsed: catalyst_release_runtime::ProductionStageManifest =
        serde_json::from_slice(&std::fs::read(first.root.join("staging-manifest.json")).unwrap())
            .unwrap();
    assert_eq!(parsed, first.manifest);
    let mut unknown = serde_json::to_value(&first.manifest).unwrap();
    unknown["unexpected"] = json!(true);
    assert!(
        serde_json::from_value::<catalyst_release_runtime::ProductionStageManifest>(unknown)
            .is_err()
    );
}

#[tokio::test]
async fn rejects_a_production_cache_with_a_preexisting_dev_pointer_without_modifying_it() {
    let fixture = Fixture::start().await;
    let cache = fixture.root.path().join("cache");
    std::fs::create_dir(&cache).unwrap();
    let pointer = cache.join("active-release.json");
    std::fs::write(&pointer, b"sentinel-dev-pointer").unwrap();

    let error =
        stage_production_runtime(fixture.request("pointer-output", RuntimePlatform::WindowsX64))
            .await
            .unwrap_err();

    assert_eq!(error, ProductionStageError::InvalidInput);
    assert_eq!(std::fs::read(pointer).unwrap(), b"sentinel-dev-pointer");
    assert!(fixture.requests.lock().unwrap().is_empty());
    assert!(!fixture.root.path().join("pointer-output").exists());
}

#[tokio::test]
async fn concurrent_publish_never_clobbers_the_winner() {
    let fixture = Fixture::start().await;
    let mut left = fixture.request("race", RuntimePlatform::WindowsX64);
    let mut right = left.clone();
    left.cache_root = fixture.root.path().join("cache-left");
    right.cache_root = fixture.root.path().join("cache-right");
    let (left, right) = tokio::join!(
        stage_production_runtime(left),
        stage_production_runtime(right)
    );
    assert_eq!(usize::from(left.is_ok()) + usize::from(right.is_ok()), 1);
    assert!(
        matches!(left, Err(ProductionStageError::OutputExists))
            || matches!(right, Err(ProductionStageError::OutputExists))
    );
    assert!(
        fixture
            .root
            .path()
            .join("race/staging-manifest.json")
            .is_file()
    );
}

#[tokio::test]
async fn production_progress_is_safe_and_covers_download_verify_copy_publish() {
    let fixture = Fixture::start().await;
    let mut events = Vec::new();
    stage_production_runtime_with_progress(
        fixture.request("progress", RuntimePlatform::WindowsX64),
        |event| events.push(event),
    )
    .await
    .unwrap();
    assert!(
        events
            .iter()
            .any(|event| matches!(event, ProductionStageProgress::Downloading { .. }))
    );
    assert!(events.contains(&ProductionStageProgress::Verifying));
    assert!(events.contains(&ProductionStageProgress::Copying {
        component: "runtime"
    }));
    assert!(events.contains(&ProductionStageProgress::Copying {
        component: "skills"
    }));
    assert_eq!(events.last(), Some(&ProductionStageProgress::Publishing));
    let debug = format!("{events:?}");
    assert!(!debug.contains("fixture-secret"));
    assert!(!debug.contains("http://"));
}

#[tokio::test]
async fn stages_the_native_macos_arm64_executable_without_exe_suffix() {
    let fixture = Fixture::start_for(RuntimePlatform::DarwinArm64).await;
    let staged = stage_production_runtime(fixture.request("mac", RuntimePlatform::DarwinArm64))
        .await
        .unwrap();

    assert!(
        staged
            .root
            .join("runtime/bin/catalyst-app-server")
            .is_file()
    );
    assert!(
        !staged
            .root
            .join("runtime/bin/catalyst-app-server.exe")
            .exists()
    );
    assert_eq!(
        staged.manifest.app_server,
        "runtime/bin/catalyst-app-server"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_ne!(
            std::fs::metadata(staged.root.join("runtime/bin/catalyst-app-server"))
                .unwrap()
                .permissions()
                .mode()
                & 0o111,
            0
        );
    }
}

#[tokio::test]
async fn rejects_a_signed_runtime_with_the_wrong_native_executable_suffix() {
    let fixture = Fixture::start_with_executable(
        RuntimePlatform::WindowsX64,
        Some("bin/catalyst-app-server"),
    )
    .await;
    let error =
        stage_production_runtime(fixture.request("wrong-suffix", RuntimePlatform::WindowsX64))
            .await
            .unwrap_err();
    assert!(matches!(
        error,
        ProductionStageError::Release(_) | ProductionStageError::InvalidInput
    ));
    assert!(!fixture.root.path().join("wrong-suffix").exists());
}

#[tokio::test]
async fn verification_failure_leaves_no_output_or_staging_directory() {
    let fixture = Fixture::start().await;
    stage_production_runtime(fixture.request("valid", RuntimePlatform::WindowsX64))
        .await
        .unwrap();
    let runtime_content = std::fs::read_dir(fixture.root.path().join("cache/runtime"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    std::fs::write(runtime_content.join("unsigned-extra"), b"pollution").unwrap();

    let error = stage_production_runtime(fixture.request("rejected", RuntimePlatform::WindowsX64))
        .await
        .unwrap_err();
    assert!(matches!(error, ProductionStageError::Release(_)));
    assert!(!fixture.root.path().join("rejected").exists());
    assert!(
        std::fs::read_dir(fixture.root.path())
            .unwrap()
            .all(|entry| !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".catalyst-production-stage-"))
    );
}

#[tokio::test]
async fn rejects_output_traversal() {
    let fixture = Fixture::start().await;
    let mut request = fixture.request("unused", RuntimePlatform::WindowsX64);
    request.output_root = fixture.root.path().join("child/../escape");
    assert_eq!(
        stage_production_runtime(request).await.unwrap_err(),
        ProductionStageError::UnsafeOutput
    );
}

#[cfg(unix)]
#[tokio::test]
async fn rejects_symlink_lock_without_touching_output() {
    use std::os::unix::fs::symlink;

    let fixture = Fixture::start().await;
    let link = fixture.root.path().join("runtime-link.json");
    symlink(&fixture.runtime_lock_path, &link).unwrap();
    let mut request = fixture.request("symlink-output", RuntimePlatform::WindowsX64);
    request.runtime_lock_path = link;
    assert_eq!(
        stage_production_runtime(request).await.unwrap_err(),
        ProductionStageError::InvalidInput
    );
    assert!(!fixture.root.path().join("symlink-output").exists());
}

#[cfg(unix)]
#[tokio::test]
async fn rejects_dangling_output_symlink_and_nested_cache_without_creating_paths() {
    use std::os::unix::fs::symlink;

    let fixture = Fixture::start().await;
    let dangling = fixture.root.path().join("dangling-output");
    symlink(fixture.root.path().join("missing-target"), &dangling).unwrap();
    let request = fixture.request("dangling-output", RuntimePlatform::WindowsX64);
    assert_eq!(
        stage_production_runtime(request).await.unwrap_err(),
        ProductionStageError::OutputExists
    );

    let mut nested = fixture.request("not-created", RuntimePlatform::WindowsX64);
    nested.cache_root = nested.output_root.join("cache");
    assert_eq!(
        stage_production_runtime(nested).await.unwrap_err(),
        ProductionStageError::UnsafeOutput
    );
    assert!(!fixture.root.path().join("not-created").exists());
}

#[test]
fn production_request_debug_redacts_release_token() {
    let request = ProductionStageRequest {
        runtime_lock_path: "/tmp/runtime.lock".into(),
        skill_lock_path: "/tmp/skill.lock".into(),
        platform: RuntimePlatform::WindowsX64,
        cache_root: "/tmp/cache".into(),
        output_root: "/tmp/output".into(),
        release_token: Some("do-not-print".into()),
    };
    let debug = format!("{request:?}");
    assert!(!debug.contains("do-not-print"));
    assert!(debug.contains("[REDACTED]"));
}

#[tokio::test]
async fn rejects_unsupported_platform_stale_output_and_malformed_lock() {
    let fixture = Fixture::start().await;
    let unsupported = fixture.request("unsupported", RuntimePlatform::DarwinX64);
    assert_eq!(
        stage_production_runtime(unsupported).await.unwrap_err(),
        ProductionStageError::InvalidInput
    );

    let stale = fixture.root.path().join("stale");
    std::fs::create_dir(&stale).unwrap();
    std::fs::write(stale.join("user-file"), b"keep").unwrap();
    let stale_request = fixture.request("stale", RuntimePlatform::WindowsX64);
    assert_eq!(
        stage_production_runtime(stale_request).await.unwrap_err(),
        ProductionStageError::OutputExists
    );
    assert_eq!(std::fs::read(stale.join("user-file")).unwrap(), b"keep");

    std::fs::write(&fixture.runtime_lock_path, b"{\"unknown\":true}").unwrap();
    let malformed = fixture.request("malformed", RuntimePlatform::WindowsX64);
    assert_eq!(
        stage_production_runtime(malformed).await.unwrap_err(),
        ProductionStageError::InvalidInput
    );
    assert!(!fixture.root.path().join("malformed").exists());
}

#[tokio::test]
async fn rejects_token_exfiltration_url_before_network_or_cache_mutation() {
    let fixture = Fixture::start().await;
    let mut runtime: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&fixture.runtime_lock_path).unwrap()).unwrap();
    runtime["platforms"]["windows-x64"]["archive"]["url"] =
        json!("https://evil.example/repos/acme/runtime/releases/assets/1");
    std::fs::write(
        &fixture.runtime_lock_path,
        serde_json::to_vec(&runtime).unwrap(),
    )
    .unwrap();
    let request = fixture.request("evil-output", RuntimePlatform::WindowsX64);
    assert!(matches!(
        stage_production_runtime(request).await.unwrap_err(),
        ProductionStageError::Release(catalyst_release_runtime::ReleaseInstallError::LockInvalid)
    ));
    assert!(fixture.requests.lock().unwrap().is_empty());
    assert!(!fixture.root.path().join("cache").exists());
    assert!(!fixture.root.path().join("evil-output").exists());
}

#[tokio::test]
async fn rejects_github_asset_urls_on_a_non_default_port() {
    let fixture = Fixture::start().await;
    let mut runtime: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&fixture.runtime_lock_path).unwrap()).unwrap();
    runtime["platforms"]["windows-x64"]["archive"]["url"] =
        json!("https://api.github.com:444/repos/acme/runtime/releases/assets/1");
    std::fs::write(
        &fixture.runtime_lock_path,
        serde_json::to_vec(&runtime).unwrap(),
    )
    .unwrap();
    assert!(matches!(
        stage_production_runtime(fixture.request("wrong-port", RuntimePlatform::WindowsX64))
            .await
            .unwrap_err(),
        ProductionStageError::Release(catalyst_release_runtime::ReleaseInstallError::LockInvalid)
    ));
    assert!(fixture.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn rejects_incompatible_exact_locks_before_network_or_cache_mutation() {
    let fixture = Fixture::start().await;
    let mut skills: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&fixture.skill_lock_path).unwrap()).unwrap();
    skills["minimumAppServerVersion"] = json!("9.0.0");
    skills["maximumAppServerVersion"] = json!("10.0.0");
    std::fs::write(
        &fixture.skill_lock_path,
        serde_json::to_vec(&skills).unwrap(),
    )
    .unwrap();
    let request = fixture.request("incompatible-output", RuntimePlatform::WindowsX64);
    assert!(matches!(
        stage_production_runtime(request).await.unwrap_err(),
        ProductionStageError::Release(catalyst_release_runtime::ReleaseInstallError::Incompatible)
    ));
    assert!(fixture.requests.lock().unwrap().is_empty());
    assert!(!fixture.root.path().join("cache").exists());
}

struct Fixture {
    root: TempDir,
    runtime_lock_path: std::path::PathBuf,
    skill_lock_path: std::path::PathBuf,
    server: JoinHandle<()>,
    requests: RequestLog,
}

#[derive(Clone)]
struct FixtureState {
    assets: Arc<HashMap<String, Vec<u8>>>,
    requests: RequestLog,
}

impl Fixture {
    async fn start() -> Self {
        Self::start_for(RuntimePlatform::WindowsX64).await
    }

    async fn start_for(platform: RuntimePlatform) -> Self {
        Self::start_with_executable(platform, None).await
    }

    async fn start_with_executable(
        platform: RuntimePlatform,
        executable_override: Option<&str>,
    ) -> Self {
        let root = tempfile::tempdir().unwrap();
        let signing = SigningKey::from_bytes(&[7; 32]);
        let public_key = signing
            .verifying_key()
            .to_public_key_pem(LineEnding::LF)
            .unwrap();
        let server_binary = b"server".to_vec();
        let provider_catalog = b"catalog".to_vec();
        let (platform_name, native_executable_name) = match platform {
            RuntimePlatform::WindowsX64 => ("windows-x64", "bin/catalyst-app-server.exe"),
            RuntimePlatform::DarwinArm64 => ("darwin-arm64", "bin/catalyst-app-server"),
            RuntimePlatform::DarwinX64 => ("darwin-x64", "bin/catalyst-app-server"),
        };
        let executable_name = executable_override.unwrap_or(native_executable_name);
        let runtime_manifest = canonical_json(json!({
            "schemaVersion": 1,
            "runtimeVersion": "0.1.0-dev.1",
            "platform": platform_name,
            "createdAt": "2026-07-11T00:00:00Z",
            "sourceCommit": "2a0ebb781505a2ff31011518acebb9131a9c1ca8",
            "codexRevision": "b07c6f718cbcc5b99551dfa1175fb569eb0a302f",
            "catalystPackageVersion": "0.1.0",
            "privateSkillBundleFormat": 2,
            "privateProtocolVersion": 37,
            "protocolSchemaDigest": "5165667686fdea2393d5de44195a367eabb7b2fc83d3b9f6f2a1b7501aa19d15",
            "files": [
                {
                    "path": executable_name,
                    "length": server_binary.len(),
                    "sha256": sha256(&server_binary)
                },
                {
                    "path": "provider-catalog.toml",
                    "length": provider_catalog.len(),
                    "sha256": sha256(&provider_catalog)
                }
            ]
        }));
        let runtime_signature = signature("runtime-root", &signing, &runtime_manifest);
        let runtime_archive = runtime_zip(
            executable_name,
            &server_binary,
            &provider_catalog,
            &runtime_manifest,
            &runtime_signature,
        );
        let bundle = b"bundle".to_vec();
        let skill_manifest = canonical_json(json!({
            "schemaVersion": 2,
            "releaseId": "skills-v2026.07.11.1",
            "releaseSequence": 1,
            "createdAt": "2026-07-11T00:00:00Z",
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
        let assets = Arc::new(HashMap::from([
            ("runtime.zip".to_owned(), runtime_archive),
            ("runtime.json".to_owned(), runtime_manifest),
            ("runtime.sig".to_owned(), runtime_signature),
            ("skills.bundle".to_owned(), bundle),
            ("skills.json".to_owned(), skill_manifest),
            ("skills.sig".to_owned(), skill_signature),
        ]));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let app = Router::new()
            .route(
                "/repos/acme/runtime/releases/assets/{id}",
                get(asset_handler),
            )
            .with_state(FixtureState {
                assets: assets.clone(),
                requests: requests.clone(),
            });
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let runtime_lock = RuntimeReleaseLock {
            schema_version: 3,
            signing_key_id: "runtime-root".into(),
            signing_public_key_pem: public_key.clone(),
            platforms: BTreeMap::from([(
                platform,
                RuntimePlatformAssets {
                    release_tag: "runtime-v0.1.0-dev.1".into(),
                    runtime_version: "0.1.0-dev.1".into(),
                    catalyst_package_version: "0.1.0".into(),
                    codex_revision: "b07c6f718cbcc5b99551dfa1175fb569eb0a302f".into(),
                    private_skill_bundle_format: 2,
                    private_protocol_version: 37,
                    protocol_schema_digest:
                        "5165667686fdea2393d5de44195a367eabb7b2fc83d3b9f6f2a1b7501aa19d15".into(),
                    source_commit: "2a0ebb781505a2ff31011518acebb9131a9c1ca8".into(),
                    archive: asset(&base_url, &assets, "runtime.zip"),
                    manifest: asset(&base_url, &assets, "runtime.json"),
                    signature: asset(&base_url, &assets, "runtime.sig"),
                },
            )]),
        };
        let skill_lock = SkillReleaseLock {
            schema_version: 2,
            release_id: "skills-v2026.07.11.1".into(),
            release_sequence: 1,
            bundle_format_version: 2,
            minimum_app_server_version: "0.1.0".into(),
            maximum_app_server_version: "0.1.0".into(),
            minimum_private_protocol_version: 37,
            maximum_private_protocol_version: 37,
            bundle: asset(&base_url, &assets, "skills.bundle"),
            manifest: asset(&base_url, &assets, "skills.json"),
        };
        let runtime_lock_path = root.path().join("runtime.lock.json");
        let skill_lock_path = root.path().join("skills.lock.json");
        std::fs::write(
            &runtime_lock_path,
            serde_json::to_vec(&runtime_lock).unwrap(),
        )
        .unwrap();
        std::fs::write(&skill_lock_path, serde_json::to_vec(&skill_lock).unwrap()).unwrap();
        Self {
            root,
            runtime_lock_path,
            skill_lock_path,
            server,
            requests,
        }
    }

    fn request(&self, output: &str, platform: RuntimePlatform) -> ProductionStageRequest {
        ProductionStageRequest {
            runtime_lock_path: self.runtime_lock_path.clone(),
            skill_lock_path: self.skill_lock_path.clone(),
            platform,
            cache_root: self.root.path().join("cache"),
            output_root: self.root.path().join(output),
            release_token: Some("fixture-secret".into()),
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
        format!("/repos/acme/runtime/releases/assets/{id}"),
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

fn asset(base: &str, assets: &HashMap<String, Vec<u8>>, name: &str) -> AssetLock {
    let bytes = &assets[name];
    AssetLock {
        url: format!(
            "{base}/repos/acme/runtime/releases/assets/{}",
            asset_id(name)
        ),
        length: bytes.len() as u64,
        sha256: sha256(bytes),
    }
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

fn signature(key: &str, signing: &SigningKey, manifest: &[u8]) -> Vec<u8> {
    canonical_json(json!({
        "keyId": key,
        "signature": URL_SAFE_NO_PAD.encode(signing.sign(manifest).to_bytes())
    }))
}

fn canonical_json(value: serde_json::Value) -> Vec<u8> {
    let mut bytes = serde_json::to_vec_pretty(&value).unwrap();
    bytes.push(b'\n');
    bytes
}

fn runtime_zip(
    executable_name: &str,
    binary: &[u8],
    provider_catalog: &[u8],
    manifest: &[u8],
    signature: &[u8],
) -> Vec<u8> {
    let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().unix_permissions(0o755);
    archive.start_file(executable_name, options).unwrap();
    archive.write_all(binary).unwrap();
    archive
        .start_file("provider-catalog.toml", options)
        .unwrap();
    archive.write_all(provider_catalog).unwrap();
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

fn content_id<const N: usize>(assets: [&AssetLock; N]) -> String {
    let mut digest = Sha256::new();
    digest.update(b"catalyst-dev-cache-content-v2\0");
    for asset in assets {
        digest.update(asset.length.to_le_bytes());
        digest.update(asset.sha256.as_bytes());
        digest.update([0]);
    }
    hex::encode(digest.finalize())
}

fn tree_digest(root: &std::path::Path) -> String {
    fn visit(root: &std::path::Path, path: &std::path::Path, digest: &mut Sha256) {
        let mut entries = std::fs::read_dir(path)
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let relative = entry.path().strip_prefix(root).unwrap().to_path_buf();
            digest.update(relative.to_string_lossy().replace('\\', "/").as_bytes());
            if entry.file_type().unwrap().is_dir() {
                visit(root, &entry.path(), digest);
            } else {
                digest.update(std::fs::read(entry.path()).unwrap());
            }
        }
    }
    let mut digest = Sha256::new();
    visit(root, root, &mut digest);
    hex::encode(digest.finalize())
}

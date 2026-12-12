use std::collections::{BTreeMap, HashMap};
use std::io::{Cursor, Write};
use std::path::PathBuf;
use std::sync::Arc;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::routing::get;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;

use catalyst_release_runtime::{
    AssetLock, DevPreparedRuntime, DevUpdateError, DevUpdateProgress, DevUpdateRequest,
    RuntimePlatform, RuntimePlatformAssets, RuntimeReleaseLock, SkillReleaseLock,
    prepare_dev_runtime, prepare_runtime, resolve_active_dev_runtime, validate_dev_trust_locks,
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

#[test]
fn public_dev_update_contracts_are_safe_and_stable() {
    let runtime_trust: RuntimeReleaseLock =
        serde_json::from_str(include_str!("fixtures/runtime-lock.json")).unwrap();
    let skill_trust: SkillReleaseLock =
        serde_json::from_str(include_str!("fixtures/skill-lock.json")).unwrap();
    let request = DevUpdateRequest {
        repository: "acme/catalyst-runtime".to_string(),
        api_base: "https://api.github.com".to_string(),
        token: "github_pat_super_secret".to_string(),
        draft_tag: None,
        platform: RuntimePlatform::WindowsX64,
        cache_root: PathBuf::from("/tmp/catalyst-runtime"),
        runtime_trust: runtime_trust.clone(),
        skill_trust: skill_trust.clone(),
    };

    let debug = format!("{request:?}");
    assert!(debug.contains("[REDACTED]"));
    assert!(!debug.contains("github_pat_super_secret"));

    let prepared = DevPreparedRuntime {
        status: "ready",
        updated: true,
        runtime_version: "0.1.0-dev.2".to_string(),
        skill_release_id: "skills-v2026.07.12.2".to_string(),
        app_server: PathBuf::from("/tmp/runtime/bin/catalyst-app-server"),
        private_skills_release: PathBuf::from("/tmp/runtime/skills/release"),
    };
    assert_eq!(
        serde_json::to_value(prepared).unwrap(),
        json!({
            "status": "ready",
            "updated": true,
            "runtimeVersion": "0.1.0-dev.2",
            "skillReleaseId": "skills-v2026.07.12.2",
            "appServer": "/tmp/runtime/bin/catalyst-app-server",
            "privateSkillsRelease": "/tmp/runtime/skills/release"
        })
    );

    assert_eq!(
        DevUpdateError::CompatiblePairMissing.code(),
        "dev_release_compatible_pair_missing"
    );
    assert_eq!(
        DevUpdateError::UnsupportedPlatform.code(),
        "dev_release_platform_unsupported"
    );
    assert_eq!(
        DevUpdateError::RequestInvalid.code(),
        "dev_update_request_invalid"
    );
    assert_eq!(
        DevUpdateError::DiscoveryFailed.code(),
        "dev_release_discovery_failed"
    );
    assert_eq!(
        DevUpdateError::CandidateInvalid.code(),
        "dev_release_candidate_invalid"
    );
    assert_eq!(
        DevUpdateError::ActiveCacheInvalid.code(),
        "dev_active_cache_invalid"
    );
    assert_eq!(
        DevUpdateError::PreparationFailed.code(),
        "dev_runtime_preparation_failed"
    );
    assert_eq!(
        DevUpdateError::RollbackRejected.code(),
        "dev_release_rollback_rejected"
    );

    assert_eq!(
        serde_json::to_value(DevUpdateProgress::Downloading {
            asset: "runtime archive".to_string(),
            received: 5,
            total: 10,
        })
        .unwrap(),
        json!({
            "event": "downloading",
            "asset": "runtime archive",
            "received": 5,
            "total": 10
        })
    );
    assert_eq!(
        serde_json::to_value(DevUpdateProgress::Selected {
            runtime: "0.1.0-dev.2".to_string(),
            skills: "skills-v2026.07.12.2".to_string(),
        })
        .unwrap(),
        json!({
            "event": "selected",
            "runtime": "0.1.0-dev.2",
            "skills": "skills-v2026.07.12.2"
        })
    );

    fn assert_prepare_api<F>(_future: F) {}
    assert_prepare_api(prepare_dev_runtime(request, |_| {}));

    assert_eq!(
        validate_dev_trust_locks(&runtime_trust, &skill_trust),
        Ok(())
    );
    let mut invalid_runtime = runtime_trust.clone();
    invalid_runtime.schema_version = 99;
    assert_eq!(
        validate_dev_trust_locks(&invalid_runtime, &skill_trust),
        Err(DevUpdateError::CandidateInvalid)
    );
    let mut invalid_skills = skill_trust.clone();
    invalid_skills.bundle.length = 0;
    assert_eq!(
        validate_dev_trust_locks(&runtime_trust, &invalid_skills),
        Err(DevUpdateError::CandidateInvalid)
    );
}

#[tokio::test]
async fn fast_path_skips_tree_hash_and_extra_file_checks() {
    let fixture = InstalledDevFixture::new().await;
    std::fs::write(fixture.runtime_root.join(".DS_Store"), b"metadata").unwrap();
    std::fs::write(
        fixture.runtime_root.join("lib/declared.dat"),
        b"corrupted after activation",
    )
    .unwrap();

    let prepared = resolve_active_dev_runtime(&fixture.request()).unwrap();

    assert_eq!(prepared.app_server, fixture.app_server);
    assert_eq!(prepared.private_skills_release, fixture.skill_root);
    assert!(prepared.app_server.is_absolute());
    assert!(prepared.private_skills_release.is_absolute());
    assert!(!prepared.updated);
}

#[tokio::test]
async fn fast_path_rejects_pointer_traversal_and_non_lowercase_content_ids() {
    let fixture = InstalledDevFixture::new().await;
    fixture.mutate_pointer(|pointer| pointer["runtimeContentId"] = json!("../escape"));
    assert_eq!(
        resolve_active_dev_runtime(&fixture.request()).unwrap_err(),
        DevUpdateError::ActiveCacheInvalid
    );

    let fixture = InstalledDevFixture::new().await;
    fixture.mutate_pointer(|pointer| pointer["runtimeContentId"] = json!("A".repeat(64)));
    assert_eq!(
        resolve_active_dev_runtime(&fixture.request()).unwrap_err(),
        DevUpdateError::ActiveCacheInvalid
    );

    let fixture = InstalledDevFixture::new().await;
    fixture.mutate_pointer(|pointer| pointer["unexpectedField"] = json!(true));
    assert_eq!(
        resolve_active_dev_runtime(&fixture.request()).unwrap_err(),
        DevUpdateError::ActiveCacheInvalid
    );
}

#[cfg(unix)]
#[tokio::test]
async fn fast_path_rejects_symlink_entrypoint_and_skill_bundle() {
    use std::os::unix::fs::symlink;

    let fixture = InstalledDevFixture::new().await;
    let app_server = fixture.app_server.clone();
    std::fs::remove_file(&app_server).unwrap();
    symlink("../lib/declared.dat", &app_server).unwrap();
    assert_eq!(
        resolve_active_dev_runtime(&fixture.request()).unwrap_err(),
        DevUpdateError::ActiveCacheInvalid
    );

    let fixture = InstalledDevFixture::new().await;
    let bundle = fixture.skill_root.join("private-skills.bundle");
    std::fs::remove_file(&bundle).unwrap();
    symlink("private-skills-manifest.json", &bundle).unwrap();
    assert_eq!(
        resolve_active_dev_runtime(&fixture.request()).unwrap_err(),
        DevUpdateError::ActiveCacheInvalid
    );
}

#[tokio::test]
async fn fast_path_rejects_missing_or_wrong_platform_entrypoint() {
    let fixture = InstalledDevFixture::new().await;
    std::fs::remove_file(&fixture.app_server).unwrap();
    assert_eq!(
        resolve_active_dev_runtime(&fixture.request()).unwrap_err(),
        DevUpdateError::ActiveCacheInvalid
    );

    let fixture = InstalledDevFixture::new().await;
    let wrong = fixture.runtime_root.join("bin/catalyst-app-server");
    std::fs::rename(&fixture.app_server, wrong).unwrap();
    fixture.mutate_runtime_manifest(|manifest| {
        manifest["files"][0]["path"] = json!("bin/catalyst-app-server");
    });
    assert_eq!(
        resolve_active_dev_runtime(&fixture.request()).unwrap_err(),
        DevUpdateError::ActiveCacheInvalid
    );
}

#[cfg(unix)]
#[tokio::test]
async fn fast_path_rejects_non_executable_macos_entrypoint() {
    use std::os::unix::fs::PermissionsExt;

    let fixture = InstalledDevFixture::new().await;
    let mac_server = fixture.runtime_root.join("bin/catalyst-app-server");
    std::fs::rename(&fixture.app_server, &mac_server).unwrap();
    std::fs::set_permissions(&mac_server, std::fs::Permissions::from_mode(0o644)).unwrap();
    fixture.mutate_runtime_manifest(|manifest| {
        manifest["platform"] = json!("darwin-arm64");
        manifest["files"][0]["path"] = json!("bin/catalyst-app-server");
    });
    let mut request = fixture.request();
    request.platform = RuntimePlatform::DarwinArm64;

    assert_eq!(
        resolve_active_dev_runtime(&request).unwrap_err(),
        DevUpdateError::ActiveCacheInvalid
    );
}

#[tokio::test]
async fn fast_path_rejects_a_missing_skill_bundle_or_a_rewritten_manifest() {
    let fixture = InstalledDevFixture::new().await;
    std::fs::remove_file(fixture.skill_root.join("private-skills.bundle")).unwrap();
    assert_eq!(
        resolve_active_dev_runtime(&fixture.request()).unwrap_err(),
        DevUpdateError::ActiveCacheInvalid
    );

    let fixture = InstalledDevFixture::new().await;
    std::fs::write(
        fixture.runtime_root.join("runtime-manifest.sig"),
        b"{\"keyId\":\"runtime-root\",\"signature\":\"AA\"}\n",
    )
    .unwrap();
    assert_eq!(
        resolve_active_dev_runtime(&fixture.request()).unwrap_err(),
        DevUpdateError::ActiveCacheInvalid
    );

    // The fast path re-reads the installed manifest and compares its digest to
    // the active pointer, so a rewritten manifest is what it catches.
    let fixture = InstalledDevFixture::new().await;
    std::fs::write(
        fixture.skill_root.join("private-skills-manifest.json"),
        b"{\"schemaVersion\":2}",
    )
    .unwrap();
    assert_eq!(
        resolve_active_dev_runtime(&fixture.request()).unwrap_err(),
        DevUpdateError::ActiveCacheInvalid
    );
}

#[tokio::test]
async fn fast_path_rejects_manifest_hash_and_signed_identity_mismatches() {
    let fixture = InstalledDevFixture::new().await;
    fixture.mutate_pointer(|pointer| pointer["runtimeManifestSha256"] = json!("0".repeat(64)));
    assert_eq!(
        resolve_active_dev_runtime(&fixture.request()).unwrap_err(),
        DevUpdateError::ActiveCacheInvalid
    );

    let fixture = InstalledDevFixture::new().await;
    fixture.replace_signed_runtime_identity("0.1.0-dev.99");
    assert_eq!(
        resolve_active_dev_runtime(&fixture.request()).unwrap_err(),
        DevUpdateError::ActiveCacheInvalid
    );

    let fixture = InstalledDevFixture::new().await;
    fixture.replace_skill_identity("skills-v2026.07.12.99");
    assert_eq!(
        resolve_active_dev_runtime(&fixture.request()).unwrap_err(),
        DevUpdateError::ActiveCacheInvalid
    );
}

struct InstalledDevFixture {
    _cache: TempDir,
    runtime_root: PathBuf,
    skill_root: PathBuf,
    app_server: PathBuf,
    runtime_trust: RuntimeReleaseLock,
    skill_trust: SkillReleaseLock,
    signing: SigningKey,
}

impl InstalledDevFixture {
    async fn new() -> Self {
        let source = ReleaseSource::start().await;
        let cache = tempfile::tempdir().unwrap();
        let prepared = prepare_runtime(
            &source.runtime_lock,
            &source.skill_lock,
            RuntimePlatform::WindowsX64,
            cache.path(),
        )
        .await
        .unwrap();
        source.server.abort();
        let runtime_root = prepared
            .app_server
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();
        let skill_root = prepared.private_skills_release.clone();
        Self {
            _cache: cache,
            runtime_root,
            skill_root,
            app_server: prepared.app_server,
            runtime_trust: source.runtime_lock,
            skill_trust: source.skill_lock,
            signing: source.signing,
        }
    }

    fn request(&self) -> DevUpdateRequest {
        DevUpdateRequest {
            repository: "acme/catalyst-runtime".to_string(),
            api_base: "https://api.github.com".to_string(),
            token: "unused-offline-token".to_string(),
            draft_tag: None,
            platform: RuntimePlatform::WindowsX64,
            cache_root: self._cache.path().to_path_buf(),
            runtime_trust: self.runtime_trust.clone(),
            skill_trust: self.skill_trust.clone(),
        }
    }

    fn mutate_pointer(&self, mutate: impl FnOnce(&mut serde_json::Value)) {
        let path = self._cache.path().join("active-release.json");
        let mut pointer: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        mutate(&mut pointer);
        std::fs::write(path, canonical_json(pointer)).unwrap();
    }

    fn replace_signed_runtime_identity(&self, runtime_version: &str) {
        self.mutate_runtime_manifest(|manifest| {
            manifest["runtimeVersion"] = json!(runtime_version);
        });
    }

    fn mutate_runtime_manifest(&self, mutate: impl FnOnce(&mut serde_json::Value)) {
        let manifest_path = self.runtime_root.join("runtime-manifest.json");
        let mut manifest: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&manifest_path).unwrap()).unwrap();
        mutate(&mut manifest);
        let bytes = canonical_json(manifest);
        std::fs::write(&manifest_path, &bytes).unwrap();
        std::fs::write(
            self.runtime_root.join("runtime-manifest.sig"),
            signature_document("runtime-root", &self.signing, &bytes),
        )
        .unwrap();
        self.mutate_pointer(|pointer| pointer["runtimeManifestSha256"] = json!(sha256(&bytes)));
    }

    /// Rewrite the installed Skill manifest's identity and re-point the active
    /// pointer at it, so the release still hangs together internally.
    fn replace_skill_identity(&self, release_id: &str) {
        let manifest_path = self.skill_root.join("private-skills-manifest.json");
        let mut manifest: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&manifest_path).unwrap()).unwrap();
        manifest["releaseId"] = json!(release_id);
        let bytes = canonical_json(manifest);
        std::fs::write(&manifest_path, &bytes).unwrap();
        self.mutate_pointer(|pointer| pointer["skillManifestSha256"] = json!(sha256(&bytes)));
    }
}

struct ReleaseSource {
    runtime_lock: RuntimeReleaseLock,
    skill_lock: SkillReleaseLock,
    signing: SigningKey,
    server: JoinHandle<()>,
}

impl ReleaseSource {
    async fn start() -> Self {
        let signing = SigningKey::from_bytes(&[19; 32]);
        let public_key = signing
            .verifying_key()
            .to_public_key_pem(LineEnding::LF)
            .unwrap();
        let app_server = b"server".to_vec();
        let declared = b"declared-data".to_vec();
        let runtime_manifest = canonical_json(json!({
            "schemaVersion": 1,
            "runtimeVersion": "0.1.0-dev.1",
            "platform": "windows-x64",
            "createdAt": "2026-07-11T00:00:00Z",
            "sourceCommit": "2a0ebb781505a2ff31011518acebb9131a9c1ca8",
            "codexRevision": "b07c6f718cbcc5b99551dfa1175fb569eb0a302f",
            "catalystPackageVersion": "0.1.0",
            "privateSkillBundleFormat": 2,
            "privateProtocolVersion": 37,
            "protocolSchemaDigest": "5165667686fdea2393d5de44195a367eabb7b2fc83d3b9f6f2a1b7501aa19d15",
            "files": [
                {"path": "bin/catalyst-app-server.exe", "length": app_server.len(), "sha256": sha256(&app_server)},
                {"path": "lib/declared.dat", "length": declared.len(), "sha256": sha256(&declared)}
            ]
        }));
        let runtime_signature = signature_document("runtime-root", &signing, &runtime_manifest);
        let runtime_archive = runtime_zip(
            &app_server,
            &declared,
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
        let skill_signature = signature_document("skills-root", &signing, &skill_manifest);
        let assets = Arc::new(HashMap::from([
            ("runtime.zip".to_string(), runtime_archive),
            ("runtime.json".to_string(), runtime_manifest),
            ("runtime.sig".to_string(), runtime_signature),
            ("skills.bundle".to_string(), bundle),
            ("skills.json".to_string(), skill_manifest),
            ("skills.sig".to_string(), skill_signature),
        ]));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let application = Router::new()
            .route("/{name}", get(asset_handler))
            .with_state(assets.clone());
        let server = tokio::spawn(async move {
            axum::serve(listener, application).await.unwrap();
        });
        let runtime_lock = RuntimeReleaseLock {
            schema_version: 3,
            signing_key_id: "runtime-root".to_string(),
            signing_public_key_pem: public_key.clone(),
            platforms: BTreeMap::from([(
                RuntimePlatform::WindowsX64,
                RuntimePlatformAssets {
                    release_tag: "runtime-v0.1.0-dev.1".to_string(),
                    runtime_version: "0.1.0-dev.1".to_string(),
                    catalyst_package_version: "0.1.0".to_string(),
                    codex_revision: "b07c6f718cbcc5b99551dfa1175fb569eb0a302f".to_string(),
                    private_skill_bundle_format: 2,
                    private_protocol_version: 37,
                    protocol_schema_digest:
                        "5165667686fdea2393d5de44195a367eabb7b2fc83d3b9f6f2a1b7501aa19d15"
                            .to_string(),
                    source_commit: "2a0ebb781505a2ff31011518acebb9131a9c1ca8".to_string(),
                    archive: asset(&base_url, &assets, "runtime.zip"),
                    manifest: asset(&base_url, &assets, "runtime.json"),
                    signature: asset(&base_url, &assets, "runtime.sig"),
                },
            )]),
        };
        let skill_lock = SkillReleaseLock {
            schema_version: 2,
            release_id: "skills-v2026.07.11.1".to_string(),
            release_sequence: 1,
            bundle_format_version: 2,
            minimum_app_server_version: "0.1.0".to_string(),
            maximum_app_server_version: "0.1.0".to_string(),
            minimum_private_protocol_version: 37,
            maximum_private_protocol_version: 37,
            bundle: asset(&base_url, &assets, "skills.bundle"),
            manifest: asset(&base_url, &assets, "skills.json"),
        };
        Self {
            runtime_lock,
            skill_lock,
            signing,
            server,
        }
    }
}

async fn asset_handler(
    AxumPath(name): AxumPath<String>,
    State(assets): State<Arc<HashMap<String, Vec<u8>>>>,
) -> Result<Bytes, StatusCode> {
    assets
        .get(&name)
        .cloned()
        .map(Bytes::from)
        .ok_or(StatusCode::NOT_FOUND)
}

fn asset(base_url: &str, assets: &HashMap<String, Vec<u8>>, name: &str) -> AssetLock {
    let bytes = &assets[name];
    AssetLock {
        url: format!("{base_url}/{name}"),
        length: bytes.len() as u64,
        sha256: sha256(bytes),
    }
}

fn signature_document(key_id: &str, signing: &SigningKey, manifest: &[u8]) -> Vec<u8> {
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

fn runtime_zip(app_server: &[u8], declared: &[u8], manifest: &[u8], signature: &[u8]) -> Vec<u8> {
    let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default();
    archive
        .start_file("bin/catalyst-app-server.exe", options)
        .unwrap();
    archive.write_all(app_server).unwrap();
    archive.start_file("lib/declared.dat", options).unwrap();
    archive.write_all(declared).unwrap();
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

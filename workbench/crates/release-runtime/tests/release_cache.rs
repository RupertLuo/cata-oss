use std::collections::{BTreeMap, HashMap};
use std::io::{Cursor, Write};
use std::path::Path;
use std::sync::Arc;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::routing::get;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use catalyst_release_runtime::{
    AssetLock, RuntimePlatform, RuntimePlatformAssets, RuntimeReleaseLock, SkillReleaseLock,
    prepare_runtime,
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
fn runtime_lock_selects_each_supported_platform() {
    let lock: RuntimeReleaseLock = serde_json::from_str(include_str!("fixtures/runtime-lock.json"))
        .expect("runtime lock parses");

    assert_eq!(
        lock.platform(RuntimePlatform::WindowsX64)
            .expect("windows asset")
            .archive
            .length,
        10
    );
    assert_eq!(
        lock.platform(RuntimePlatform::WindowsX64)
            .expect("windows asset")
            .source_commit,
        "2a0ebb781505a2ff31011518acebb9131a9c1ca8"
    );
    assert_eq!(
        lock.platform(RuntimePlatform::DarwinArm64)
            .expect("darwin arm64 asset")
            .source_commit,
        "840efcd5cc288e2c7361150822c75a037895ed14"
    );
    assert!(lock.platform(RuntimePlatform::DarwinArm64).is_some());
    assert!(lock.platform(RuntimePlatform::DarwinX64).is_some());
}

#[tokio::test]
async fn incomplete_locks_fail_before_downloading() {
    let runtime: RuntimeReleaseLock =
        serde_json::from_str(include_str!("fixtures/runtime-lock.json")).unwrap();
    let mut skill: SkillReleaseLock =
        serde_json::from_str(include_str!("fixtures/skill-lock.json")).unwrap();
    skill.bundle.sha256 = "not-a-sha256".to_string();

    let error = prepare_runtime(
        &runtime,
        &skill,
        RuntimePlatform::WindowsX64,
        Path::new("unused-cache"),
    )
    .await
    .unwrap_err();

    assert_eq!(error.code(), "release_lock_invalid");
}

#[tokio::test]
async fn malformed_platform_source_commit_fails_before_downloading() {
    let fixture = ReleaseFixture::start().await;
    let root = tempfile::tempdir().unwrap();
    let cache = root.path().join("unused-cache");
    let mut runtime = fixture.runtime_lock.clone();
    runtime
        .platforms
        .get_mut(&RuntimePlatform::WindowsX64)
        .unwrap()
        .source_commit = "not-a-git-revision".to_string();

    let error = prepare_runtime(
        &runtime,
        &fixture.skill_lock,
        RuntimePlatform::WindowsX64,
        &cache,
    )
    .await
    .unwrap_err();

    assert_eq!(error.code(), "release_lock_invalid");
    assert!(!cache.exists());
}

#[tokio::test]
async fn downloads_verifies_and_preserves_last_known_good() {
    let fixture = ReleaseFixture::start().await;
    let cache = tempfile::tempdir().unwrap();

    let prepared = prepare_runtime(
        &fixture.runtime_lock,
        &fixture.skill_lock,
        RuntimePlatform::WindowsX64,
        cache.path(),
    )
    .await
    .expect("valid releases install");

    assert!(prepared.app_server.is_absolute());
    assert_eq!(std::fs::read(&prepared.app_server).unwrap(), b"server");
    assert!(prepared.provider_catalog.as_ref().unwrap().is_absolute());
    assert_eq!(
        std::fs::read(prepared.provider_catalog.as_ref().unwrap()).unwrap(),
        b"catalog"
    );
    assert!(prepared.private_skills_release.is_absolute());
    assert_eq!(prepared.runtime_version, "0.1.0-dev.1");
    assert_eq!(prepared.skill_release_sequence, 1);
    let active_before = std::fs::read(cache.path().join("active-release.json")).unwrap();

    // Without a signature, a rejected Skill Release is one whose recorded digest
    // does not match the asset behind it.
    let mut rejected = fixture.skill_lock.clone();
    rejected.manifest = fixture.asset("bad-skills.json");
    let error = prepare_runtime(
        &fixture.runtime_lock,
        &rejected,
        RuntimePlatform::WindowsX64,
        cache.path(),
    )
    .await
    .unwrap_err();

    assert_eq!(error.code(), "release_manifest_invalid");
    assert_eq!(
        std::fs::read(cache.path().join("active-release.json")).unwrap(),
        active_before
    );

    let mut truncated = fixture.runtime_lock.clone();
    truncated
        .platforms
        .get_mut(&RuntimePlatform::WindowsX64)
        .unwrap()
        .archive
        .length += 1;
    let error = prepare_runtime(
        &truncated,
        &fixture.skill_lock,
        RuntimePlatform::WindowsX64,
        cache.path(),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "release_integrity_failed");
    assert_eq!(
        std::fs::read(cache.path().join("active-release.json")).unwrap(),
        active_before
    );

    fixture.server.abort();
    let cached = prepare_runtime(
        &fixture.runtime_lock,
        &fixture.skill_lock,
        RuntimePlatform::WindowsX64,
        cache.path(),
    )
    .await
    .expect("a verified content-addressed release remains usable offline");
    assert_eq!(cached.app_server, prepared.app_server);
    assert_eq!(
        cached.private_skills_release,
        prepared.private_skills_release
    );
}

#[tokio::test]
async fn rejects_incompatible_skill_release_before_downloading() {
    let fixture = ReleaseFixture::start().await;
    let cache = tempfile::tempdir().unwrap();
    let mut incompatible = fixture.skill_lock.clone();
    incompatible.minimum_app_server_version = "9.0.0".to_string();

    let error = prepare_runtime(
        &fixture.runtime_lock,
        &incompatible,
        RuntimePlatform::WindowsX64,
        cache.path(),
    )
    .await
    .unwrap_err();

    assert_eq!(error.code(), "release_incompatible");
    assert!(!cache.path().join("active-release.json").exists());
}

#[tokio::test]
async fn rejects_signed_runtime_manifest_from_another_source_commit() {
    let fixture = ReleaseFixture::start().await;
    let cache = tempfile::tempdir().unwrap();
    let mut wrong_source = fixture.runtime_lock.clone();
    wrong_source
        .platforms
        .get_mut(&RuntimePlatform::WindowsX64)
        .unwrap()
        .source_commit = "cccccccccccccccccccccccccccccccccccccccc".to_string();

    let error = prepare_runtime(
        &wrong_source,
        &fixture.skill_lock,
        RuntimePlatform::WindowsX64,
        cache.path(),
    )
    .await
    .unwrap_err();

    assert_eq!(error.code(), "release_manifest_invalid");
}

struct ReleaseFixture {
    _root: TempDir,
    base_url: String,
    assets: Arc<HashMap<String, Vec<u8>>>,
    runtime_lock: RuntimeReleaseLock,
    skill_lock: SkillReleaseLock,
    server: JoinHandle<()>,
}

impl ReleaseFixture {
    async fn start() -> Self {
        let root = tempfile::tempdir().unwrap();
        let signing = SigningKey::from_bytes(&[7; 32]);
        let public_key = signing
            .verifying_key()
            .to_public_key_pem(LineEnding::LF)
            .unwrap();

        let app_server = b"server".to_vec();
        let provider_catalog = b"catalog".to_vec();
        let runtime_manifest = canonical_json(json!({
            "schemaVersion": 1,
            "runtimeVersion": "0.1.0-dev.1",
            "platform": "windows-x64",
            "createdAt": "2026-07-11T00:00:00Z",
            "sourceCommit": "2a0ebb781505a2ff31011518acebb9131a9c1ca8",
            "codexRevision": "b07c6f718cbcc5b99551dfa1175fb569eb0a302f",
            "privateSkillBundleFormat": 2,
            "privateProtocolVersion": 37,
            "protocolSchemaDigest": "5165667686fdea2393d5de44195a367eabb7b2fc83d3b9f6f2a1b7501aa19d15",
            "files": [
                {
                    "path": "bin/catalyst-app-server.exe",
                    "length": app_server.len(),
                    "sha256": sha256(&app_server)
                },
                {
                    "path": "provider-catalog.toml",
                    "length": provider_catalog.len(),
                    "sha256": sha256(&provider_catalog)
                }
            ]
        }));
        let runtime_signature = signature_document("runtime-root", &signing, &runtime_manifest);
        let runtime_archive = runtime_zip(
            &app_server,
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
        let skill_signature = signature_document("skills-root", &signing, &skill_manifest);

        let assets = Arc::new(HashMap::from([
            ("runtime.zip".to_string(), runtime_archive),
            ("runtime.json".to_string(), runtime_manifest),
            ("runtime.sig".to_string(), runtime_signature),
            ("skills.bundle".to_string(), bundle),
            ("skills.json".to_string(), skill_manifest),
            ("skills.sig".to_string(), skill_signature),
            (
                "bad-skills.json".to_string(),
                b"{\"schemaVersion\":2}
"
                .to_vec(),
            ),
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
            _root: root,
            base_url,
            assets,
            runtime_lock,
            skill_lock,
            server,
        }
    }

    fn asset(&self, name: &str) -> AssetLock {
        asset(&self.base_url, &self.assets, name)
    }
}

impl Drop for ReleaseFixture {
    fn drop(&mut self) {
        self.server.abort();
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

fn runtime_zip(
    app_server: &[u8],
    provider_catalog: &[u8],
    manifest: &[u8],
    signature: &[u8],
) -> Vec<u8> {
    let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default();
    archive
        .start_file("bin/catalyst-app-server.exe", options)
        .unwrap();
    archive.write_all(app_server).unwrap();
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

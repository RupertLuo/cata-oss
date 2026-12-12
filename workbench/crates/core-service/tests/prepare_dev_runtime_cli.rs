use std::process::Command;

const CONFIG_EXIT: i32 = 20;
const AUTH_EXIT: i32 = 21;

fn binary() -> Command {
    Command::new(env!("CARGO_BIN_EXE_catalyst-core-service"))
}

#[test]
fn help_exposes_preparation_without_a_token_argument() {
    let output = binary()
        .args(["prepare-dev-runtime", "--help"])
        .output()
        .unwrap();

    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(stdout.contains("--repository"));
    assert!(stdout.contains("--api-base"));
    assert!(stdout.contains("https://api.github.com"));
    assert!(stdout.contains("--runtime-lock"));
    assert!(stdout.contains("--skill-lock"));
    assert!(stdout.contains("--runtime-cache"));
    assert!(stdout.contains("--draft-tag"));
    assert!(stdout.contains("--json"));
    assert!(!stdout.to_ascii_lowercase().contains("token"));
    assert!(!stdout.contains("CATALYST_RELEASE_TOKEN"));
}

#[test]
fn missing_environment_token_is_an_auth_failure_with_empty_stdout() {
    let temp = tempfile::tempdir().unwrap();
    let output = binary()
        .args([
            "prepare-dev-runtime",
            "--repository",
            "acme/runtime",
            "--runtime-lock",
            temp.path().join("runtime.json").to_str().unwrap(),
            "--skill-lock",
            temp.path().join("skills.json").to_str().unwrap(),
            "--runtime-cache",
            temp.path().join("cache").to_str().unwrap(),
            "--json",
        ])
        .env_remove("CATALYST_RELEASE_TOKEN")
        .output()
        .unwrap();

    assert_eq!(output.status.code(), Some(AUTH_EXIT));
    assert!(output.stdout.is_empty());
    assert_eq!(
        String::from_utf8(output.stderr).unwrap(),
        "development Runtime preparation failed (authentication)\n"
    );
}

#[test]
fn malformed_lock_is_a_config_failure_without_echoing_its_contents() {
    let temp = tempfile::tempdir().unwrap();
    let runtime_lock = temp.path().join("runtime.json");
    let skill_lock = temp.path().join("skills.json");
    std::fs::write(&runtime_lock, b"not-json-secret-material").unwrap();
    std::fs::write(&skill_lock, b"{}").unwrap();

    let output = binary()
        .args([
            "prepare-dev-runtime",
            "--repository",
            "acme/runtime",
            "--runtime-lock",
            runtime_lock.to_str().unwrap(),
            "--skill-lock",
            skill_lock.to_str().unwrap(),
            "--runtime-cache",
            temp.path().join("cache").to_str().unwrap(),
            "--json",
        ])
        .env("CATALYST_RELEASE_TOKEN", "github_pat_should_never_escape")
        .output()
        .unwrap();

    assert_eq!(output.status.code(), Some(CONFIG_EXIT));
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert_eq!(
        stderr,
        "development Runtime preparation failed (configuration)\n"
    );
    assert!(!stderr.contains("github_pat_should_never_escape"));
    assert!(!stderr.contains("not-json-secret-material"));
}

#[cfg(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(target_os = "windows", target_arch = "x86_64")
))]
mod successful_fixture {
    use std::collections::{BTreeMap, HashMap};
    use std::io::{Cursor, Write};
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use axum::Router;
    use axum::body::Bytes;
    use axum::extract::{Path as AxumPath, State};
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::get;
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use catalyst_release_runtime::{
        AssetLock, RuntimePlatform, RuntimePlatformAssets, RuntimeReleaseLock, SkillReleaseLock,
    };
    use ed25519_dalek::pkcs8::EncodePublicKey;
    use ed25519_dalek::pkcs8::spki::der::pem::LineEnding;
    use ed25519_dalek::{Signer, SigningKey};
    use serde::Deserialize;
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use tokio::net::TcpListener;
    use zip::ZipWriter;
    use zip::write::SimpleFileOptions;

    use super::binary;

    const TOKEN: &str = "github_pat_fixture_secret";
    const RUNTIME_VERSION: &str = "0.1.0-dev.2";
    const RUNTIME_TAG: &str = "runtime-v0.1.0-dev.2";
    const SKILL_TAG: &str = "skills-v2026.07.12.2";

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct StrictPreparedRuntime {
        status: String,
        updated: bool,
        runtime_version: String,
        skill_release_id: String,
        app_server: PathBuf,
        private_skills_release: PathBuf,
    }

    struct CliFixture {
        api_base: String,
        runtime_lock: RuntimeReleaseLock,
        skill_lock: SkillReleaseLock,
        requests: Arc<AtomicUsize>,
        server: tokio::task::JoinHandle<()>,
    }

    #[derive(Clone)]
    struct FixtureState {
        responses: Arc<HashMap<String, Vec<u8>>>,
        requests: Arc<AtomicUsize>,
    }

    impl Drop for CliFixture {
        fn drop(&mut self) {
            self.server.abort();
        }
    }

    impl CliFixture {
        async fn start() -> Self {
            let signing = SigningKey::from_bytes(&[23; 32]);
            let public_key = signing
                .verifying_key()
                .to_public_key_pem(LineEnding::LF)
                .unwrap();
            let app_server = b"fixture-app-server".to_vec();
            let runtime_manifest = canonical_json(json!({
                "schemaVersion": 1,
                "runtimeVersion": RUNTIME_VERSION,
                "platform": platform_name(),
                "createdAt": "2026-07-12T00:00:00Z",
                "sourceCommit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "codexRevision": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                "catalystPackageVersion": "0.1.0",
                "privateSkillBundleFormat": 2,
                "privateProtocolVersion": 37,
                "protocolSchemaDigest": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
                "files": [{
                    "path": entrypoint(),
                    "length": app_server.len(),
                    "sha256": sha256(&app_server)
                }]
            }));
            let runtime_signature = signature("runtime-root", &signing, &runtime_manifest);
            let runtime_archive = runtime_zip(&app_server, &runtime_manifest, &runtime_signature);
            let skill_bundle = b"fixture-private-skills".to_vec();
            let skill_manifest = canonical_json(json!({
                "schemaVersion": 2,
                "releaseId": SKILL_TAG,
                "releaseSequence": 2,
                "createdAt": "2026-07-12T00:00:00Z",
                "bundleFormatVersion": 2,
                "bundleLength": skill_bundle.len(),
                "bundleSha256": sha256(&skill_bundle),
                "packageCount": 1,
                "minimumAppServerVersion": "0.1.0",
                "maximumAppServerVersion": "0.1.0",
                "minimumPrivateProtocolVersion": 37,
                "maximumPrivateProtocolVersion": 37
            }));
            let skill_signature = signature("skills-root", &signing, &skill_manifest);

            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let api_base = format!("http://{}", listener.local_addr().unwrap());
            let asset_url = |id: u64| format!("{api_base}/repos/acme/runtime/releases/assets/{id}");
            let runtime_stem = format!("catalyst-runtime-{}-{RUNTIME_VERSION}", platform_name());
            let asset = |id: u64, name: String, bytes: &[u8]| {
                json!({
                    "id": id,
                    "name": name,
                    "size": bytes.len(),
                    "digest": format!("sha256:{}", sha256(bytes)),
                    "url": asset_url(id)
                })
            };
            let releases = canonical_json(json!([
                {
                    "tag_name": RUNTIME_TAG,
                    "draft": true,
                    "prerelease": true,
                    "published_at": null,
                    "assets": [
                        asset(1, format!("{runtime_stem}.zip"), &runtime_archive),
                        asset(2, format!("runtime-manifest-{}.json", platform_name()), &runtime_manifest),
                        asset(3, format!("runtime-manifest-{}.sig", platform_name()), &runtime_signature)
                    ]
                },
                {
                    "tag_name": SKILL_TAG,
                    "draft": false,
                    "prerelease": true,
                    "published_at": "2026-07-12T00:00:00Z",
                    "assets": [
                        asset(4, "private-skills.bundle".to_string(), &skill_bundle),
                        asset(5, "private-skills-manifest.json".to_string(), &skill_manifest),
                        asset(6, "private-skills-manifest.sig".to_string(), &skill_signature)
                    ]
                }
            ]));
            let responses = Arc::new(HashMap::from([
                (
                    "/repos/acme/runtime/releases?per_page=100".to_string(),
                    releases,
                ),
                (
                    "/repos/acme/runtime/releases/assets/1".to_string(),
                    runtime_archive,
                ),
                (
                    "/repos/acme/runtime/releases/assets/2".to_string(),
                    runtime_manifest,
                ),
                (
                    "/repos/acme/runtime/releases/assets/3".to_string(),
                    runtime_signature,
                ),
                (
                    "/repos/acme/runtime/releases/assets/4".to_string(),
                    skill_bundle,
                ),
                (
                    "/repos/acme/runtime/releases/assets/5".to_string(),
                    skill_manifest,
                ),
                (
                    "/repos/acme/runtime/releases/assets/6".to_string(),
                    skill_signature,
                ),
            ]));
            let requests = Arc::new(AtomicUsize::new(0));
            let app = Router::new()
                .route("/{*path}", get(asset_handler))
                .with_state(FixtureState {
                    responses,
                    requests: requests.clone(),
                });
            let server = tokio::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            let placeholder = AssetLock {
                url: "https://example.invalid/production".to_string(),
                length: 1,
                sha256: "9".repeat(64),
            };
            let runtime_lock = RuntimeReleaseLock {
                schema_version: 3,
                signing_key_id: "runtime-root".to_string(),
                signing_public_key_pem: public_key.clone(),
                platforms: BTreeMap::from([(
                    platform(),
                    RuntimePlatformAssets {
                        release_tag: "runtime-v0.1.0-dev.1".to_string(),
                        runtime_version: "0.1.0-dev.1".to_string(),
                        catalyst_package_version: "0.1.0".to_string(),
                        codex_revision: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee".to_string(),
                        private_skill_bundle_format: 2,
                        private_protocol_version: 37,
                        protocol_schema_digest:
                            "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
                                .to_string(),
                        source_commit: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee".to_string(),
                        archive: placeholder.clone(),
                        manifest: placeholder.clone(),
                        signature: placeholder.clone(),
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
                bundle: placeholder.clone(),
                manifest: placeholder.clone(),
            };
            Self {
                api_base,
                runtime_lock,
                skill_lock,
                requests,
                server,
            }
        }
    }

    async fn asset_handler(
        AxumPath(path): AxumPath<String>,
        State(state): State<FixtureState>,
        headers: HeaderMap,
        uri: axum::http::Uri,
    ) -> Result<Bytes, StatusCode> {
        state.requests.fetch_add(1, Ordering::SeqCst);
        if headers
            .get("authorization")
            .and_then(|value| value.to_str().ok())
            != Some(&format!("Bearer {TOKEN}"))
        {
            return Err(StatusCode::UNAUTHORIZED);
        }
        let request = match uri.query() {
            Some(query) => format!("/{path}?{query}"),
            None => format!("/{path}"),
        };
        state
            .responses
            .get(&request)
            .cloned()
            .map(Bytes::from)
            .ok_or(StatusCode::NOT_FOUND)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn semantic_lock_failures_are_configuration_errors_before_any_network_request() {
        let runtime_fixture = CliFixture::start().await;
        let mut invalid_runtime = runtime_fixture.runtime_lock.clone();
        invalid_runtime.schema_version = 99;
        let runtime_output = invoke(
            &runtime_fixture,
            &invalid_runtime,
            &runtime_fixture.skill_lock,
        )
        .await;
        assert_configuration_failure(&runtime_output);
        assert_eq!(runtime_fixture.requests.load(Ordering::SeqCst), 0);

        let skill_fixture = CliFixture::start().await;
        let mut invalid_skills = skill_fixture.skill_lock.clone();
        invalid_skills.bundle.length = 0;
        let skill_output =
            invoke(&skill_fixture, &skill_fixture.runtime_lock, &invalid_skills).await;
        assert_configuration_failure(&skill_output);
        assert_eq!(skill_fixture.requests.load(Ordering::SeqCst), 0);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn exact_draft_preparation_prints_progress_only_to_stderr_and_one_strict_json_line() {
        let fixture = CliFixture::start().await;
        let temp = tempfile::tempdir().unwrap();
        let runtime_lock = temp.path().join("runtime-lock.json");
        let skill_lock = temp.path().join("skill-lock.json");
        std::fs::write(
            &runtime_lock,
            serde_json::to_vec(&fixture.runtime_lock).unwrap(),
        )
        .unwrap();
        std::fs::write(
            &skill_lock,
            serde_json::to_vec(&fixture.skill_lock).unwrap(),
        )
        .unwrap();
        let api_base = fixture.api_base.clone();
        let cache = temp.path().join("cache");

        let output = tokio::task::spawn_blocking(move || {
            binary()
                .args([
                    "prepare-dev-runtime",
                    "--repository",
                    "acme/runtime",
                    "--api-base",
                    &api_base,
                    "--runtime-lock",
                    runtime_lock.to_str().unwrap(),
                    "--skill-lock",
                    skill_lock.to_str().unwrap(),
                    "--runtime-cache",
                    cache.to_str().unwrap(),
                    "--draft-tag",
                    RUNTIME_TAG,
                    "--json",
                ])
                .env("CATALYST_RELEASE_TOKEN", TOKEN)
                .output()
                .unwrap()
        })
        .await
        .unwrap();

        assert!(
            output.status.success(),
            "stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let stdout = String::from_utf8(output.stdout).unwrap();
        assert_eq!(stdout.lines().count(), 1);
        let prepared: StrictPreparedRuntime = serde_json::from_str(stdout.trim()).unwrap();
        assert_eq!(prepared.status, "ready");
        assert!(prepared.updated);
        assert_eq!(prepared.runtime_version, RUNTIME_VERSION);
        assert_eq!(prepared.skill_release_id, SKILL_TAG);
        assert!(prepared.app_server.is_absolute());
        assert!(prepared.private_skills_release.is_absolute());
        assert!(prepared.app_server.is_file());
        assert!(prepared.private_skills_release.is_dir());

        let stderr = String::from_utf8(output.stderr).unwrap();
        for expected in [
            "checking development releases...",
            "selected Runtime 0.1.0-dev.2 and Skills skills-v2026.07.12.2",
            "downloading runtime archive:",
            "verifying downloaded Runtime...",
            "activating development Runtime...",
        ] {
            assert!(stderr.contains(expected), "missing {expected:?}: {stderr}");
        }
        assert!(!stderr.contains(TOKEN));
        assert!(!stderr.contains(&fixture.api_base));
        assert!(!stderr.contains("Authorization"));
        assert!(!stdout.contains("checking"));
        assert!(!stdout.contains("downloading"));
    }

    async fn invoke(
        fixture: &CliFixture,
        runtime: &RuntimeReleaseLock,
        skills: &SkillReleaseLock,
    ) -> std::process::Output {
        let temp = tempfile::tempdir().unwrap();
        let runtime_lock = temp.path().join("runtime-lock.json");
        let skill_lock = temp.path().join("skill-lock.json");
        std::fs::write(&runtime_lock, serde_json::to_vec(runtime).unwrap()).unwrap();
        std::fs::write(&skill_lock, serde_json::to_vec(skills).unwrap()).unwrap();
        let cache = temp.path().join("cache");
        let api_base = fixture.api_base.clone();
        tokio::task::spawn_blocking(move || {
            binary()
                .args([
                    "prepare-dev-runtime",
                    "--repository",
                    "acme/runtime",
                    "--api-base",
                    &api_base,
                    "--runtime-lock",
                    runtime_lock.to_str().unwrap(),
                    "--skill-lock",
                    skill_lock.to_str().unwrap(),
                    "--runtime-cache",
                    cache.to_str().unwrap(),
                    "--draft-tag",
                    RUNTIME_TAG,
                    "--json",
                ])
                .env("CATALYST_RELEASE_TOKEN", TOKEN)
                .output()
                .unwrap()
        })
        .await
        .unwrap()
    }

    fn assert_configuration_failure(output: &std::process::Output) {
        assert_eq!(output.status.code(), Some(super::CONFIG_EXIT));
        assert!(output.stdout.is_empty());
        assert_eq!(
            String::from_utf8_lossy(&output.stderr),
            "development Runtime preparation failed (configuration)\n"
        );
    }

    fn platform() -> RuntimePlatform {
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        return RuntimePlatform::DarwinArm64;
        #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
        return RuntimePlatform::WindowsX64;
    }

    fn platform_name() -> &'static str {
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        return "darwin-arm64";
        #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
        return "windows-x64";
    }

    fn entrypoint() -> &'static str {
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        return "bin/catalyst-app-server";
        #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
        return "bin/catalyst-app-server.exe";
    }

    fn canonical_json(value: serde_json::Value) -> Vec<u8> {
        let mut bytes = serde_json::to_vec(&value).unwrap();
        bytes.push(b'\n');
        bytes
    }

    fn signature(key_id: &str, signing: &SigningKey, manifest: &[u8]) -> Vec<u8> {
        canonical_json(json!({
            "keyId": key_id,
            "signature": URL_SAFE_NO_PAD.encode(signing.sign(manifest).to_bytes())
        }))
    }

    fn sha256(bytes: &[u8]) -> String {
        hex::encode(Sha256::digest(bytes))
    }

    fn runtime_zip(app_server: &[u8], manifest: &[u8], signature: &[u8]) -> Vec<u8> {
        let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
        let executable = SimpleFileOptions::default().unix_permissions(0o755);
        archive.start_file(entrypoint(), executable).unwrap();
        archive.write_all(app_server).unwrap();
        archive
            .start_file("runtime-manifest.json", SimpleFileOptions::default())
            .unwrap();
        archive.write_all(manifest).unwrap();
        archive
            .start_file("runtime-manifest.sig", SimpleFileOptions::default())
            .unwrap();
        archive.write_all(signature).unwrap();
        archive.finish().unwrap().into_inner()
    }
}

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ed25519_dalek::pkcs8::DecodePublicKey;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use futures_util::StreamExt;
use reqwest::header::{ACCEPT, AUTHORIZATION, HeaderMap, HeaderValue, USER_AGENT};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::io::AsyncWriteExt;
use zip::ZipArchive;

use crate::manifest::{RuntimeManifest, SignatureDocument, SkillManifest};
use crate::{AssetLock, RuntimePlatform, RuntimeReleaseLock, SkillReleaseLock};

// The document Runtime carries embedded Python and, on Windows, PowerShell. The signed dev.44
// archives contain a little over 20,000 regular files, so the former 10,000-entry guard rejected
// both verified platform archives before extraction. Keep a bounded headroom rather than deriving
// this from the manifest: the archive is still constrained by path safety, per-file hashes, and
// MAX_EXTRACTED_BYTES below.
const MAX_RUNTIME_FILES: usize = 50_000;
const MAX_EXTRACTED_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_RUNTIME_ARCHIVE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_SKILL_BUNDLE_BYTES: u64 = 512 * 1024 * 1024;
// The manifest lists every signed Runtime file. Embedded document Python pushed the real
// darwin-arm64 manifest past the former 4 MiB limit; keep a bounded 8 MiB ceiling while every
// downloaded byte remains pinned by the release lock and Ed25519 signature.
const MAX_RELEASE_MANIFEST_BYTES: u64 = 8 * 1024 * 1024;
const MAX_RELEASE_SIGNATURE_BYTES: u64 = 16 * 1024;
const DEV_CACHE_CONTENT_DOMAIN_V2: &[u8] = b"catalyst-dev-cache-content-v2\0";
pub(crate) const DEV_ACTIVE_SCHEMA_VERSION: u32 = 2;
const PROVIDER_CATALOG_PROTOCOL_VERSION: u32 = 43;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PreparedRuntime {
    pub app_server: PathBuf,
    pub provider_catalog: Option<PathBuf>,
    pub private_skills_release: PathBuf,
    pub runtime_version: String,
    pub catalyst_package_version: String,
    pub codex_revision: String,
    pub private_protocol_version: u32,
    pub protocol_schema_digest: String,
    pub skill_release_id: String,
    pub skill_release_sequence: u64,
}

#[derive(Debug, Error, Eq, PartialEq)]
pub enum ReleaseInstallError {
    #[error("release lock is invalid")]
    LockInvalid,
    #[error("current platform has no Runtime asset")]
    UnsupportedPlatform,
    #[error("release download failed")]
    Download,
    #[error("release asset integrity check failed")]
    Integrity,
    #[error("release signature is invalid")]
    SignatureInvalid,
    #[error("release manifest is invalid")]
    ManifestInvalid,
    #[error("release is incompatible")]
    Incompatible,
    #[error("release archive is unsafe")]
    ArchiveUnsafe,
    #[error("release cache operation failed")]
    Io,
}

impl ReleaseInstallError {
    pub const fn code(&self) -> &'static str {
        match self {
            Self::LockInvalid => "release_lock_invalid",
            Self::UnsupportedPlatform => "release_platform_unsupported",
            Self::Download => "release_download_failed",
            Self::Integrity => "release_integrity_failed",
            Self::SignatureInvalid => "release_signature_invalid",
            Self::ManifestInvalid => "release_manifest_invalid",
            Self::Incompatible => "release_incompatible",
            Self::ArchiveUnsafe => "release_archive_unsafe",
            Self::Io => "release_cache_failed",
        }
    }
}

pub async fn prepare_runtime(
    runtime_lock: &RuntimeReleaseLock,
    skill_lock: &SkillReleaseLock,
    platform: RuntimePlatform,
    cache_root: &Path,
) -> Result<PreparedRuntime, ReleaseInstallError> {
    let client = release_client()?;
    let mut progress = |_| {};
    let mut pre_activation = |_: &Path| Ok(());
    let mut hooks = InstallHooks {
        progress: &mut progress,
        pre_activation: &mut pre_activation,
        activation_policy: ActivationPolicy::WriteDevPointer,
    };
    prepare_runtime_with_client(
        runtime_lock,
        skill_lock,
        platform,
        cache_root,
        &client,
        true,
        &mut hooks,
    )
    .await
}

pub(crate) async fn prepare_runtime_with_explicit_token_and_hooks(
    runtime_lock: &RuntimeReleaseLock,
    skill_lock: &SkillReleaseLock,
    platform: RuntimePlatform,
    cache_root: &Path,
    token: Option<&str>,
    hooks: &mut InstallHooks<'_>,
) -> Result<PreparedRuntime, ReleaseInstallError> {
    let api_base = validate_production_request(runtime_lock, skill_lock, platform)?;
    let client = explicit_release_client(token, &api_base)?;
    prepare_runtime_with_client(
        runtime_lock,
        skill_lock,
        platform,
        cache_root,
        &client,
        false,
        hooks,
    )
    .await
}

pub(crate) fn validate_production_request(
    runtime_lock: &RuntimeReleaseLock,
    skill_lock: &SkillReleaseLock,
    platform: RuntimePlatform,
) -> Result<reqwest::Url, ReleaseInstallError> {
    runtime_lock.validate()?;
    skill_lock.validate()?;
    let platform_assets = runtime_lock
        .platform(platform)
        .ok_or(ReleaseInstallError::UnsupportedPlatform)?;
    validate_compatibility(platform_assets, skill_lock)?;
    let assets = production_assets(runtime_lock, skill_lock, platform)?;
    validate_exact_asset_urls(&assets)
}

fn production_assets<'a>(
    runtime_lock: &'a RuntimeReleaseLock,
    skill_lock: &'a SkillReleaseLock,
    platform: RuntimePlatform,
) -> Result<[&'a AssetLock; 5], ReleaseInstallError> {
    let runtime = runtime_lock
        .platform(platform)
        .ok_or(ReleaseInstallError::UnsupportedPlatform)?;
    Ok([
        &runtime.archive,
        &runtime.manifest,
        &runtime.signature,
        &skill_lock.bundle,
        &skill_lock.manifest,
    ])
}

fn validate_exact_asset_urls(
    assets: &[&AssetLock; 5],
) -> Result<reqwest::Url, ReleaseInstallError> {
    let mut expected_origin = None;
    let mut expected_repository = None;
    let mut api_base = None;
    for asset in assets {
        let url = reqwest::Url::parse(&asset.url).map_err(|_| ReleaseInstallError::LockInvalid)?;
        let loopback_http = url.scheme() == "http"
            && url.host_str().is_some_and(|host| {
                host.eq_ignore_ascii_case("localhost")
                    || host
                        .parse::<std::net::IpAddr>()
                        .is_ok_and(|address| address.is_loopback())
            });
        let github_api = url.scheme() == "https"
            && url.host_str() == Some("api.github.com")
            && url.port_or_known_default() == Some(443);
        if (!github_api && !loopback_http)
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(ReleaseInstallError::LockInvalid);
        }
        let segments = url
            .path_segments()
            .map(|segments| segments.collect::<Vec<_>>())
            .ok_or(ReleaseInstallError::LockInvalid)?;
        if segments.len() != 6
            || segments[0] != "repos"
            || !safe_github_identifier(segments[1])
            || !safe_github_identifier(segments[2])
            || segments[3] != "releases"
            || segments[4] != "assets"
            || segments[5].is_empty()
            || !segments[5].bytes().all(|byte| byte.is_ascii_digit())
        {
            return Err(ReleaseInstallError::LockInvalid);
        }
        let origin = (
            url.scheme().to_owned(),
            url.host_str().unwrap_or_default().to_owned(),
            url.port_or_known_default(),
        );
        let repository = (segments[1].to_owned(), segments[2].to_owned());
        if expected_origin
            .as_ref()
            .is_some_and(|expected| expected != &origin)
            || expected_repository
                .as_ref()
                .is_some_and(|expected| expected != &repository)
        {
            return Err(ReleaseInstallError::LockInvalid);
        }
        expected_origin = Some(origin);
        expected_repository = Some(repository);
        api_base.get_or_insert(url);
    }
    api_base.ok_or(ReleaseInstallError::LockInvalid)
}

fn safe_github_identifier(value: &str) -> bool {
    !value.is_empty()
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

fn should_attach_production_bearer(url: &reqwest::Url) -> bool {
    if url.scheme() != "https"
        || url.host_str() != Some("api.github.com")
        || url.port_or_known_default() != Some(443)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    url.path_segments().is_some_and(|segments| {
        let segments = segments.collect::<Vec<_>>();
        segments.len() == 6
            && segments[0] == "repos"
            && safe_github_identifier(segments[1])
            && safe_github_identifier(segments[2])
            && segments[3] == "releases"
            && segments[4] == "assets"
            && !segments[5].is_empty()
            && segments[5].bytes().all(|byte| byte.is_ascii_digit())
    })
}

fn explicit_release_client(
    token: Option<&str>,
    api_url: &reqwest::Url,
) -> Result<reqwest::Client, ReleaseInstallError> {
    let mut headers = HeaderMap::new();
    headers.insert(ACCEPT, HeaderValue::from_static("application/octet-stream"));
    headers.insert(
        USER_AGENT,
        HeaderValue::from_static("catalyst-workbench-release-runtime/0.1"),
    );
    if should_attach_production_bearer(api_url)
        && let Some(token) = token.filter(|token| !token.trim().is_empty())
    {
        let mut authorization = HeaderValue::from_str(&format!("Bearer {token}"))
            .map_err(|_| ReleaseInstallError::LockInvalid)?;
        authorization.set_sensitive(true);
        headers.insert(AUTHORIZATION, authorization);
    }
    let builder = reqwest::Client::builder();
    let api_url = api_url.clone();
    let redirect = reqwest::redirect::Policy::custom(move |attempt| {
        let Some(previous) = attempt.previous().last() else {
            return attempt.error(std::io::Error::other("redirect without source"));
        };
        if attempt.previous().len() >= 5
            || !production_redirect_allowed(&api_url, previous, attempt.url())
        {
            return attempt.error(std::io::Error::other("unsafe release redirect"));
        }
        attempt.follow()
    });
    builder
        .default_headers(headers)
        .connect_timeout(std::time::Duration::from_secs(10))
        .read_timeout(std::time::Duration::from_secs(30))
        .timeout(std::time::Duration::from_secs(30 * 60))
        .redirect(redirect)
        .build()
        .map_err(|_| ReleaseInstallError::Download)
}

fn production_redirect_allowed(
    api_url: &reqwest::Url,
    previous: &reqwest::Url,
    target: &reqwest::Url,
) -> bool {
    if target.scheme() != previous.scheme() {
        return false;
    }
    let same_origin = previous.host_str() == target.host_str()
        && previous.port_or_known_default() == target.port_or_known_default();
    let github_cdn = api_url.host_str() == Some("api.github.com")
        && target.scheme() == "https"
        && target.port_or_known_default() == Some(443)
        && target.host_str().is_some_and(|host| {
            host == "githubusercontent.com" || host.ends_with(".githubusercontent.com")
        })
        && (previous.host_str() == Some("api.github.com")
            || previous.host_str().is_some_and(|host| {
                host == "githubusercontent.com" || host.ends_with(".githubusercontent.com")
            }));
    same_origin || github_cdn
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum InstallProgress {
    Downloading {
        asset: &'static str,
        received: u64,
        total: u64,
    },
    Verifying,
    Activating,
}

pub(crate) struct InstallHooks<'a> {
    pub progress: &'a mut dyn FnMut(InstallProgress),
    pub pre_activation: &'a mut dyn FnMut(&Path) -> Result<(), ReleaseInstallError>,
    pub activation_policy: ActivationPolicy,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ActivationPolicy {
    WriteDevPointer,
    NoActivePointer,
}

pub(crate) async fn prepare_runtime_with_client(
    runtime_lock: &RuntimeReleaseLock,
    skill_lock: &SkillReleaseLock,
    platform: RuntimePlatform,
    cache_root: &Path,
    client: &reqwest::Client,
    use_environment_token: bool,
    hooks: &mut InstallHooks<'_>,
) -> Result<PreparedRuntime, ReleaseInstallError> {
    runtime_lock.validate()?;
    skill_lock.validate()?;
    let platform_assets = runtime_lock
        .platform(platform)
        .ok_or(ReleaseInstallError::UnsupportedPlatform)?;
    validate_compatibility(platform_assets, skill_lock)?;

    tokio::fs::create_dir_all(cache_root)
        .await
        .map_err(|_| ReleaseInstallError::Io)?;
    let cache_root = fs::canonicalize(cache_root).map_err(|_| ReleaseInstallError::Io)?;
    let runtime_namespace = validated_namespace(&cache_root, "runtime")?;
    let skill_namespace = validated_namespace(&cache_root, "skills")?;
    let runtime_content_id = asset_set_content_id([
        &platform_assets.archive,
        &platform_assets.manifest,
        &platform_assets.signature,
    ]);
    let skill_content_id = asset_set_content_id([&skill_lock.bundle, &skill_lock.manifest]);
    let runtime_target = runtime_namespace.join(&runtime_content_id);
    let skill_target = skill_namespace.join(&skill_content_id);
    validated_content_target(&runtime_namespace, &runtime_target)?;
    validated_content_target(&skill_namespace, &skill_target)?;

    if !runtime_target.exists() {
        install_runtime(
            runtime_lock,
            platform,
            platform_assets,
            &runtime_target,
            client,
            use_environment_token,
            &mut *hooks.progress,
        )
        .await?;
        validated_content_target(&runtime_namespace, &runtime_target)?;
    }
    if !skill_target.exists() {
        install_skills(
            skill_lock,
            &skill_target,
            client,
            use_environment_token,
            &mut *hooks.progress,
        )
        .await?;
        validated_content_target(&skill_namespace, &skill_target)?;
    }

    (hooks.progress)(InstallProgress::Verifying);
    validated_content_target(&runtime_namespace, &runtime_target)?;
    validated_content_target(&skill_namespace, &skill_target)?;
    verify_cached_runtime(&runtime_target, runtime_lock, platform)?;
    verify_cached_skills(&skill_target, skill_lock)?;

    let app_server = runtime_target.join(match platform {
        RuntimePlatform::WindowsX64 => "bin/catalyst-app-server.exe",
        RuntimePlatform::DarwinArm64 | RuntimePlatform::DarwinX64 => "bin/catalyst-app-server",
    });
    if !app_server.is_file() {
        return Err(ReleaseInstallError::ManifestInvalid);
    }
    let provider_catalog =
        resolve_provider_catalog(&runtime_target, platform_assets.private_protocol_version)?;
    if hooks.activation_policy == ActivationPolicy::WriteDevPointer {
        let runtime_manifest_bytes = read_bounded_regular_nofollow(
            &runtime_target.join("runtime-manifest.json"),
            MAX_RELEASE_MANIFEST_BYTES,
        )?;
        let skill_manifest_bytes = read_bounded_regular_nofollow(
            &skill_target.join("private-skills-manifest.json"),
            MAX_RELEASE_MANIFEST_BYTES,
        )?;
        (hooks.progress)(InstallProgress::Activating);
        // This is the final identity fence immediately before the atomic pointer write. A
        // malicious same-user process can always race local filesystem operations after a final
        // check; honest launchers and concurrent updaters are serialized by the cache lease.
        (hooks.pre_activation)(&cache_root)?;
        write_dev_active_pointer(
            &cache_root,
            &DevActiveRelease {
                schema_version: DEV_ACTIVE_SCHEMA_VERSION,
                runtime_content_id,
                skill_content_id,
                runtime_version: platform_assets.runtime_version.clone(),
                skill_release_id: skill_lock.release_id.clone(),
                runtime_manifest_sha256: hex::encode(Sha256::digest(&runtime_manifest_bytes)),
                skill_manifest_sha256: hex::encode(Sha256::digest(&skill_manifest_bytes)),
            },
        )?;
    }

    Ok(PreparedRuntime {
        app_server,
        provider_catalog,
        private_skills_release: skill_target,
        runtime_version: platform_assets.runtime_version.clone(),
        catalyst_package_version: platform_assets.catalyst_package_version.clone(),
        codex_revision: platform_assets.codex_revision.clone(),
        private_protocol_version: platform_assets.private_protocol_version,
        protocol_schema_digest: platform_assets.protocol_schema_digest.clone(),
        skill_release_id: skill_lock.release_id.clone(),
        skill_release_sequence: skill_lock.release_sequence,
    })
}

fn resolve_provider_catalog(
    runtime_target: &Path,
    private_protocol_version: u32,
) -> Result<Option<PathBuf>, ReleaseInstallError> {
    let provider_catalog = runtime_target.join("provider-catalog.toml");
    if provider_catalog.is_file() {
        Ok(Some(provider_catalog))
    } else if private_protocol_version < PROVIDER_CATALOG_PROTOCOL_VERSION {
        Ok(None)
    } else {
        Err(ReleaseInstallError::ManifestInvalid)
    }
}

pub(crate) fn asset_set_content_id<const N: usize>(assets: [&AssetLock; N]) -> String {
    let mut digest = Sha256::new();
    digest.update(DEV_CACHE_CONTENT_DOMAIN_V2);
    for asset in assets {
        digest.update(asset.length.to_le_bytes());
        digest.update(asset.sha256.as_bytes());
        digest.update([0]);
    }
    hex::encode(digest.finalize())
}

async fn install_runtime(
    runtime_lock: &RuntimeReleaseLock,
    platform: RuntimePlatform,
    assets: &crate::RuntimePlatformAssets,
    runtime_target: &Path,
    client: &reqwest::Client,
    use_environment_token: bool,
    progress: &mut dyn FnMut(InstallProgress),
) -> Result<(), ReleaseInstallError> {
    let runtime_namespace = runtime_target.parent().ok_or(ReleaseInstallError::Io)?;
    validated_content_target(runtime_namespace, runtime_target)?;
    let stage = tempfile::Builder::new()
        .prefix(".staging-runtime-")
        .tempdir_in(runtime_namespace)
        .map_err(|_| ReleaseInstallError::Io)?;
    let archive_path = stage.path().join("runtime.zip");
    let manifest_path = stage.path().join("runtime-manifest.json");
    let signature_path = stage.path().join("runtime-manifest.sig");
    download_asset(
        client,
        &assets.archive,
        &archive_path,
        "runtime archive",
        MAX_RUNTIME_ARCHIVE_BYTES,
        use_environment_token,
        progress,
    )
    .await?;
    download_asset(
        client,
        &assets.manifest,
        &manifest_path,
        "runtime manifest",
        MAX_RELEASE_MANIFEST_BYTES,
        use_environment_token,
        progress,
    )
    .await?;
    download_asset(
        client,
        &assets.signature,
        &signature_path,
        "runtime signature",
        MAX_RELEASE_SIGNATURE_BYTES,
        use_environment_token,
        progress,
    )
    .await?;
    let manifest_bytes = read_bounded_regular_nofollow(&manifest_path, MAX_RELEASE_MANIFEST_BYTES)?;
    let signature_bytes =
        read_bounded_regular_nofollow(&signature_path, MAX_RELEASE_SIGNATURE_BYTES)?;
    verify_signature(
        &manifest_bytes,
        &signature_bytes,
        &runtime_lock.signing_key_id,
        &runtime_lock.signing_public_key_pem,
    )?;
    let manifest: RuntimeManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|_| ReleaseInstallError::ManifestInvalid)?;
    validate_runtime_manifest(&manifest, runtime_lock, platform, assets)?;
    let candidate = stage.path().join("candidate");
    fs::create_dir_all(&candidate).map_err(|_| ReleaseInstallError::Io)?;
    extract_runtime_archive(&archive_path, &candidate)?;
    verify_runtime_tree(&candidate, &manifest, &manifest_bytes, &signature_bytes)?;
    install_candidate(&candidate, runtime_namespace, runtime_target)
}

async fn install_skills(
    skill_lock: &SkillReleaseLock,
    skill_target: &Path,
    client: &reqwest::Client,
    use_environment_token: bool,
    progress: &mut dyn FnMut(InstallProgress),
) -> Result<(), ReleaseInstallError> {
    let skill_namespace = skill_target.parent().ok_or(ReleaseInstallError::Io)?;
    validated_content_target(skill_namespace, skill_target)?;
    let stage = tempfile::Builder::new()
        .prefix(".staging-skills-")
        .tempdir_in(skill_namespace)
        .map_err(|_| ReleaseInstallError::Io)?;
    let candidate = stage.path().join("candidate");
    fs::create_dir_all(&candidate).map_err(|_| ReleaseInstallError::Io)?;
    download_asset(
        client,
        &skill_lock.bundle,
        &candidate.join("private-skills.bundle"),
        "private Skill bundle",
        MAX_SKILL_BUNDLE_BYTES,
        use_environment_token,
        progress,
    )
    .await?;
    download_asset(
        client,
        &skill_lock.manifest,
        &candidate.join("private-skills-manifest.json"),
        "private Skill manifest",
        MAX_RELEASE_MANIFEST_BYTES,
        use_environment_token,
        progress,
    )
    .await?;
    verify_cached_skills(&candidate, skill_lock)?;
    install_candidate(&candidate, skill_namespace, skill_target)
}

fn verify_cached_runtime(
    root: &Path,
    lock: &RuntimeReleaseLock,
    platform: RuntimePlatform,
) -> Result<(), ReleaseInstallError> {
    let manifest_bytes = read_bounded_regular_nofollow(
        &root.join("runtime-manifest.json"),
        MAX_RELEASE_MANIFEST_BYTES,
    )?;
    let signature_bytes = read_bounded_regular_nofollow(
        &root.join("runtime-manifest.sig"),
        MAX_RELEASE_SIGNATURE_BYTES,
    )?;
    verify_signature(
        &manifest_bytes,
        &signature_bytes,
        &lock.signing_key_id,
        &lock.signing_public_key_pem,
    )?;
    let manifest: RuntimeManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|_| ReleaseInstallError::ManifestInvalid)?;
    let platform_assets = lock
        .platform(platform)
        .ok_or(ReleaseInstallError::UnsupportedPlatform)?;
    validate_runtime_manifest(&manifest, lock, platform, platform_assets)?;
    verify_runtime_tree(root, &manifest, &manifest_bytes, &signature_bytes)
}

/// A Skill Release is not signed. The lock this installs from is, and it records
/// the exact length and digest of both files, so pinning against it is what
/// authenticates the download.
fn verify_cached_skills(root: &Path, lock: &SkillReleaseLock) -> Result<(), ReleaseInstallError> {
    let manifest_path = root.join("private-skills-manifest.json");
    verify_file(&manifest_path, lock.manifest.length, &lock.manifest.sha256)?;
    let manifest_bytes = read_bounded_regular_nofollow(&manifest_path, MAX_RELEASE_MANIFEST_BYTES)?;
    let manifest: SkillManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|_| ReleaseInstallError::ManifestInvalid)?;
    verify_skill_tree(root)?;
    validate_skill_manifest(&manifest, lock, &root.join("private-skills.bundle"))
}

fn validate_compatibility(
    runtime: &crate::RuntimePlatformAssets,
    skills: &SkillReleaseLock,
) -> Result<(), ReleaseInstallError> {
    let app = Version::parse(&runtime.catalyst_package_version)
        .map_err(|_| ReleaseInstallError::LockInvalid)?;
    let minimum = Version::parse(&skills.minimum_app_server_version)
        .map_err(|_| ReleaseInstallError::LockInvalid)?;
    let maximum = Version::parse(&skills.maximum_app_server_version)
        .map_err(|_| ReleaseInstallError::LockInvalid)?;
    if app < minimum
        || app > maximum
        || runtime.private_skill_bundle_format != skills.bundle_format_version
        || runtime.private_protocol_version < skills.minimum_private_protocol_version
        || runtime.private_protocol_version > skills.maximum_private_protocol_version
    {
        return Err(ReleaseInstallError::Incompatible);
    }
    Ok(())
}

fn release_client() -> Result<reqwest::Client, ReleaseInstallError> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::limited(5))
        .build()
        .map_err(|_| ReleaseInstallError::Download)
}

async fn download_asset(
    client: &reqwest::Client,
    asset: &AssetLock,
    destination: &Path,
    label: &'static str,
    maximum_length: u64,
    use_environment_token: bool,
    progress: &mut dyn FnMut(InstallProgress),
) -> Result<(), ReleaseInstallError> {
    if asset.length > maximum_length {
        return Err(ReleaseInstallError::Integrity);
    }
    let mut request = client
        .get(&asset.url)
        .header(USER_AGENT, "catalyst-workbench-release-runtime/0.1")
        .header(ACCEPT, "application/octet-stream");
    if use_environment_token && let Some(token) = release_token() {
        request = request.bearer_auth(token);
    }
    let response = request
        .send()
        .await
        .map_err(|_| ReleaseInstallError::Download)?
        .error_for_status()
        .map_err(|_| ReleaseInstallError::Download)?;
    if response
        .content_length()
        .is_some_and(|length| length != asset.length)
    {
        return Err(ReleaseInstallError::Integrity);
    }
    let mut file = tokio::fs::File::create(destination)
        .await
        .map_err(|_| ReleaseInstallError::Io)?;
    let mut stream = response.bytes_stream();
    let mut length = 0_u64;
    let mut digest = Sha256::new();
    progress(InstallProgress::Downloading {
        asset: label,
        received: 0,
        total: asset.length,
    });
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| ReleaseInstallError::Download)?;
        length = length
            .checked_add(chunk.len() as u64)
            .ok_or(ReleaseInstallError::Integrity)?;
        if length > asset.length {
            return Err(ReleaseInstallError::Integrity);
        }
        digest.update(&chunk);
        file.write_all(&chunk)
            .await
            .map_err(|_| ReleaseInstallError::Io)?;
        progress(InstallProgress::Downloading {
            asset: label,
            received: length,
            total: asset.length,
        });
    }
    file.flush().await.map_err(|_| ReleaseInstallError::Io)?;
    if length != asset.length || hex::encode(digest.finalize()) != asset.sha256.to_ascii_lowercase()
    {
        return Err(ReleaseInstallError::Integrity);
    }
    Ok(())
}

fn release_token() -> Option<String> {
    ["CATALYST_RELEASE_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]
        .into_iter()
        .find_map(|name| {
            std::env::var(name)
                .ok()
                .filter(|value| !value.trim().is_empty())
        })
}

pub(crate) fn verify_signature(
    manifest: &[u8],
    signature_document: &[u8],
    expected_key_id: &str,
    public_key_pem: &str,
) -> Result<(), ReleaseInstallError> {
    let document: SignatureDocument = serde_json::from_slice(signature_document)
        .map_err(|_| ReleaseInstallError::SignatureInvalid)?;
    if document.key_id != expected_key_id {
        return Err(ReleaseInstallError::SignatureInvalid);
    }
    let bytes = URL_SAFE_NO_PAD
        .decode(document.signature)
        .map_err(|_| ReleaseInstallError::SignatureInvalid)?;
    let signature =
        Signature::from_slice(&bytes).map_err(|_| ReleaseInstallError::SignatureInvalid)?;
    let key = VerifyingKey::from_public_key_pem(public_key_pem)
        .map_err(|_| ReleaseInstallError::SignatureInvalid)?;
    key.verify(manifest, &signature)
        .map_err(|_| ReleaseInstallError::SignatureInvalid)
}

pub(crate) fn validate_runtime_manifest(
    manifest: &RuntimeManifest,
    _lock: &RuntimeReleaseLock,
    platform: RuntimePlatform,
    platform_assets: &crate::RuntimePlatformAssets,
) -> Result<(), ReleaseInstallError> {
    if manifest.schema_version != 1
        || manifest.runtime_version != platform_assets.runtime_version
        || manifest.platform != platform
        || manifest.created_at.trim().is_empty()
        || manifest.source_commit != platform_assets.source_commit
        || manifest.codex_revision != platform_assets.codex_revision
        || manifest
            .catalyst_package_version
            .as_ref()
            .is_some_and(|version| version != &platform_assets.catalyst_package_version)
        || manifest.private_skill_bundle_format != platform_assets.private_skill_bundle_format
        || manifest.private_protocol_version != platform_assets.private_protocol_version
        || manifest.protocol_schema_digest != platform_assets.protocol_schema_digest
        || manifest.files.is_empty()
        || manifest.files.iter().any(|file| !file.has_valid_digest())
    {
        return Err(ReleaseInstallError::ManifestInvalid);
    }
    Ok(())
}

fn validate_skill_manifest(
    manifest: &SkillManifest,
    lock: &SkillReleaseLock,
    bundle_path: &Path,
) -> Result<(), ReleaseInstallError> {
    if manifest.schema_version != 2
        || manifest.release_id != lock.release_id
        || manifest.release_sequence != lock.release_sequence
        || manifest.created_at.trim().is_empty()
        || manifest.bundle_format_version != lock.bundle_format_version
        || manifest.bundle_length != lock.bundle.length
        || manifest.bundle_sha256 != lock.bundle.sha256
        || manifest.package_count == 0
        || manifest.minimum_app_server_version != lock.minimum_app_server_version
        || manifest.maximum_app_server_version != lock.maximum_app_server_version
        || manifest.minimum_private_protocol_version != lock.minimum_private_protocol_version
        || manifest.maximum_private_protocol_version != lock.maximum_private_protocol_version
    {
        return Err(ReleaseInstallError::ManifestInvalid);
    }
    verify_file(bundle_path, manifest.bundle_length, &manifest.bundle_sha256)
}

fn extract_runtime_archive(
    archive_path: &Path,
    destination: &Path,
) -> Result<(), ReleaseInstallError> {
    let file = fs::File::open(archive_path).map_err(|_| ReleaseInstallError::Io)?;
    let mut archive = ZipArchive::new(file).map_err(|_| ReleaseInstallError::ArchiveUnsafe)?;
    if archive.len() > MAX_RUNTIME_FILES {
        return Err(ReleaseInstallError::ArchiveUnsafe);
    }
    let mut seen = BTreeSet::new();
    let mut extracted = 0_u64;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|_| ReleaseInstallError::ArchiveUnsafe)?;
        if entry.name().contains('\\')
            || entry
                .unix_mode()
                .is_some_and(|mode| mode & 0o170000 == 0o120000)
        {
            return Err(ReleaseInstallError::ArchiveUnsafe);
        }
        let relative = entry
            .enclosed_name()
            .ok_or(ReleaseInstallError::ArchiveUnsafe)?
            .to_path_buf();
        if relative.as_os_str().is_empty() {
            continue;
        }
        if relative
            .components()
            .all(|component| matches!(component, Component::CurDir))
        {
            if entry.is_dir() {
                continue;
            }
            return Err(ReleaseInstallError::ArchiveUnsafe);
        }
        let normalized = normalize_relative(&relative)?;
        if !seen.insert(normalized.clone()) {
            return Err(ReleaseInstallError::ArchiveUnsafe);
        }
        let output = destination.join(&normalized);
        if entry.is_dir() {
            fs::create_dir_all(&output).map_err(|_| ReleaseInstallError::Io)?;
            continue;
        }
        extracted = extracted
            .checked_add(entry.size())
            .ok_or(ReleaseInstallError::ArchiveUnsafe)?;
        if extracted > MAX_EXTRACTED_BYTES {
            return Err(ReleaseInstallError::ArchiveUnsafe);
        }
        if let Some(parent) = output.parent() {
            fs::create_dir_all(parent).map_err(|_| ReleaseInstallError::Io)?;
        }
        let mut target = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&output)
            .map_err(|_| ReleaseInstallError::ArchiveUnsafe)?;
        std::io::copy(&mut entry, &mut target).map_err(|_| ReleaseInstallError::Io)?;
        #[cfg(unix)]
        if let Some(mode) = entry.unix_mode() {
            use std::os::unix::fs::PermissionsExt;

            // Preserve the signed archive's executable bit while stripping
            // special and group/other write bits from extracted files.
            fs::set_permissions(&output, fs::Permissions::from_mode(mode & 0o755))
                .map_err(|_| ReleaseInstallError::Io)?;
        }
    }
    Ok(())
}

fn verify_runtime_tree(
    root: &Path,
    manifest: &RuntimeManifest,
    manifest_bytes: &[u8],
    signature_bytes: &[u8],
) -> Result<(), ReleaseInstallError> {
    if read_bounded_regular_nofollow(
        &root.join("runtime-manifest.json"),
        MAX_RELEASE_MANIFEST_BYTES,
    )? != manifest_bytes
        || read_bounded_regular_nofollow(
            &root.join("runtime-manifest.sig"),
            MAX_RELEASE_SIGNATURE_BYTES,
        )? != signature_bytes
    {
        return Err(ReleaseInstallError::Integrity);
    }
    let mut declared = BTreeMap::new();
    for file in &manifest.files {
        let relative = normalize_release_path(&file.path)?;
        if declared.insert(relative.clone(), ()).is_some() {
            return Err(ReleaseInstallError::ManifestInvalid);
        }
        verify_file(&root.join(relative), file.length, &file.sha256)?;
    }
    let actual = collect_files(root)?
        .into_iter()
        .filter(|path| {
            path != Path::new("runtime-manifest.json") && path != Path::new("runtime-manifest.sig")
        })
        .collect::<BTreeSet<_>>();
    let expected = declared.into_keys().collect::<BTreeSet<_>>();
    if actual != expected {
        return Err(ReleaseInstallError::Integrity);
    }
    Ok(())
}

fn verify_skill_tree(root: &Path) -> Result<(), ReleaseInstallError> {
    let expected = BTreeSet::from([
        PathBuf::from("private-skills.bundle"),
        PathBuf::from("private-skills-manifest.json"),
    ]);
    if collect_files(root)? != expected {
        return Err(ReleaseInstallError::Integrity);
    }
    Ok(())
}

fn verify_file(
    path: &Path,
    expected_length: u64,
    expected_sha256: &str,
) -> Result<(), ReleaseInstallError> {
    let mut file = open_regular_nofollow_bounded(path, expected_length)?;
    if file
        .metadata()
        .map_err(|_| ReleaseInstallError::Integrity)?
        .len()
        != expected_length
    {
        return Err(ReleaseInstallError::Integrity);
    }
    let mut digest = Sha256::new();
    // Windows release consumers commonly run this on a 1 MiB main-thread stack.
    // Keep the streaming buffer on the heap so asset verification cannot exhaust it.
    let mut buffer = vec![0_u8; 1024 * 1024];
    loop {
        let count = file
            .read(&mut buffer)
            .map_err(|_| ReleaseInstallError::Integrity)?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    if hex::encode(digest.finalize()) != expected_sha256.to_ascii_lowercase() {
        return Err(ReleaseInstallError::Integrity);
    }
    Ok(())
}

/// Opens one regular file without following its final symlink or reparse point and reads at most
/// `maximum` bytes from that same handle.
///
/// Special files, oversized files, files that grow beyond the bound, and unsupported path types
/// fail with [`ReleaseInstallError::Integrity`]. On Unix the nonblocking open also prevents a FIFO
/// from stalling the caller.
pub fn read_bounded_regular_nofollow(
    path: &Path,
    maximum: u64,
) -> Result<Vec<u8>, ReleaseInstallError> {
    let file = open_regular_nofollow_bounded(path, maximum)?;
    let mut bytes = Vec::new();
    file.take(
        maximum
            .checked_add(1)
            .ok_or(ReleaseInstallError::Integrity)?,
    )
    .read_to_end(&mut bytes)
    .map_err(|_| ReleaseInstallError::Integrity)?;
    if bytes.len() as u64 > maximum {
        return Err(ReleaseInstallError::Integrity);
    }
    Ok(bytes)
}

#[cfg(unix)]
pub(crate) fn open_regular_nofollow_bounded(
    path: &Path,
    maximum: u64,
) -> Result<fs::File, ReleaseInstallError> {
    use rustix::fs::{Mode, OFlags};

    let owned = rustix::fs::open(
        path,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(|_| ReleaseInstallError::Integrity)?;
    let file = fs::File::from(owned);
    let metadata = file
        .metadata()
        .map_err(|_| ReleaseInstallError::Integrity)?;
    if !metadata.is_file() || metadata.len() > maximum {
        return Err(ReleaseInstallError::Integrity);
    }
    Ok(file)
}

#[cfg(windows)]
pub(crate) fn open_regular_nofollow_bounded(
    path: &Path,
    maximum: u64,
) -> Result<fs::File, ReleaseInstallError> {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::{GENERIC_READ, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, CreateFileW, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, GetFileInformationByHandle, OPEN_EXISTING,
    };

    let mut wide = path.as_os_str().encode_wide().collect::<Vec<_>>();
    if wide.contains(&0) {
        return Err(ReleaseInstallError::Integrity);
    }
    wide.push(0);
    // SAFETY: The path is NUL-terminated and live for the call; the returned handle is validated
    // and transferred to exactly one OwnedHandle.
    let raw = unsafe {
        CreateFileW(
            wide.as_ptr(),
            GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    };
    if raw == INVALID_HANDLE_VALUE || raw.is_null() {
        return Err(ReleaseInstallError::Integrity);
    }
    // SAFETY: CreateFileW returned one valid owned handle transferred exactly once.
    let owned = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut information = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: The owned handle stays live and the information pointer is valid writable storage.
    if unsafe { GetFileInformationByHandle(raw, &mut information) } == 0
        || information.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)
            != 0
        || (u64::from(information.nFileSizeLow) | (u64::from(information.nFileSizeHigh) << 32))
            > maximum
    {
        return Err(ReleaseInstallError::Integrity);
    }
    Ok(fs::File::from(owned))
}

#[cfg(not(any(unix, windows)))]
pub(crate) fn open_regular_nofollow_bounded(
    path: &Path,
    maximum: u64,
) -> Result<fs::File, ReleaseInstallError> {
    let file = fs::File::open(path).map_err(|_| ReleaseInstallError::Integrity)?;
    let metadata = file
        .metadata()
        .map_err(|_| ReleaseInstallError::Integrity)?;
    if !metadata.is_file() || metadata.len() > maximum {
        return Err(ReleaseInstallError::Integrity);
    }
    Ok(file)
}

fn validated_namespace(cache_root: &Path, name: &str) -> Result<PathBuf, ReleaseInstallError> {
    let namespace = cache_root.join(name);
    match fs::create_dir(&namespace) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(_) => return Err(ReleaseInstallError::Io),
    }
    let metadata = fs::symlink_metadata(&namespace).map_err(|_| ReleaseInstallError::Io)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(ReleaseInstallError::Io);
    }
    let canonical = fs::canonicalize(&namespace).map_err(|_| ReleaseInstallError::Io)?;
    if canonical != namespace || canonical.parent() != Some(cache_root) {
        return Err(ReleaseInstallError::Io);
    }
    Ok(canonical)
}

fn validated_content_target(namespace: &Path, target: &Path) -> Result<bool, ReleaseInstallError> {
    if target.parent() != Some(namespace) {
        return Err(ReleaseInstallError::Io);
    }
    let metadata = match fs::symlink_metadata(target) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err(ReleaseInstallError::Io),
    };
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(ReleaseInstallError::Io);
    }
    let canonical = fs::canonicalize(target).map_err(|_| ReleaseInstallError::Io)?;
    if canonical != target || canonical.parent() != Some(namespace) {
        return Err(ReleaseInstallError::Io);
    }
    Ok(true)
}

fn install_candidate(
    candidate: &Path,
    namespace: &Path,
    target: &Path,
) -> Result<(), ReleaseInstallError> {
    install_candidate_with_rename(candidate, namespace, target, |source, target| {
        fs::rename(source, target)
    })
}

fn install_candidate_with_rename(
    candidate: &Path,
    namespace: &Path,
    target: &Path,
    rename: impl FnOnce(&Path, &Path) -> std::io::Result<()>,
) -> Result<(), ReleaseInstallError> {
    if validated_content_target(namespace, target)? {
        return Ok(());
    }
    match rename(candidate, target) {
        Ok(()) => validated_content_target(namespace, target).and_then(|exists| {
            if exists {
                Ok(())
            } else {
                Err(ReleaseInstallError::Io)
            }
        }),
        Err(_) if validated_content_target(namespace, target)? => Ok(()),
        Err(_) => Err(ReleaseInstallError::Io),
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DevActiveRelease {
    pub schema_version: u32,
    pub runtime_content_id: String,
    pub skill_content_id: String,
    pub runtime_version: String,
    pub skill_release_id: String,
    pub runtime_manifest_sha256: String,
    pub skill_manifest_sha256: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LegacyDevActiveRelease {
    pub runtime_sha256: String,
    pub skill_sha256: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum ParsedDevActiveRelease {
    V2(DevActiveRelease),
    ExtendedV1(DevActiveRelease),
    LegacyTwoField(LegacyDevActiveRelease),
}

pub(crate) fn parse_dev_active_pointer(
    bytes: &[u8],
) -> Result<ParsedDevActiveRelease, ReleaseInstallError> {
    if let Ok(active) = serde_json::from_slice::<DevActiveRelease>(bytes) {
        return match active.schema_version {
            DEV_ACTIVE_SCHEMA_VERSION => Ok(ParsedDevActiveRelease::V2(active)),
            1 => Ok(ParsedDevActiveRelease::ExtendedV1(active)),
            _ => Err(ReleaseInstallError::ManifestInvalid),
        };
    }
    let legacy: LegacyDevActiveRelease =
        serde_json::from_slice(bytes).map_err(|_| ReleaseInstallError::ManifestInvalid)?;
    if !is_lower_sha256(&legacy.runtime_sha256) || !is_lower_sha256(&legacy.skill_sha256) {
        return Err(ReleaseInstallError::ManifestInvalid);
    }
    Ok(ParsedDevActiveRelease::LegacyTwoField(legacy))
}

fn is_lower_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(crate) fn dev_active_pointer_matches(
    cache_root: &Path,
    runtime_lock: &RuntimeReleaseLock,
    skill_lock: &SkillReleaseLock,
    platform: RuntimePlatform,
) -> bool {
    let Some(runtime_assets) = runtime_lock.platform(platform) else {
        return false;
    };
    let Ok(bytes) =
        read_bounded_regular_nofollow(&cache_root.join("active-release.json"), 64 * 1024)
    else {
        return false;
    };
    let Ok(ParsedDevActiveRelease::V2(active)) = parse_dev_active_pointer(&bytes) else {
        return false;
    };
    active
        == DevActiveRelease {
            schema_version: DEV_ACTIVE_SCHEMA_VERSION,
            runtime_content_id: asset_set_content_id([
                &runtime_assets.archive,
                &runtime_assets.manifest,
                &runtime_assets.signature,
            ]),
            skill_content_id: asset_set_content_id([&skill_lock.bundle, &skill_lock.manifest]),
            runtime_version: runtime_assets.runtime_version.clone(),
            skill_release_id: skill_lock.release_id.clone(),
            runtime_manifest_sha256: runtime_assets.manifest.sha256.to_ascii_lowercase(),
            skill_manifest_sha256: skill_lock.manifest.sha256.to_ascii_lowercase(),
        }
}

pub(crate) fn write_dev_active_pointer(
    cache_root: &Path,
    active: &DevActiveRelease,
) -> Result<(), ReleaseInstallError> {
    let bytes = serde_json::to_vec_pretty(active).map_err(|_| ReleaseInstallError::Io)?;
    let mut temporary =
        tempfile::NamedTempFile::new_in(cache_root).map_err(|_| ReleaseInstallError::Io)?;
    temporary
        .write_all(&bytes)
        .map_err(|_| ReleaseInstallError::Io)?;
    temporary
        .write_all(b"\n")
        .map_err(|_| ReleaseInstallError::Io)?;
    temporary.flush().map_err(|_| ReleaseInstallError::Io)?;
    temporary
        .as_file()
        .sync_all()
        .map_err(|_| ReleaseInstallError::Io)?;
    let destination = cache_root.join("active-release.json");
    temporary
        .persist(destination)
        .map_err(|_| ReleaseInstallError::Io)?;
    Ok(())
}

pub(crate) fn normalize_release_path(value: &str) -> Result<PathBuf, ReleaseInstallError> {
    if value.is_empty() || value.contains('\\') {
        return Err(ReleaseInstallError::ManifestInvalid);
    }
    normalize_relative(Path::new(value)).map_err(|_| ReleaseInstallError::ManifestInvalid)
}

fn normalize_relative(path: &Path) -> Result<PathBuf, ReleaseInstallError> {
    if path.is_absolute() {
        return Err(ReleaseInstallError::ArchiveUnsafe);
    }
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Normal(part) => normalized.push(part),
            Component::CurDir => {}
            Component::Prefix(_) | Component::RootDir | Component::ParentDir => {
                return Err(ReleaseInstallError::ArchiveUnsafe);
            }
        }
    }
    if normalized.as_os_str().is_empty() {
        return Err(ReleaseInstallError::ArchiveUnsafe);
    }
    Ok(normalized)
}

fn collect_files(root: &Path) -> Result<BTreeSet<PathBuf>, ReleaseInstallError> {
    fn visit(
        root: &Path,
        directory: &Path,
        output: &mut BTreeSet<PathBuf>,
    ) -> Result<(), ReleaseInstallError> {
        for entry in fs::read_dir(directory).map_err(|_| ReleaseInstallError::Io)? {
            let entry = entry.map_err(|_| ReleaseInstallError::Io)?;
            let file_type = entry.file_type().map_err(|_| ReleaseInstallError::Io)?;
            if file_type.is_symlink() {
                return Err(ReleaseInstallError::ArchiveUnsafe);
            }
            if file_type.is_dir() {
                visit(root, &entry.path(), output)?;
            } else if file_type.is_file() {
                let relative = entry
                    .path()
                    .strip_prefix(root)
                    .map_err(|_| ReleaseInstallError::Io)?
                    .to_path_buf();
                output.insert(relative);
            } else {
                return Err(ReleaseInstallError::ArchiveUnsafe);
            }
        }
        Ok(())
    }
    let mut files = BTreeSet::new();
    visit(root, root, &mut files)?;
    Ok(files)
}

#[cfg(test)]
mod manifest_tests {
    use super::*;
    use crate::manifest::RuntimeFile;

    fn runtime_manifest(package_version: Option<&str>) -> RuntimeManifest {
        RuntimeManifest {
            schema_version: 1,
            runtime_version: "0.1.0-dev.1".to_string(),
            platform: RuntimePlatform::WindowsX64,
            created_at: "2026-07-11T00:00:00Z".to_string(),
            source_commit: "2a0ebb781505a2ff31011518acebb9131a9c1ca8".to_string(),
            codex_revision: "b07c6f718cbcc5b99551dfa1175fb569eb0a302f".to_string(),
            catalyst_package_version: package_version.map(str::to_string),
            private_skill_bundle_format: 2,
            private_protocol_version: 37,
            protocol_schema_digest:
                "5165667686fdea2393d5de44195a367eabb7b2fc83d3b9f6f2a1b7501aa19d15".to_string(),
            files: vec![RuntimeFile {
                path: "bin/catalyst-app-server.exe".to_string(),
                length: 1,
                sha256: "a".repeat(64),
            }],
        }
    }

    #[test]
    fn pinned_installer_accepts_legacy_manifest_without_package_version() {
        let lock: RuntimeReleaseLock =
            serde_json::from_str(include_str!("../tests/fixtures/runtime-lock.json")).unwrap();
        let assets = lock.platform(RuntimePlatform::WindowsX64).unwrap();

        assert_eq!(
            validate_runtime_manifest(
                &runtime_manifest(None),
                &lock,
                RuntimePlatform::WindowsX64,
                assets,
            ),
            Ok(())
        );
    }

    #[test]
    fn pinned_installer_rejects_present_mismatched_package_version() {
        let lock: RuntimeReleaseLock =
            serde_json::from_str(include_str!("../tests/fixtures/runtime-lock.json")).unwrap();
        let assets = lock.platform(RuntimePlatform::WindowsX64).unwrap();

        assert_eq!(
            validate_runtime_manifest(
                &runtime_manifest(Some("9.9.9")),
                &lock,
                RuntimePlatform::WindowsX64,
                assets,
            ),
            Err(ReleaseInstallError::ManifestInvalid)
        );
    }

    #[test]
    fn audited_manifest_limit_accepts_current_real_darwin_manifest() {
        let bytes =
            include_bytes!("../tests/fixtures/real-dev3/runtime-manifest-darwin-arm64.json");
        assert!(bytes.len() > 1024 * 1024);
        assert!(bytes.len() as u64 <= MAX_RELEASE_MANIFEST_BYTES);
    }

    #[test]
    fn manifest_limit_accepts_the_current_bundled_document_runtime() {
        // runtime-v0.1.0-dev.44 after bundling the document Python environment.
        const CURRENT_DARWIN_MANIFEST_BYTES: u64 = 4_333_514;
        const LEGACY_MANIFEST_LIMIT: u64 = 4 * 1024 * 1024;

        const { assert!(CURRENT_DARWIN_MANIFEST_BYTES > LEGACY_MANIFEST_LIMIT) };
        const { assert!(CURRENT_DARWIN_MANIFEST_BYTES <= MAX_RELEASE_MANIFEST_BYTES) };
    }

    #[test]
    fn manifest_validation_requires_canonical_digest_for_empty_files() {
        let lock: RuntimeReleaseLock =
            serde_json::from_str(include_str!("../tests/fixtures/runtime-lock.json")).unwrap();
        let assets = lock.platform(RuntimePlatform::WindowsX64).unwrap();
        let mut manifest = runtime_manifest(None);
        manifest.files[0].length = 0;
        manifest.files[0].sha256 = "a".repeat(64);
        assert_eq!(
            validate_runtime_manifest(&manifest, &lock, RuntimePlatform::WindowsX64, assets),
            Err(ReleaseInstallError::ManifestInvalid)
        );
        manifest.files[0].sha256 =
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855".to_string();
        assert_eq!(
            validate_runtime_manifest(&manifest, &lock, RuntimePlatform::WindowsX64, assets),
            Ok(())
        );
    }

    #[test]
    fn bounded_local_read_rejects_sparse_oversized_file_before_reading() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("manifest.json");
        let file = fs::File::create(&path).unwrap();
        file.set_len(MAX_RELEASE_MANIFEST_BYTES + 1).unwrap();
        assert_eq!(
            read_bounded_regular_nofollow(&path, MAX_RELEASE_MANIFEST_BYTES),
            Err(ReleaseInstallError::Integrity)
        );
    }

    #[cfg(unix)]
    #[test]
    fn bounded_local_read_rejects_symlink() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("target");
        fs::write(&target, b"{}").unwrap();
        let link = root.path().join("manifest.json");
        symlink(target, &link).unwrap();
        assert_eq!(
            read_bounded_regular_nofollow(&link, MAX_RELEASE_MANIFEST_BYTES),
            Err(ReleaseInstallError::Integrity)
        );
    }
}

#[cfg(test)]
mod tests {
    use std::io::{Cursor, Write};

    use zip::ZipWriter;
    use zip::write::SimpleFileOptions;

    use sha2::{Digest, Sha256};

    use super::{
        AssetLock, DEV_ACTIVE_SCHEMA_VERSION, ReleaseInstallError, asset_set_content_id,
        extract_runtime_archive, install_candidate_with_rename, resolve_provider_catalog,
        should_attach_production_bearer, verify_file,
    };

    #[test]
    fn production_bearer_is_attached_only_to_exact_github_api_asset_endpoints() {
        let allowed = [
            "https://api.github.com/repos/acme/runtime/releases/assets/123",
            "https://api.github.com:443/repos/acme/runtime/releases/assets/123",
        ];
        for value in allowed {
            assert!(should_attach_production_bearer(
                &reqwest::Url::parse(value).unwrap()
            ));
        }

        let rejected = [
            "https://api.github.com:444/repos/acme/runtime/releases/assets/123",
            "http://127.0.0.1/repos/acme/runtime/releases/assets/123",
            "https://127.0.0.1/repos/acme/runtime/releases/assets/123",
            "https://evil.example/repos/acme/runtime/releases/assets/123",
            "https://release-assets.githubusercontent.com/object",
            "https://api.github.com/repos/acme/runtime/releases/latest",
            "https://api.github.com/repos/acme/runtime/releases/assets/not-a-number",
        ];
        for value in rejected {
            assert!(!should_attach_production_bearer(
                &reqwest::Url::parse(value).unwrap()
            ));
        }
    }

    #[test]
    fn cache_v2_content_ids_are_domain_separated_from_legacy_ids() {
        let asset = AssetLock {
            url: "https://example.invalid/asset".to_string(),
            length: 42,
            sha256: "a".repeat(64),
        };
        let mut legacy = Sha256::new();
        legacy.update(asset.length.to_le_bytes());
        legacy.update(asset.sha256.as_bytes());
        legacy.update([0]);

        assert_eq!(DEV_ACTIVE_SCHEMA_VERSION, 2);
        assert_ne!(
            asset_set_content_id([&asset]),
            hex::encode(legacy.finalize())
        );
    }

    #[test]
    fn provider_catalog_is_optional_only_before_catalog_protocol() {
        let root = tempfile::tempdir().unwrap();
        assert_eq!(resolve_provider_catalog(root.path(), 41).unwrap(), None);
        assert_eq!(
            resolve_provider_catalog(root.path(), 43),
            Err(ReleaseInstallError::ManifestInvalid)
        );

        let catalog = root.path().join("provider-catalog.toml");
        std::fs::write(&catalog, b"version = 1").unwrap();
        assert_eq!(
            resolve_provider_catalog(root.path(), 43).unwrap(),
            Some(catalog)
        );
    }

    #[test]
    fn publish_race_accepts_a_winner_target_for_strict_outer_verification() {
        let root = tempfile::tempdir().unwrap();
        let namespace = std::fs::canonicalize(root.path()).unwrap();
        let candidate = namespace.join("candidate");
        let target = namespace.join("target");
        std::fs::create_dir(&candidate).unwrap();
        std::fs::write(candidate.join("complete"), b"signed-complete-tree").unwrap();

        install_candidate_with_rename(&candidate, &namespace, &target, |source, target| {
            std::fs::create_dir(target).unwrap();
            std::fs::copy(source.join("complete"), target.join("complete")).unwrap();
            Err(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                "race loser",
            ))
        })
        .unwrap();

        assert_eq!(
            std::fs::read(target.join("complete")).unwrap(),
            b"signed-complete-tree"
        );
    }

    #[test]
    fn publish_race_does_not_claim_that_the_winner_target_is_verified() {
        let root = tempfile::tempdir().unwrap();
        let namespace = std::fs::canonicalize(root.path()).unwrap();
        let candidate = namespace.join("candidate");
        let target = namespace.join("target");
        std::fs::create_dir(&candidate).unwrap();

        install_candidate_with_rename(&candidate, &namespace, &target, |_source, target| {
            std::fs::create_dir(target).unwrap();
            Err(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                "race loser",
            ))
        })
        .unwrap();

        assert!(!target.join("complete").exists());
    }

    #[test]
    fn archive_rejects_parent_path_entries() {
        let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
        archive
            .start_file("../escape.txt", SimpleFileOptions::default())
            .unwrap();
        archive.write_all(b"escape").unwrap();
        let bytes = archive.finish().unwrap().into_inner();
        let root = tempfile::tempdir().unwrap();
        let archive_path = root.path().join("runtime.zip");
        std::fs::write(&archive_path, bytes).unwrap();
        let destination = root.path().join("output");
        std::fs::create_dir(&destination).unwrap();

        assert_eq!(
            extract_runtime_archive(&archive_path, &destination),
            Err(ReleaseInstallError::ArchiveUnsafe)
        );
        assert!(!root.path().join("escape.txt").exists());
    }

    #[test]
    fn archive_accepts_a_root_directory_entry() {
        let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
        archive
            .add_directory("./", SimpleFileOptions::default())
            .unwrap();
        archive
            .start_file("./bin/server", SimpleFileOptions::default())
            .unwrap();
        archive.write_all(b"server").unwrap();
        let bytes = archive.finish().unwrap().into_inner();
        let root = tempfile::tempdir().unwrap();
        let archive_path = root.path().join("runtime.zip");
        std::fs::write(&archive_path, bytes).unwrap();
        let destination = root.path().join("output");
        std::fs::create_dir(&destination).unwrap();

        extract_runtime_archive(&archive_path, &destination).unwrap();
        assert_eq!(
            std::fs::read(destination.join("bin/server")).unwrap(),
            b"server"
        );
    }

    #[test]
    fn archive_accepts_the_current_bundled_runtime_file_count() {
        const CURRENT_BUNDLED_RUNTIME_FILES: usize = 21_000;
        let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
        for index in 0..CURRENT_BUNDLED_RUNTIME_FILES {
            archive
                .start_file(
                    format!("runtime/file-{index:05}"),
                    SimpleFileOptions::default(),
                )
                .unwrap();
        }
        let bytes = archive.finish().unwrap().into_inner();
        let root = tempfile::tempdir().unwrap();
        let archive_path = root.path().join("runtime.zip");
        std::fs::write(&archive_path, bytes).unwrap();
        let destination = root.path().join("output");
        std::fs::create_dir(&destination).unwrap();

        extract_runtime_archive(&archive_path, &destination).unwrap();
        assert!(
            destination
                .join(format!(
                    "runtime/file-{:05}",
                    CURRENT_BUNDLED_RUNTIME_FILES - 1
                ))
                .is_file()
        );
    }

    #[cfg(unix)]
    #[test]
    fn archive_restores_executable_file_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
        archive
            .start_file(
                "bin/catalyst-app-server",
                SimpleFileOptions::default().unix_permissions(0o755),
            )
            .unwrap();
        archive.write_all(b"server").unwrap();
        let bytes = archive.finish().unwrap().into_inner();
        let root = tempfile::tempdir().unwrap();
        let archive_path = root.path().join("runtime.zip");
        std::fs::write(&archive_path, bytes).unwrap();
        let destination = root.path().join("output");
        std::fs::create_dir(&destination).unwrap();

        extract_runtime_archive(&archive_path, &destination).unwrap();

        let mode = std::fs::metadata(destination.join("bin/catalyst-app-server"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o755);
    }

    #[test]
    fn large_file_verification_does_not_require_a_megabyte_stack_frame() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("large.bin");
        let bytes = vec![0x5a; 2 * 1024 * 1024];
        std::fs::write(&path, &bytes).unwrap();
        let digest = hex::encode(Sha256::digest(&bytes));

        verify_file(&path, bytes.len() as u64, &digest).unwrap();
    }
}

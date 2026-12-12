use std::fmt;
use std::fs;
use std::future::Future;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use futures_util::StreamExt;
use reqwest::header::{ACCEPT, AUTHORIZATION, HeaderMap, HeaderValue, USER_AGENT};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

use crate::installer::{
    ActivationPolicy, DEV_ACTIVE_SCHEMA_VERSION, DevActiveRelease, InstallHooks, InstallProgress,
    ParsedDevActiveRelease, dev_active_pointer_matches, parse_dev_active_pointer,
    prepare_runtime_with_client, verify_signature,
};
use crate::manifest::{RuntimeManifest, SkillManifest};
use crate::{
    AssetLock, RuntimePlatform, RuntimePlatformAssets, RuntimeReleaseLock, SkillReleaseLock,
};

const RUNTIME_TAG_PREFIX: &str = "runtime-v";
const SKILL_TAG_PREFIX: &str = "skills-v";
const MAX_RELEASES_RESPONSE_BYTES: u64 = 4 * 1024 * 1024;
// Must admit the signed file inventory for the bundled document Runtime (currently ~4.33 MiB).
const MAX_MANIFEST_BYTES: u64 = 8 * 1024 * 1024;
const MAX_SIGNATURE_BYTES: u64 = 16 * 1024;
const GITHUB_ACCEPT: &str = "application/vnd.github+json";
const USER_AGENT_VALUE: &str = "catalyst-workbench-release-runtime/0.1";
const MAX_RUNTIME_CANDIDATES: usize = 8;
const MAX_SKILL_CANDIDATES: usize = 8;

#[derive(Clone, Copy)]
struct DiscoveryLimits {
    connect_timeout: Duration,
    read_timeout: Duration,
    request_timeout: Duration,
    overall_timeout: Duration,
}

impl Default for DiscoveryLimits {
    fn default() -> Self {
        Self {
            connect_timeout: Duration::from_secs(5),
            read_timeout: Duration::from_secs(10),
            request_timeout: Duration::from_secs(20),
            overall_timeout: Duration::from_secs(60),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) struct GithubRelease {
    pub tag_name: String,
    pub draft: bool,
    pub prerelease: bool,
    pub published_at: Option<String>,
    pub assets: Vec<GithubAsset>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) struct GithubAsset {
    pub id: u64,
    pub name: String,
    pub size: u64,
    pub digest: Option<String>,
    pub url: String,
}

#[derive(Clone)]
pub struct DevUpdateRequest {
    pub repository: String,
    pub api_base: String,
    pub token: String,
    pub draft_tag: Option<String>,
    pub platform: RuntimePlatform,
    pub cache_root: PathBuf,
    pub runtime_trust: RuntimeReleaseLock,
    pub skill_trust: SkillReleaseLock,
}

impl fmt::Debug for DevUpdateRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("DevUpdateRequest")
            .field("repository", &self.repository)
            .field("api_base", &self.api_base)
            .field("token", &"[REDACTED]")
            .field("draft_tag", &self.draft_tag)
            .field("platform", &self.platform)
            .field("cache_root", &self.cache_root)
            .field("runtime_trust", &self.runtime_trust)
            .field("skill_trust", &self.skill_trust)
            .finish()
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevPreparedRuntime {
    pub status: &'static str,
    pub updated: bool,
    pub runtime_version: String,
    pub skill_release_id: String,
    pub app_server: PathBuf,
    pub private_skills_release: PathBuf,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum DevUpdateProgress {
    Checking,
    Selected {
        runtime: String,
        skills: String,
    },
    Downloading {
        asset: String,
        received: u64,
        total: u64,
    },
    Verifying,
    Activating,
}

/// Metadata extracted from an authenticated candidate manifest.
#[derive(Clone, Debug, Eq, PartialEq)]
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) struct DevReleaseCandidate {
    pub release: GithubRelease,
    pub kind: DevReleaseKind,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) enum DevReleaseKind {
    Runtime {
        runtime_version: String,
        platform: RuntimePlatform,
        catalyst_package_version: String,
        source_commit: String,
        codex_revision: String,
        private_skill_bundle_format: u32,
        private_protocol_version: u32,
        protocol_schema_digest: String,
    },
    Skills {
        release_id: String,
        release_sequence: u64,
        bundle_format_version: u32,
        minimum_app_server_version: String,
        maximum_app_server_version: String,
        minimum_private_protocol_version: u32,
        maximum_private_protocol_version: u32,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeCompatibilityEnvelope {
    schema_version: u32,
    runtime_version: String,
    platform: RuntimePlatform,
    private_skill_bundle_format: u32,
    private_protocol_version: u32,
    protocol_schema_digest: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) struct SelectedDevReleasePair {
    pub runtime: DevReleaseCandidate,
    pub skills: DevReleaseCandidate,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) struct DiscoveredPair {
    pub runtime: RuntimeReleaseLock,
    pub skills: SkillReleaseLock,
}

#[derive(Clone, Copy, Debug, Error, Eq, PartialEq)]
pub enum DevUpdateError {
    #[error("development Runtime update request is invalid")]
    RequestInvalid,
    #[error("development release metadata download failed")]
    DiscoveryFailed,
    #[error("development release candidate is invalid")]
    CandidateInvalid,
    #[error("no compatible Runtime and Skill release pair exists")]
    CompatiblePairMissing,
    #[error("development Runtime updates do not support this platform")]
    UnsupportedPlatform,
    #[error("active development Runtime cache is invalid")]
    ActiveCacheInvalid,
    #[error("development Runtime preparation failed")]
    PreparationFailed,
    #[error("development release rollback is not allowed")]
    RollbackRejected,
}

/// Validate committed Runtime and Skill trust locks before development release discovery.
///
/// The returned error is intentionally field-free so callers can report a stable failure without
/// exposing lock contents.
pub fn validate_dev_trust_locks(
    runtime: &RuntimeReleaseLock,
    skills: &SkillReleaseLock,
) -> Result<(), DevUpdateError> {
    runtime
        .validate()
        .map_err(|_| DevUpdateError::CandidateInvalid)?;
    skills
        .validate()
        .map_err(|_| DevUpdateError::CandidateInvalid)
}

impl DevUpdateError {
    pub const fn code(self) -> &'static str {
        match self {
            Self::RequestInvalid => "dev_update_request_invalid",
            Self::DiscoveryFailed => "dev_release_discovery_failed",
            Self::CandidateInvalid => "dev_release_candidate_invalid",
            Self::CompatiblePairMissing => "dev_release_compatible_pair_missing",
            Self::UnsupportedPlatform => "dev_release_platform_unsupported",
            Self::ActiveCacheInvalid => "dev_active_cache_invalid",
            Self::PreparationFailed => "dev_runtime_preparation_failed",
            Self::RollbackRejected => "dev_release_rollback_rejected",
        }
    }
}

const CACHE_UPDATE_LOCK_WAIT: Duration = Duration::from_secs(60);

/// Discover, authenticate, download, verify, and atomically activate a development release pair.
///
/// Discovery is mandatory on every invocation. An unchanged authenticated pair uses the trusted
/// active-pointer fast path; every newly selected pair passes complete tree verification before
/// the single pair pointer is replaced. Progress callbacks run synchronously on the updater task
/// and therefore must return promptly; the update deadline can preempt stalled asynchronous I/O,
/// but not a caller that blocks inside its own callback.
pub async fn prepare_dev_runtime<F>(
    request: DevUpdateRequest,
    progress: F,
) -> Result<DevPreparedRuntime, DevUpdateError>
where
    F: FnMut(DevUpdateProgress),
{
    prepare_dev_runtime_with_limits(
        request,
        progress,
        DiscoveryLimits::default(),
        DiscoveryLimits {
            connect_timeout: Duration::from_secs(10),
            read_timeout: Duration::from_secs(30),
            request_timeout: Duration::from_secs(60 * 30),
            overall_timeout: Duration::from_secs(60 * 30),
        },
    )
    .await
}

async fn prepare_dev_runtime_with_limits<F>(
    request: DevUpdateRequest,
    mut progress: F,
    discovery_limits: DiscoveryLimits,
    download_limits: DiscoveryLimits,
) -> Result<DevPreparedRuntime, DevUpdateError>
where
    F: FnMut(DevUpdateProgress),
{
    let mut request = request;
    let lease = acquire_cache_update_lock(&request.cache_root, CACHE_UPDATE_LOCK_WAIT).await?;
    request.cache_root = lease.canonical_root().to_path_buf();
    progress(DevUpdateProgress::Checking);
    lease
        .validate()
        .map_err(|_| DevUpdateError::PreparationFailed)?;
    let pair = with_discovery_deadline(
        discover_dev_release_pair_inner(&request, discovery_limits),
        discovery_limits.overall_timeout,
    )
    .await?;
    let selected_runtime = pair
        .runtime
        .platform(request.platform)
        .ok_or(DevUpdateError::CandidateInvalid)?;
    progress(DevUpdateProgress::Selected {
        runtime: selected_runtime.runtime_version.clone(),
        skills: pair.skills.release_id.clone(),
    });
    lease
        .validate()
        .map_err(|_| DevUpdateError::PreparationFailed)?;

    if dev_active_pointer_matches(
        &request.cache_root,
        &pair.runtime,
        &pair.skills,
        request.platform,
    ) {
        return resolve_active_dev_runtime(&request);
    }

    let api_base = validate_api_base(&request.api_base)?;
    let client = github_client(&request.token, &api_base, download_limits)?;
    let mut install_progress = |event| match event {
        InstallProgress::Downloading {
            asset,
            received,
            total,
        } => progress(DevUpdateProgress::Downloading {
            asset: asset.to_string(),
            received,
            total,
        }),
        InstallProgress::Verifying => progress(DevUpdateProgress::Verifying),
        InstallProgress::Activating => progress(DevUpdateProgress::Activating),
    };
    let mut pre_activation = |cache_root: &Path| {
        lease
            .validate_for(cache_root)
            .map_err(|_| crate::ReleaseInstallError::Io)
    };
    let mut hooks = InstallHooks {
        progress: &mut install_progress,
        pre_activation: &mut pre_activation,
        activation_policy: ActivationPolicy::WriteDevPointer,
    };
    // This deadline cancels stalled asynchronous downloads. Synchronous extraction and hashing
    // sections run to their next Tokio yield before the deadline is observed, which also ensures
    // they cannot be interrupted midway through the final atomic pointer replacement.
    let prepared = tokio::time::timeout(
        download_limits.overall_timeout,
        prepare_runtime_with_client(
            &pair.runtime,
            &pair.skills,
            request.platform,
            &request.cache_root,
            &client,
            false,
            &mut hooks,
        ),
    )
    .await
    .map_err(|_| DevUpdateError::PreparationFailed)?
    .map_err(|_| DevUpdateError::PreparationFailed)?;
    Ok(DevPreparedRuntime {
        status: "ready",
        updated: true,
        runtime_version: prepared.runtime_version,
        skill_release_id: prepared.skill_release_id,
        app_server: prepared.app_server,
        private_skills_release: prepared.private_skills_release,
    })
}

pub(crate) async fn acquire_cache_update_lock(
    cache_root: &Path,
    wait: Duration,
) -> Result<CacheLease, DevUpdateError> {
    let cache_root = cache_root.to_path_buf();
    tokio::task::spawn_blocking(move || acquire_cache_update_lock_blocking(&cache_root, wait))
        .await
        .map_err(|_| DevUpdateError::PreparationFailed)?
}

fn acquire_cache_update_lock_blocking(
    cache_root: &Path,
    wait: Duration,
) -> Result<CacheLease, DevUpdateError> {
    fs::create_dir_all(cache_root).map_err(|_| DevUpdateError::PreparationFailed)?;
    let cache_root = fs::canonicalize(cache_root).map_err(|_| DevUpdateError::PreparationFailed)?;
    let root_metadata =
        fs::symlink_metadata(&cache_root).map_err(|_| DevUpdateError::PreparationFailed)?;
    if root_metadata.file_type().is_symlink() || !root_metadata.is_dir() {
        return Err(DevUpdateError::PreparationFailed);
    }
    let root_identity = path_identity(&cache_root).ok_or(DevUpdateError::PreparationFailed)?;
    let lock_path = cache_root.join(".dev-update.lock");
    let open_existing = || {
        let metadata =
            fs::symlink_metadata(&lock_path).map_err(|_| DevUpdateError::PreparationFailed)?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err(DevUpdateError::PreparationFailed);
        }
        open_existing_cache_lock(&lock_path)
    };
    let file = match fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&lock_path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => open_existing()?,
        Err(_) => return Err(DevUpdateError::PreparationFailed),
    };
    let metadata =
        fs::symlink_metadata(&lock_path).map_err(|_| DevUpdateError::PreparationFailed)?;
    let opened = file
        .metadata()
        .map_err(|_| DevUpdateError::PreparationFailed)?;
    if metadata.file_type().is_symlink()
        || !metadata.is_file()
        || !opened.is_file()
        || fs::canonicalize(&lock_path).map_err(|_| DevUpdateError::PreparationFailed)? != lock_path
    {
        return Err(DevUpdateError::PreparationFailed);
    }
    let deadline = std::time::Instant::now() + wait;
    loop {
        match file.try_lock() {
            Ok(()) => {
                let lock_identity =
                    opened_file_identity(&file).ok_or(DevUpdateError::PreparationFailed)?;
                let lease = CacheLease {
                    file,
                    canonical_root: cache_root,
                    root_identity,
                    lock_identity,
                };
                lease.validate()?;
                return Ok(lease);
            }
            Err(std::fs::TryLockError::WouldBlock) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => return Err(DevUpdateError::PreparationFailed),
        }
    }
}

#[cfg(unix)]
fn open_existing_cache_lock(path: &Path) -> Result<fs::File, DevUpdateError> {
    use rustix::fs::{Mode, OFlags};

    let owned = rustix::fs::open(
        path,
        OFlags::RDWR | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(|_| DevUpdateError::PreparationFailed)?;
    let file = fs::File::from(owned);
    if !file
        .metadata()
        .map_err(|_| DevUpdateError::PreparationFailed)?
        .is_file()
    {
        return Err(DevUpdateError::PreparationFailed);
    }
    Ok(file)
}

#[cfg(windows)]
fn open_existing_cache_lock(path: &Path) -> Result<fs::File, DevUpdateError> {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::{GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, CreateFileW, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, GetFileInformationByHandle, OPEN_EXISTING,
    };

    let mut wide = path.as_os_str().encode_wide().collect::<Vec<_>>();
    if wide.contains(&0) {
        return Err(DevUpdateError::PreparationFailed);
    }
    wide.push(0);
    // SAFETY: The NUL-terminated path remains live; a successful handle is transferred once.
    let raw = unsafe {
        CreateFileW(
            wide.as_ptr(),
            GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    };
    if raw == INVALID_HANDLE_VALUE || raw.is_null() {
        return Err(DevUpdateError::PreparationFailed);
    }
    // SAFETY: CreateFileW returned one valid handle transferred exactly once.
    let owned = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut information = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: The handle is live and information is valid writable storage.
    if unsafe { GetFileInformationByHandle(raw, &mut information) } == 0
        || information.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)
            != 0
    {
        return Err(DevUpdateError::PreparationFailed);
    }
    Ok(fs::File::from(owned))
}

#[cfg(not(any(unix, windows)))]
fn open_existing_cache_lock(path: &Path) -> Result<fs::File, DevUpdateError> {
    fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .map_err(|_| DevUpdateError::PreparationFailed)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct FileIdentity {
    volume: u64,
    index: u64,
}

#[cfg(unix)]
fn metadata_identity(metadata: &fs::Metadata) -> FileIdentity {
    use std::os::unix::fs::MetadataExt;
    FileIdentity {
        volume: metadata.dev(),
        index: metadata.ino(),
    }
}

#[cfg(unix)]
fn path_identity(path: &Path) -> Option<FileIdentity> {
    fs::symlink_metadata(path)
        .ok()
        .map(|metadata| metadata_identity(&metadata))
}

#[cfg(unix)]
fn opened_file_identity(file: &fs::File) -> Option<FileIdentity> {
    file.metadata()
        .ok()
        .map(|metadata| metadata_identity(&metadata))
}

#[cfg(windows)]
fn handle_identity(handle: windows_sys::Win32::Foundation::HANDLE) -> Option<FileIdentity> {
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };

    let mut information = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: `handle` is owned by the caller for the duration of this call, and `information`
    // points to writable storage of exactly the structure required by the Win32 API.
    if unsafe { GetFileInformationByHandle(handle, &mut information) } == 0 {
        return None;
    }
    Some(FileIdentity {
        volume: u64::from(information.dwVolumeSerialNumber),
        index: (u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow),
    })
}

#[cfg(windows)]
fn path_identity(path: &Path) -> Option<FileIdentity> {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };

    let mut wide_path: Vec<u16> = path.as_os_str().encode_wide().collect();
    if wide_path.contains(&0) {
        return None;
    }
    wide_path.push(0);
    // SAFETY: `wide_path` is NUL-terminated and remains alive for the call. Null security/template
    // pointers request default behavior. The returned handle is checked before ownership transfer.
    let handle = unsafe {
        CreateFileW(
            wide_path.as_ptr(),
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE || handle.is_null() {
        return None;
    }
    // SAFETY: `CreateFileW` returned a unique valid owned handle, which is transferred exactly once
    // to `OwnedHandle`; its Drop implementation closes the handle on every return path.
    let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
    handle_identity(handle.as_raw_handle())
}

#[cfg(windows)]
fn opened_file_identity(file: &fs::File) -> Option<FileIdentity> {
    use std::os::windows::io::AsRawHandle;
    handle_identity(file.as_raw_handle())
}

#[cfg(not(any(unix, windows)))]
fn path_identity(_path: &Path) -> Option<FileIdentity> {
    None
}

#[cfg(not(any(unix, windows)))]
fn opened_file_identity(_file: &fs::File) -> Option<FileIdentity> {
    None
}

pub(crate) struct CacheLease {
    file: fs::File,
    canonical_root: PathBuf,
    root_identity: FileIdentity,
    lock_identity: FileIdentity,
}

impl CacheLease {
    pub(crate) fn canonical_root(&self) -> &Path {
        &self.canonical_root
    }

    pub(crate) fn validate_for(&self, expected_root: &Path) -> Result<(), DevUpdateError> {
        if expected_root != self.canonical_root {
            return Err(DevUpdateError::PreparationFailed);
        }
        self.validate()
    }

    pub(crate) fn validate(&self) -> Result<(), DevUpdateError> {
        let root = fs::symlink_metadata(&self.canonical_root)
            .map_err(|_| DevUpdateError::PreparationFailed)?;
        if root.file_type().is_symlink()
            || !root.is_dir()
            || path_identity(&self.canonical_root) != Some(self.root_identity)
            || fs::canonicalize(&self.canonical_root)
                .map_err(|_| DevUpdateError::PreparationFailed)?
                != self.canonical_root
        {
            return Err(DevUpdateError::PreparationFailed);
        }
        let lock_path = self.canonical_root.join(".dev-update.lock");
        let lock =
            fs::symlink_metadata(&lock_path).map_err(|_| DevUpdateError::PreparationFailed)?;
        let opened = self
            .file
            .metadata()
            .map_err(|_| DevUpdateError::PreparationFailed)?;
        if lock.file_type().is_symlink()
            || !lock.is_file()
            || !opened.is_file()
            || path_identity(&lock_path) != Some(self.lock_identity)
            || opened_file_identity(&self.file) != Some(self.lock_identity)
            || fs::canonicalize(&lock_path).map_err(|_| DevUpdateError::PreparationFailed)?
                != lock_path
        {
            return Err(DevUpdateError::PreparationFailed);
        }
        Ok(())
    }
}

/// Resolve a previously verified development release without hashing its installed file tree.
///
/// This is intentionally limited to the active development pointer. Newly downloaded content
/// must still pass the installer's complete file-set and SHA-256 verification before activation.
pub fn resolve_active_dev_runtime(
    request: &DevUpdateRequest,
) -> Result<DevPreparedRuntime, DevUpdateError> {
    if !request.platform.supports_dev_updates() {
        return Err(DevUpdateError::UnsupportedPlatform);
    }
    request
        .runtime_trust
        .validate()
        .map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    request
        .skill_trust
        .validate()
        .map_err(|_| DevUpdateError::ActiveCacheInvalid)?;

    let cache_root =
        fs::canonicalize(&request.cache_root).map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    if !cache_root.is_absolute() {
        return Err(DevUpdateError::ActiveCacheInvalid);
    }
    let pointer_bytes =
        read_checked_file(&cache_root, Path::new("active-release.json"), 64 * 1024)?;
    let ParsedDevActiveRelease::V2(active) =
        parse_dev_active_pointer(&pointer_bytes).map_err(|_| DevUpdateError::ActiveCacheInvalid)?
    else {
        return Err(DevUpdateError::ActiveCacheInvalid);
    };
    validate_active_pointer(&active)?;

    let runtime_root =
        checked_content_directory(&cache_root, "runtime", &active.runtime_content_id)?;
    let skill_root = checked_content_directory(&cache_root, "skills", &active.skill_content_id)?;
    let runtime_manifest_bytes = read_checked_file(
        &runtime_root,
        Path::new("runtime-manifest.json"),
        MAX_MANIFEST_BYTES,
    )?;
    let runtime_signature_bytes = read_checked_file(
        &runtime_root,
        Path::new("runtime-manifest.sig"),
        MAX_SIGNATURE_BYTES,
    )?;
    let skill_manifest_bytes = read_checked_file(
        &skill_root,
        Path::new("private-skills-manifest.json"),
        MAX_MANIFEST_BYTES,
    )?;
    if sha256_bytes(&runtime_manifest_bytes) != active.runtime_manifest_sha256
        || sha256_bytes(&skill_manifest_bytes) != active.skill_manifest_sha256
    {
        return Err(DevUpdateError::ActiveCacheInvalid);
    }
    verify_signature(
        &runtime_manifest_bytes,
        &runtime_signature_bytes,
        &request.runtime_trust.signing_key_id,
        &request.runtime_trust.signing_public_key_pem,
    )
    .map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    let runtime_manifest: RuntimeManifest = serde_json::from_slice(&runtime_manifest_bytes)
        .map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    let skill_manifest: SkillManifest = serde_json::from_slice(&skill_manifest_bytes)
        .map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    let package_version = validate_active_runtime_manifest(
        &runtime_manifest,
        &active,
        request.platform,
        &request.runtime_trust,
    )?;
    validate_active_skill_manifest(&skill_manifest, &active, &request.skill_trust)?;
    validate_active_compatibility(&runtime_manifest, &skill_manifest, &package_version)?;

    let entrypoint = match request.platform {
        RuntimePlatform::WindowsX64 => Path::new("bin/catalyst-app-server.exe"),
        RuntimePlatform::DarwinArm64 => Path::new("bin/catalyst-app-server"),
        RuntimePlatform::DarwinX64 => return Err(DevUpdateError::UnsupportedPlatform),
    };
    if runtime_manifest
        .files
        .iter()
        .filter(|file| file.path == entrypoint.to_string_lossy())
        .count()
        != 1
    {
        return Err(DevUpdateError::ActiveCacheInvalid);
    }
    let app_server = checked_regular_file(&runtime_root, entrypoint)?;
    let _bundle = checked_regular_file(&skill_root, Path::new("private-skills.bundle"))?;
    #[cfg(unix)]
    if request.platform == RuntimePlatform::DarwinArm64 {
        use std::os::unix::fs::PermissionsExt;

        let mode = fs::metadata(&app_server)
            .map_err(|_| DevUpdateError::ActiveCacheInvalid)?
            .permissions()
            .mode();
        if mode & 0o111 == 0 {
            return Err(DevUpdateError::ActiveCacheInvalid);
        }
    }

    Ok(DevPreparedRuntime {
        status: "ready",
        updated: false,
        runtime_version: active.runtime_version,
        skill_release_id: active.skill_release_id,
        app_server,
        private_skills_release: skill_root,
    })
}

fn validate_active_pointer(active: &DevActiveRelease) -> Result<(), DevUpdateError> {
    if active.schema_version != DEV_ACTIVE_SCHEMA_VERSION {
        return Err(DevUpdateError::ActiveCacheInvalid);
    }
    validate_active_pointer_fields(active)
}

fn validate_active_pointer_fields(active: &DevActiveRelease) -> Result<(), DevUpdateError> {
    if !is_lower_sha256(&active.runtime_content_id)
        || !is_lower_sha256(&active.skill_content_id)
        || active.runtime_version.trim().is_empty()
        || active.skill_release_id.trim().is_empty()
        || !is_lower_sha256(&active.runtime_manifest_sha256)
        || !is_lower_sha256(&active.skill_manifest_sha256)
    {
        return Err(DevUpdateError::ActiveCacheInvalid);
    }
    Ok(())
}

fn checked_content_directory(
    cache_root: &Path,
    namespace: &str,
    content_id: &str,
) -> Result<PathBuf, DevUpdateError> {
    let namespace = cache_root.join(namespace);
    let metadata =
        fs::symlink_metadata(&namespace).map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(DevUpdateError::ActiveCacheInvalid);
    }
    let namespace = fs::canonicalize(namespace).map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    if !namespace.starts_with(cache_root) || namespace == cache_root {
        return Err(DevUpdateError::ActiveCacheInvalid);
    }
    let target = namespace.join(content_id);
    let metadata = fs::symlink_metadata(&target).map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(DevUpdateError::ActiveCacheInvalid);
    }
    let target = fs::canonicalize(target).map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    if !target.starts_with(&namespace) || target == namespace {
        return Err(DevUpdateError::ActiveCacheInvalid);
    }
    Ok(target)
}

fn read_checked_file(
    root: &Path,
    relative: &Path,
    maximum: u64,
) -> Result<Vec<u8>, DevUpdateError> {
    let path = checked_regular_file(root, relative)?;
    let metadata = fs::symlink_metadata(&path).map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    if metadata.file_type().is_symlink() || !metadata.is_file() || metadata.len() > maximum {
        return Err(DevUpdateError::ActiveCacheInvalid);
    }
    let file = fs::File::open(&path).map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    let opened = file
        .metadata()
        .map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    let current = fs::symlink_metadata(&path).map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    if current.file_type().is_symlink()
        || !current.is_file()
        || current.len() > maximum
        || !opened.is_file()
        || opened.len() > maximum
    {
        return Err(DevUpdateError::ActiveCacheInvalid);
    }
    let mut bytes = Vec::new();
    file.take(maximum + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    if bytes.len() as u64 > maximum {
        return Err(DevUpdateError::ActiveCacheInvalid);
    }
    Ok(bytes)
}

fn checked_regular_file(root: &Path, relative: &Path) -> Result<PathBuf, DevUpdateError> {
    if relative.is_absolute() {
        return Err(DevUpdateError::ActiveCacheInvalid);
    }
    let mut current = root.to_path_buf();
    let mut components = relative.components().peekable();
    while let Some(component) = components.next() {
        let Component::Normal(part) = component else {
            return Err(DevUpdateError::ActiveCacheInvalid);
        };
        current.push(part);
        let metadata =
            fs::symlink_metadata(&current).map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
        if metadata.file_type().is_symlink()
            || (components.peek().is_some() && !metadata.is_dir())
            || (components.peek().is_none() && !metadata.is_file())
        {
            return Err(DevUpdateError::ActiveCacheInvalid);
        }
    }
    let canonical = fs::canonicalize(current).map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    if !canonical.starts_with(root) || canonical == root {
        return Err(DevUpdateError::ActiveCacheInvalid);
    }
    Ok(canonical)
}

fn validate_active_runtime_manifest(
    manifest: &RuntimeManifest,
    active: &DevActiveRelease,
    platform: RuntimePlatform,
    trust: &RuntimeReleaseLock,
) -> Result<String, DevUpdateError> {
    let trust = trust
        .platform(platform)
        .ok_or(DevUpdateError::ActiveCacheInvalid)?;
    let runtime_version = Version::parse(&manifest.runtime_version)
        .map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    if manifest.schema_version != 1
        || runtime_version.pre.is_empty()
        || manifest.runtime_version != active.runtime_version
        || manifest.platform != platform
        || manifest.created_at.trim().is_empty()
        || !is_git_revision(&manifest.source_commit)
        || !is_git_revision(&manifest.codex_revision)
        || manifest.private_skill_bundle_format != trust.private_skill_bundle_format
        || manifest.private_protocol_version != trust.private_protocol_version
        || manifest.protocol_schema_digest != trust.protocol_schema_digest
        || manifest.files.is_empty()
        || manifest
            .files
            .iter()
            .any(|file| !safe_manifest_path(&file.path) || !file.has_valid_digest())
    {
        return Err(DevUpdateError::ActiveCacheInvalid);
    }
    let base = Version::new(
        runtime_version.major,
        runtime_version.minor,
        runtime_version.patch,
    );
    if let Some(version) = &manifest.catalyst_package_version {
        let package = Version::parse(version).map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
        if package != base {
            return Err(DevUpdateError::ActiveCacheInvalid);
        }
        return Ok(version.clone());
    }
    if Version::parse(&trust.catalyst_package_version).is_ok_and(|trusted| trusted == base) {
        return Ok(trust.catalyst_package_version.clone());
    }
    Err(DevUpdateError::ActiveCacheInvalid)
}

fn validate_active_skill_manifest(
    manifest: &SkillManifest,
    active: &DevActiveRelease,
    trust: &SkillReleaseLock,
) -> Result<(), DevUpdateError> {
    let minimum = Version::parse(&manifest.minimum_app_server_version)
        .map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    let maximum = Version::parse(&manifest.maximum_app_server_version)
        .map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    if manifest.schema_version != 2
        || manifest.release_id != active.skill_release_id
        || !manifest.release_id.starts_with(SKILL_TAG_PREFIX)
        || manifest.release_sequence == 0
        || manifest.created_at.trim().is_empty()
        || manifest.bundle_format_version != trust.bundle_format_version
        || manifest.bundle_length == 0
        || !is_sha256(&manifest.bundle_sha256)
        || manifest.package_count == 0
        || minimum > maximum
        || manifest.minimum_private_protocol_version == 0
        || manifest.minimum_private_protocol_version > manifest.maximum_private_protocol_version
    {
        return Err(DevUpdateError::ActiveCacheInvalid);
    }
    Ok(())
}

fn validate_active_compatibility(
    runtime: &RuntimeManifest,
    skills: &SkillManifest,
    package_version: &str,
) -> Result<(), DevUpdateError> {
    let app = Version::parse(package_version).map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    let minimum = Version::parse(&skills.minimum_app_server_version)
        .map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    let maximum = Version::parse(&skills.maximum_app_server_version)
        .map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    if app < minimum
        || app > maximum
        || runtime.private_skill_bundle_format != skills.bundle_format_version
        || runtime.private_protocol_version < skills.minimum_private_protocol_version
        || runtime.private_protocol_version > skills.maximum_private_protocol_version
    {
        return Err(DevUpdateError::ActiveCacheInvalid);
    }
    Ok(())
}

fn is_lower_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn sha256_bytes(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) async fn discover_dev_release_pair(
    request: &DevUpdateRequest,
) -> Result<DiscoveredPair, DevUpdateError> {
    let limits = DiscoveryLimits::default();
    with_discovery_deadline(
        discover_dev_release_pair_inner(request, limits),
        limits.overall_timeout,
    )
    .await
}

async fn with_discovery_deadline<T>(
    future: impl Future<Output = Result<T, DevUpdateError>>,
    deadline: Duration,
) -> Result<T, DevUpdateError> {
    tokio::time::timeout(deadline, future)
        .await
        .map_err(|_| DevUpdateError::DiscoveryFailed)?
}

async fn discover_dev_release_pair_inner(
    request: &DevUpdateRequest,
    limits: DiscoveryLimits,
) -> Result<DiscoveredPair, DevUpdateError> {
    if !request.platform.supports_dev_updates() {
        return Err(DevUpdateError::UnsupportedPlatform);
    }
    validate_dev_trust_locks(&request.runtime_trust, &request.skill_trust)?;
    let repository = validate_repository(&request.repository)?;
    let api_base = validate_api_base(&request.api_base)?;
    if request.token.trim().is_empty() {
        return Err(DevUpdateError::RequestInvalid);
    }
    validate_draft_tag(request.draft_tag.as_deref())?;
    let client = github_client(&request.token, &api_base, limits)?;
    let releases_url = format!(
        "{}/repos/{}/{}/releases?per_page=100",
        api_base.as_str().trim_end_matches('/'),
        repository.0,
        repository.1
    );
    let response = client
        .get(releases_url)
        .send()
        .await
        .map_err(|_| DevUpdateError::DiscoveryFailed)?
        .error_for_status()
        .map_err(|_| DevUpdateError::DiscoveryFailed)?;
    let release_bytes = read_bounded(response, MAX_RELEASES_RESPONSE_BYTES)
        .await
        .map_err(|_| DevUpdateError::DiscoveryFailed)?;
    let releases: Vec<GithubRelease> =
        serde_json::from_slice(&release_bytes).map_err(|_| DevUpdateError::DiscoveryFailed)?;

    let (runtime_draft, skill_draft) = requested_draft(request.draft_tag.as_deref());
    let mut runtime_releases = releases
        .iter()
        .filter(|release| metadata_release_is_eligible(release, runtime_draft))
        .filter_map(|release| {
            let version = release.tag_name.strip_prefix(RUNTIME_TAG_PREFIX)?;
            let parsed = Version::parse(version).ok()?;
            (!parsed.pre.is_empty() && runtime_release_applies(release, request.platform))
                .then_some((parsed, release))
        })
        .collect::<Vec<_>>();
    runtime_releases.sort_by(|(left, _), (right, _)| right.cmp(left));
    runtime_releases.truncate(MAX_RUNTIME_CANDIDATES);
    let mut skill_releases = releases
        .iter()
        .filter(|release| metadata_release_is_eligible(release, skill_draft))
        .filter(|release| release.tag_name.starts_with(SKILL_TAG_PREFIX))
        .collect::<Vec<_>>();
    skill_releases.truncate(MAX_SKILL_CANDIDATES);
    if runtime_releases.is_empty() || skill_releases.is_empty() {
        return Err(DevUpdateError::CompatiblePairMissing);
    }

    let mut candidates = Vec::with_capacity(runtime_releases.len() + skill_releases.len());
    for (_, release) in runtime_releases {
        if let Some(candidate) = authenticate_runtime_release(
            &client,
            &api_base,
            repository,
            release,
            request.platform,
            &request.runtime_trust,
        )
        .await?
        {
            candidates.push(candidate);
        }
    }
    if !candidates
        .iter()
        .any(|candidate| matches!(candidate.kind, DevReleaseKind::Runtime { .. }))
    {
        return Err(DevUpdateError::CandidateInvalid);
    }
    for release in skill_releases {
        candidates.push(
            authenticate_skill_release(
                &client,
                &api_base,
                repository,
                release,
                &request.skill_trust,
            )
            .await?,
        );
    }
    let selected = select_dev_release_pair(
        &candidates,
        request.platform,
        request.draft_tag.as_deref(),
        &request.runtime_trust,
        &request.skill_trust,
    )?;
    let runtime = runtime_lock_from_candidate(&selected.runtime, &request.runtime_trust)?;
    let skills = skill_lock_from_candidate(&selected.skills)?;
    runtime
        .validate()
        .map_err(|_| DevUpdateError::CandidateInvalid)?;
    skills
        .validate()
        .map_err(|_| DevUpdateError::CandidateInvalid)?;
    enforce_no_rollback(request, &runtime, &skills)?;
    Ok(DiscoveredPair { runtime, skills })
}

fn enforce_no_rollback(
    request: &DevUpdateRequest,
    runtime: &RuntimeReleaseLock,
    skills: &SkillReleaseLock,
) -> Result<(), DevUpdateError> {
    let selected_identity = runtime
        .platform(request.platform)
        .ok_or(DevUpdateError::CandidateInvalid)?;
    let baseline_identity = request
        .runtime_trust
        .platform(request.platform)
        .ok_or(DevUpdateError::CandidateInvalid)?;
    let runtime_exempt = request
        .draft_tag
        .as_deref()
        .is_some_and(|tag| tag.starts_with(RUNTIME_TAG_PREFIX));
    let skills_exempt = request
        .draft_tag
        .as_deref()
        .is_some_and(|tag| tag.starts_with(SKILL_TAG_PREFIX));
    let selected_runtime = Version::parse(&selected_identity.runtime_version)
        .map_err(|_| DevUpdateError::CandidateInvalid)?;
    let baseline_runtime = Version::parse(&baseline_identity.runtime_version)
        .map_err(|_| DevUpdateError::CandidateInvalid)?;
    if (!runtime_exempt && selected_runtime < baseline_runtime)
        || (!skills_exempt && skills.release_sequence < request.skill_trust.release_sequence)
    {
        return Err(DevUpdateError::RollbackRejected);
    }
    if let Some((active_runtime, active_skills)) = authenticated_active_floor(request)?
        && ((!runtime_exempt && selected_runtime < active_runtime)
            || (!skills_exempt && skills.release_sequence < active_skills))
    {
        return Err(DevUpdateError::RollbackRejected);
    }
    Ok(())
}

fn authenticated_active_floor(
    request: &DevUpdateRequest,
) -> Result<Option<(Version, u64)>, DevUpdateError> {
    let pointer_path = request.cache_root.join("active-release.json");
    match fs::symlink_metadata(&pointer_path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(DevUpdateError::ActiveCacheInvalid),
        Ok(metadata) if !metadata.is_file() || metadata.file_type().is_symlink() => {
            return Err(DevUpdateError::ActiveCacheInvalid);
        }
        Ok(_) => {}
    }
    let cache_root =
        fs::canonicalize(&request.cache_root).map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    let pointer_bytes =
        read_checked_file(&cache_root, Path::new("active-release.json"), 64 * 1024)?;
    match parse_dev_active_pointer(&pointer_bytes)
        .map_err(|_| DevUpdateError::ActiveCacheInvalid)?
    {
        ParsedDevActiveRelease::V2(active) => {
            validate_active_pointer(&active)?;
            authenticated_floor_from_ids(
                request,
                &cache_root,
                &active.runtime_content_id,
                &active.skill_content_id,
                Some(&active),
            )
        }
        ParsedDevActiveRelease::ExtendedV1(active) => {
            validate_active_pointer_fields(&active)?;
            authenticated_floor_from_ids(
                request,
                &cache_root,
                &active.runtime_content_id,
                &active.skill_content_id,
                Some(&active),
            )
        }
        ParsedDevActiveRelease::LegacyTwoField(active) => authenticated_floor_from_ids(
            request,
            &cache_root,
            &active.runtime_sha256,
            &active.skill_sha256,
            None,
        ),
    }
}

fn authenticated_floor_from_ids(
    request: &DevUpdateRequest,
    cache_root: &Path,
    runtime_content_id: &str,
    skill_content_id: &str,
    expected: Option<&DevActiveRelease>,
) -> Result<Option<(Version, u64)>, DevUpdateError> {
    let runtime_root = checked_content_directory(cache_root, "runtime", runtime_content_id)?;
    let skill_root = checked_content_directory(cache_root, "skills", skill_content_id)?;
    let runtime_bytes = read_checked_file(
        &runtime_root,
        Path::new("runtime-manifest.json"),
        MAX_MANIFEST_BYTES,
    )?;
    let runtime_sig = read_checked_file(
        &runtime_root,
        Path::new("runtime-manifest.sig"),
        MAX_SIGNATURE_BYTES,
    )?;
    let skill_bytes = read_checked_file(
        &skill_root,
        Path::new("private-skills-manifest.json"),
        MAX_MANIFEST_BYTES,
    )?;
    let runtime_manifest_sha256 = sha256_bytes(&runtime_bytes);
    let skill_manifest_sha256 = sha256_bytes(&skill_bytes);
    if let Some(active) = expected
        && (runtime_manifest_sha256 != active.runtime_manifest_sha256
            || skill_manifest_sha256 != active.skill_manifest_sha256)
    {
        return Err(DevUpdateError::ActiveCacheInvalid);
    }
    verify_signature(
        &runtime_bytes,
        &runtime_sig,
        &request.runtime_trust.signing_key_id,
        &request.runtime_trust.signing_public_key_pem,
    )
    .map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    let runtime: RuntimeManifest =
        serde_json::from_slice(&runtime_bytes).map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    let skills: SkillManifest =
        serde_json::from_slice(&skill_bytes).map_err(|_| DevUpdateError::ActiveCacheInvalid)?;
    let derived;
    let active = match expected {
        Some(active) => active,
        None => {
            derived = DevActiveRelease {
                schema_version: 1,
                runtime_content_id: runtime_content_id.to_string(),
                skill_content_id: skill_content_id.to_string(),
                runtime_version: runtime.runtime_version.clone(),
                skill_release_id: skills.release_id.clone(),
                runtime_manifest_sha256,
                skill_manifest_sha256,
            };
            validate_active_pointer_fields(&derived)?;
            &derived
        }
    };
    let package = validate_active_runtime_manifest(
        &runtime,
        active,
        request.platform,
        &request.runtime_trust,
    )?;
    validate_active_skill_manifest(&skills, active, &request.skill_trust)?;
    validate_active_compatibility(&runtime, &skills, &package)?;
    Ok(Some((
        Version::parse(&runtime.runtime_version).map_err(|_| DevUpdateError::ActiveCacheInvalid)?,
        skills.release_sequence,
    )))
}

fn validate_repository(repository: &str) -> Result<(&str, &str), DevUpdateError> {
    let mut components = repository.split('/');
    let owner = components.next().ok_or(DevUpdateError::RequestInvalid)?;
    let name = components.next().ok_or(DevUpdateError::RequestInvalid)?;
    if components.next().is_some()
        || !safe_github_identifier(owner)
        || !safe_github_identifier(name)
    {
        return Err(DevUpdateError::RequestInvalid);
    }
    Ok((owner, name))
}

fn safe_github_identifier(value: &str) -> bool {
    !value.is_empty()
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

fn validate_api_base(value: &str) -> Result<reqwest::Url, DevUpdateError> {
    let url = reqwest::Url::parse(value).map_err(|_| DevUpdateError::RequestInvalid)?;
    let loopback_http = url.scheme() == "http"
        && url.host_str().is_some_and(|host| {
            host.eq_ignore_ascii_case("localhost")
                || host
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|address| address.is_loopback())
        });
    if (url.scheme() != "https" && !loopback_http)
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(DevUpdateError::RequestInvalid);
    }
    Ok(url)
}

fn validate_draft_tag(tag: Option<&str>) -> Result<(), DevUpdateError> {
    if tag.is_some_and(|tag| {
        tag.strip_prefix(RUNTIME_TAG_PREFIX)
            .is_none_or(|value| value.is_empty())
            && tag
                .strip_prefix(SKILL_TAG_PREFIX)
                .is_none_or(|value| value.is_empty())
    }) {
        return Err(DevUpdateError::CompatiblePairMissing);
    }
    Ok(())
}

fn requested_draft(tag: Option<&str>) -> (Option<&str>, Option<&str>) {
    match tag {
        Some(tag) if tag.starts_with(RUNTIME_TAG_PREFIX) => (Some(tag), None),
        Some(tag) if tag.starts_with(SKILL_TAG_PREFIX) => (None, Some(tag)),
        _ => (None, None),
    }
}

fn github_client(
    token: &str,
    api_base: &reqwest::Url,
    limits: DiscoveryLimits,
) -> Result<reqwest::Client, DevUpdateError> {
    let mut headers = HeaderMap::new();
    headers.insert(ACCEPT, HeaderValue::from_static(GITHUB_ACCEPT));
    headers.insert(USER_AGENT, HeaderValue::from_static(USER_AGENT_VALUE));
    let mut authorization = HeaderValue::from_str(&format!("Bearer {token}"))
        .map_err(|_| DevUpdateError::RequestInvalid)?;
    authorization.set_sensitive(true);
    headers.insert(AUTHORIZATION, authorization);
    let builder = reqwest::Client::builder();
    let api_base = api_base.clone();
    // Cross-origin redirects are limited to GitHub's HTTPS release-asset CDN. Reqwest removes
    // Authorization whenever host or port changes, so the bearer cannot reach that CDN.
    let redirect = reqwest::redirect::Policy::custom(move |attempt| {
        let Some(previous) = attempt.previous().last() else {
            return attempt.error(std::io::Error::other("redirect without source"));
        };
        if attempt.previous().len() >= 5
            || !redirect_target_is_allowed(&api_base, previous, attempt.url())
        {
            return attempt.error(std::io::Error::other("unsafe release redirect"));
        }
        attempt.follow()
    });
    builder
        .default_headers(headers)
        .connect_timeout(limits.connect_timeout)
        .read_timeout(limits.read_timeout)
        .timeout(limits.request_timeout)
        .redirect(redirect)
        .build()
        .map_err(|_| DevUpdateError::DiscoveryFailed)
}

fn redirect_target_is_allowed(
    api_base: &reqwest::Url,
    previous: &reqwest::Url,
    target: &reqwest::Url,
) -> bool {
    target.scheme() == previous.scheme()
        && (same_origin(previous, target)
            || trusted_github_asset_redirect(api_base, previous, target))
}

fn same_origin(left: &reqwest::Url, right: &reqwest::Url) -> bool {
    left.scheme() == right.scheme()
        && left.host_str() == right.host_str()
        && left.port_or_known_default() == right.port_or_known_default()
}

fn trusted_github_asset_redirect(
    api_base: &reqwest::Url,
    previous: &reqwest::Url,
    target: &reqwest::Url,
) -> bool {
    api_base.host_str() == Some("api.github.com")
        && target.scheme() == "https"
        && target.host_str().is_some_and(|host| {
            host == "githubusercontent.com" || host.ends_with(".githubusercontent.com")
        })
        && ((same_origin(api_base, previous) && approved_asset_endpoint(previous.path()))
            || previous.host_str().is_some_and(|host| {
                host == "githubusercontent.com" || host.ends_with(".githubusercontent.com")
            }))
}

fn approved_asset_endpoint(path: &str) -> bool {
    let Some((prefix, id)) = path.rsplit_once("/releases/assets/") else {
        return false;
    };
    prefix.contains("/repos/") && !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit())
}

async fn authenticate_runtime_release(
    client: &reqwest::Client,
    api_base: &reqwest::Url,
    repository: (&str, &str),
    release: &GithubRelease,
    platform: RuntimePlatform,
    trust: &RuntimeReleaseLock,
) -> Result<Option<DevReleaseCandidate>, DevUpdateError> {
    let version = release
        .tag_name
        .strip_prefix(RUNTIME_TAG_PREFIX)
        .ok_or(DevUpdateError::CandidateInvalid)?;
    let stem = format!("catalyst-runtime-{}-{version}", platform.as_str());
    let archive = required_asset(release, &format!("{stem}.zip"), api_base, repository)?;
    let manifest_asset = required_asset(
        release,
        &format!("runtime-manifest-{}.json", platform.as_str()),
        api_base,
        repository,
    )?;
    let signature_asset = required_asset(
        release,
        &format!("runtime-manifest-{}.sig", platform.as_str()),
        api_base,
        repository,
    )?;
    let manifest_bytes = download_bounded_asset(client, manifest_asset, MAX_MANIFEST_BYTES).await?;
    let signature_bytes =
        download_bounded_asset(client, signature_asset, MAX_SIGNATURE_BYTES).await?;
    verify_signature(
        &manifest_bytes,
        &signature_bytes,
        &trust.signing_key_id,
        &trust.signing_public_key_pem,
    )
    .map_err(|_| DevUpdateError::CandidateInvalid)?;
    let envelope: RuntimeCompatibilityEnvelope =
        serde_json::from_slice(&manifest_bytes).map_err(|_| DevUpdateError::CandidateInvalid)?;
    if !runtime_envelope_is_compatible(&envelope, release, platform, trust)? {
        return Ok(None);
    }
    let manifest: RuntimeManifest =
        serde_json::from_slice(&manifest_bytes).map_err(|_| DevUpdateError::CandidateInvalid)?;
    validate_discovered_runtime_manifest(&manifest, release, platform, trust)?;
    let trusted_platform = trust
        .platform(platform)
        .ok_or(DevUpdateError::CandidateInvalid)?;
    let catalyst_package_version = discovered_package_version(&manifest, trusted_platform)?;
    Ok(Some(DevReleaseCandidate {
        release: release_with_assets(release, [archive, manifest_asset, signature_asset]),
        kind: DevReleaseKind::Runtime {
            runtime_version: manifest.runtime_version,
            platform: manifest.platform,
            catalyst_package_version,
            source_commit: manifest.source_commit,
            codex_revision: manifest.codex_revision,
            private_skill_bundle_format: manifest.private_skill_bundle_format,
            private_protocol_version: manifest.private_protocol_version,
            protocol_schema_digest: manifest.protocol_schema_digest,
        },
    }))
}

fn runtime_envelope_is_compatible(
    envelope: &RuntimeCompatibilityEnvelope,
    release: &GithubRelease,
    platform: RuntimePlatform,
    trust: &RuntimeReleaseLock,
) -> Result<bool, DevUpdateError> {
    let trust = trust
        .platform(platform)
        .ok_or(DevUpdateError::CandidateInvalid)?;
    let version =
        Version::parse(&envelope.runtime_version).map_err(|_| DevUpdateError::CandidateInvalid)?;
    if envelope.schema_version != 1
        || version.pre.is_empty()
        || release.tag_name != format!("{RUNTIME_TAG_PREFIX}{}", envelope.runtime_version)
        || envelope.platform != platform
        || envelope.private_skill_bundle_format == 0
        || envelope.private_protocol_version == 0
        || !is_sha256(&envelope.protocol_schema_digest)
    {
        return Err(DevUpdateError::CandidateInvalid);
    }
    Ok(
        envelope.private_skill_bundle_format == trust.private_skill_bundle_format
            && envelope.private_protocol_version == trust.private_protocol_version
            && envelope.protocol_schema_digest == trust.protocol_schema_digest,
    )
}

async fn authenticate_skill_release(
    client: &reqwest::Client,
    api_base: &reqwest::Url,
    repository: (&str, &str),
    release: &GithubRelease,
    trust: &SkillReleaseLock,
) -> Result<DevReleaseCandidate, DevUpdateError> {
    let bundle = required_asset(release, "private-skills.bundle", api_base, repository)?;
    let manifest_asset = required_asset(
        release,
        "private-skills-manifest.json",
        api_base,
        repository,
    )?;
    // A Skill Release carries no signature; the manifest is checked against the
    // release it was discovered in, and the bundle against that manifest.
    let manifest_bytes = download_bounded_asset(client, manifest_asset, MAX_MANIFEST_BYTES).await?;
    let manifest: SkillManifest =
        serde_json::from_slice(&manifest_bytes).map_err(|_| DevUpdateError::CandidateInvalid)?;
    validate_discovered_skill_manifest(&manifest, release, bundle, trust)?;
    Ok(DevReleaseCandidate {
        release: release_with_assets(release, [bundle, manifest_asset]),
        kind: DevReleaseKind::Skills {
            release_id: manifest.release_id,
            release_sequence: manifest.release_sequence,
            bundle_format_version: manifest.bundle_format_version,
            minimum_app_server_version: manifest.minimum_app_server_version,
            maximum_app_server_version: manifest.maximum_app_server_version,
            minimum_private_protocol_version: manifest.minimum_private_protocol_version,
            maximum_private_protocol_version: manifest.maximum_private_protocol_version,
        },
    })
}

fn metadata_release_is_eligible(release: &GithubRelease, draft_tag: Option<&str>) -> bool {
    if release.tag_name.trim().is_empty() {
        return false;
    }
    match draft_tag {
        Some(tag) => release.draft && release.tag_name == tag,
        None => !release.draft && release.prerelease && release.published_at.is_some(),
    }
}

fn runtime_release_applies(release: &GithubRelease, platform: RuntimePlatform) -> bool {
    let archive_prefix = format!("catalyst-runtime-{}-", platform.as_str());
    let manifest_prefix = format!("runtime-manifest-{}.", platform.as_str());
    release.assets.iter().any(|asset| {
        asset.name.starts_with(&archive_prefix) || asset.name.starts_with(&manifest_prefix)
    })
}

fn release_with_assets<const N: usize>(
    release: &GithubRelease,
    assets: [&GithubAsset; N],
) -> GithubRelease {
    GithubRelease {
        tag_name: release.tag_name.clone(),
        draft: release.draft,
        prerelease: release.prerelease,
        published_at: release.published_at.clone(),
        assets: assets.into_iter().cloned().collect(),
    }
}

fn required_asset<'a>(
    release: &'a GithubRelease,
    name: &str,
    api_base: &reqwest::Url,
    repository: (&str, &str),
) -> Result<&'a GithubAsset, DevUpdateError> {
    let mut matches = release.assets.iter().filter(|asset| asset.name == name);
    let asset = matches.next().ok_or(DevUpdateError::CandidateInvalid)?;
    if matches.next().is_some() || !github_asset_is_valid(asset) {
        return Err(DevUpdateError::CandidateInvalid);
    }
    let url = reqwest::Url::parse(&asset.url).map_err(|_| DevUpdateError::CandidateInvalid)?;
    let expected_path = format!(
        "{}/repos/{}/{}/releases/assets/{}",
        api_base.path().trim_end_matches('/'),
        repository.0,
        repository.1,
        asset.id
    );
    if url.scheme() != api_base.scheme()
        || url.host_str() != api_base.host_str()
        || url.port_or_known_default() != api_base.port_or_known_default()
        || url.path() != expected_path
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || asset.digest.as_deref().is_none_or(|digest| {
            digest
                .strip_prefix("sha256:")
                .is_none_or(|sha256| !is_sha256(sha256))
        })
    {
        return Err(DevUpdateError::CandidateInvalid);
    }
    Ok(asset)
}

async fn download_bounded_asset(
    client: &reqwest::Client,
    asset: &GithubAsset,
    maximum: u64,
) -> Result<Vec<u8>, DevUpdateError> {
    if asset.size > maximum {
        return Err(DevUpdateError::CandidateInvalid);
    }
    let response = client
        .get(&asset.url)
        .header(ACCEPT, "application/octet-stream")
        .send()
        .await
        .map_err(|_| DevUpdateError::DiscoveryFailed)?
        .error_for_status()
        .map_err(|_| DevUpdateError::DiscoveryFailed)?;
    let bytes = read_bounded(response, maximum).await?;
    let expected_digest = asset
        .digest
        .as_deref()
        .and_then(|digest| digest.strip_prefix("sha256:"))
        .ok_or(DevUpdateError::CandidateInvalid)?;
    if bytes.len() as u64 != asset.size
        || hex::encode(Sha256::digest(&bytes)) != expected_digest.to_ascii_lowercase()
    {
        return Err(DevUpdateError::CandidateInvalid);
    }
    Ok(bytes)
}

async fn read_bounded(
    response: reqwest::Response,
    maximum: u64,
) -> Result<Vec<u8>, DevUpdateError> {
    if response
        .content_length()
        .is_some_and(|length| length > maximum)
    {
        return Err(DevUpdateError::CandidateInvalid);
    }
    let mut output = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| DevUpdateError::DiscoveryFailed)?;
        if output.len() as u64 + chunk.len() as u64 > maximum {
            return Err(DevUpdateError::CandidateInvalid);
        }
        output.extend_from_slice(&chunk);
    }
    Ok(output)
}

fn validate_discovered_runtime_manifest(
    manifest: &RuntimeManifest,
    release: &GithubRelease,
    platform: RuntimePlatform,
    trust: &RuntimeReleaseLock,
) -> Result<(), DevUpdateError> {
    let trust = trust
        .platform(platform)
        .ok_or(DevUpdateError::CandidateInvalid)?;
    let version =
        Version::parse(&manifest.runtime_version).map_err(|_| DevUpdateError::CandidateInvalid)?;
    if manifest.schema_version != 1
        || version.pre.is_empty()
        || release.tag_name != format!("{RUNTIME_TAG_PREFIX}{}", manifest.runtime_version)
        || manifest.platform != platform
        || manifest.created_at.trim().is_empty()
        || !is_git_revision(&manifest.source_commit)
        || !is_git_revision(&manifest.codex_revision)
        || manifest
            .catalyst_package_version
            .as_ref()
            .is_some_and(|version| Version::parse(version).is_err())
        || manifest.private_skill_bundle_format != trust.private_skill_bundle_format
        || manifest.private_skill_bundle_format == 0
        || manifest.private_protocol_version != trust.private_protocol_version
        || manifest.private_protocol_version == 0
        || manifest.protocol_schema_digest != trust.protocol_schema_digest
        || !is_sha256(&manifest.protocol_schema_digest)
        || manifest.files.is_empty()
        || manifest
            .files
            .iter()
            .any(|file| !safe_manifest_path(&file.path) || !file.has_valid_digest())
    {
        return Err(DevUpdateError::CandidateInvalid);
    }
    Ok(())
}

fn safe_manifest_path(path: &str) -> bool {
    !path.is_empty()
        && !path.starts_with('/')
        && !path.contains('\\')
        && path
            .split('/')
            .all(|component| !component.is_empty() && component != "." && component != "..")
}

fn discovered_package_version(
    manifest: &RuntimeManifest,
    trust: &RuntimePlatformAssets,
) -> Result<String, DevUpdateError> {
    let runtime =
        Version::parse(&manifest.runtime_version).map_err(|_| DevUpdateError::CandidateInvalid)?;
    let base = Version::new(runtime.major, runtime.minor, runtime.patch);
    if let Some(version) = &manifest.catalyst_package_version {
        let package = Version::parse(version).map_err(|_| DevUpdateError::CandidateInvalid)?;
        if package != base {
            return Err(DevUpdateError::CandidateInvalid);
        }
        return Ok(version.clone());
    }
    let trusted = Version::parse(&trust.catalyst_package_version)
        .map_err(|_| DevUpdateError::CandidateInvalid)?;
    if base == trusted {
        return Version::parse(&trust.catalyst_package_version)
            .map(|_| trust.catalyst_package_version.clone())
            .map_err(|_| DevUpdateError::CandidateInvalid);
    }
    Err(DevUpdateError::CandidateInvalid)
}

fn validate_discovered_skill_manifest(
    manifest: &SkillManifest,
    release: &GithubRelease,
    bundle: &GithubAsset,
    trust: &SkillReleaseLock,
) -> Result<(), DevUpdateError> {
    let minimum = Version::parse(&manifest.minimum_app_server_version)
        .map_err(|_| DevUpdateError::CandidateInvalid)?;
    let maximum = Version::parse(&manifest.maximum_app_server_version)
        .map_err(|_| DevUpdateError::CandidateInvalid)?;
    let bundle_digest = bundle
        .digest
        .as_deref()
        .and_then(|digest| digest.strip_prefix("sha256:"))
        .ok_or(DevUpdateError::CandidateInvalid)?;
    if manifest.schema_version != 2
        || manifest.release_id != release.tag_name
        || !manifest.release_id.starts_with(SKILL_TAG_PREFIX)
        || manifest.release_sequence == 0
        || manifest.created_at.trim().is_empty()
        || manifest.bundle_format_version != trust.bundle_format_version
        || manifest.bundle_length != bundle.size
        || !manifest.bundle_sha256.eq_ignore_ascii_case(bundle_digest)
        || manifest.package_count == 0
        || minimum > maximum
        || manifest.minimum_private_protocol_version == 0
        || manifest.minimum_private_protocol_version > manifest.maximum_private_protocol_version
    {
        return Err(DevUpdateError::CandidateInvalid);
    }
    Ok(())
}

fn runtime_lock_from_candidate(
    candidate: &DevReleaseCandidate,
    trust: &RuntimeReleaseLock,
) -> Result<RuntimeReleaseLock, DevUpdateError> {
    let DevReleaseKind::Runtime {
        runtime_version,
        platform,
        catalyst_package_version,
        source_commit,
        codex_revision,
        private_skill_bundle_format,
        private_protocol_version,
        protocol_schema_digest,
        ..
    } = &candidate.kind
    else {
        return Err(DevUpdateError::CandidateInvalid);
    };
    let stem = format!("catalyst-runtime-{}-{runtime_version}", platform.as_str());
    let archive = asset_lock(&candidate.release, &format!("{stem}.zip"))?;
    let manifest = asset_lock(
        &candidate.release,
        &format!("runtime-manifest-{}.json", platform.as_str()),
    )?;
    let signature = asset_lock(
        &candidate.release,
        &format!("runtime-manifest-{}.sig", platform.as_str()),
    )?;
    Ok(RuntimeReleaseLock {
        schema_version: 3,
        signing_key_id: trust.signing_key_id.clone(),
        signing_public_key_pem: trust.signing_public_key_pem.clone(),
        platforms: std::collections::BTreeMap::from([(
            *platform,
            RuntimePlatformAssets {
                release_tag: candidate.release.tag_name.clone(),
                runtime_version: runtime_version.clone(),
                catalyst_package_version: catalyst_package_version.clone(),
                codex_revision: codex_revision.clone(),
                private_skill_bundle_format: *private_skill_bundle_format,
                private_protocol_version: *private_protocol_version,
                protocol_schema_digest: protocol_schema_digest.clone(),
                source_commit: source_commit.clone(),
                archive,
                manifest,
                signature,
            },
        )]),
    })
}

fn skill_lock_from_candidate(
    candidate: &DevReleaseCandidate,
) -> Result<SkillReleaseLock, DevUpdateError> {
    let DevReleaseKind::Skills {
        release_id,
        release_sequence,
        bundle_format_version,
        minimum_app_server_version,
        maximum_app_server_version,
        minimum_private_protocol_version,
        maximum_private_protocol_version,
    } = &candidate.kind
    else {
        return Err(DevUpdateError::CandidateInvalid);
    };
    Ok(SkillReleaseLock {
        schema_version: 2,
        release_id: release_id.clone(),
        release_sequence: *release_sequence,
        bundle_format_version: *bundle_format_version,
        minimum_app_server_version: minimum_app_server_version.clone(),
        maximum_app_server_version: maximum_app_server_version.clone(),
        minimum_private_protocol_version: *minimum_private_protocol_version,
        maximum_private_protocol_version: *maximum_private_protocol_version,
        bundle: asset_lock(&candidate.release, "private-skills.bundle")?,
        manifest: asset_lock(&candidate.release, "private-skills-manifest.json")?,
    })
}

fn asset_lock(release: &GithubRelease, name: &str) -> Result<AssetLock, DevUpdateError> {
    let asset = release
        .assets
        .iter()
        .find(|asset| asset.name == name)
        .ok_or(DevUpdateError::CandidateInvalid)?;
    Ok(AssetLock {
        url: asset.url.clone(),
        length: asset.size,
        sha256: asset
            .digest
            .as_deref()
            .and_then(|digest| digest.strip_prefix("sha256:"))
            .ok_or(DevUpdateError::CandidateInvalid)?
            .to_ascii_lowercase(),
    })
}

fn is_git_revision(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn select_dev_release_pair(
    candidates: &[DevReleaseCandidate],
    platform: RuntimePlatform,
    draft_tag: Option<&str>,
    runtime_trust: &RuntimeReleaseLock,
    skill_trust: &SkillReleaseLock,
) -> Result<SelectedDevReleasePair, DevUpdateError> {
    if !platform.supports_dev_updates() {
        return Err(DevUpdateError::UnsupportedPlatform);
    }

    let (runtime_draft_tag, skill_draft_tag) = match draft_tag {
        Some(tag) if tag.starts_with(RUNTIME_TAG_PREFIX) => (Some(tag), None),
        Some(tag) if tag.starts_with(SKILL_TAG_PREFIX) => (None, Some(tag)),
        Some(_) => return Err(DevUpdateError::CompatiblePairMissing),
        None => (None, None),
    };

    let mut runtimes = candidates
        .iter()
        .filter(|candidate| release_is_eligible(&candidate.release, runtime_draft_tag))
        .filter_map(|candidate| runtime_candidate(candidate, platform, runtime_trust))
        .collect::<Vec<_>>();
    runtimes.sort_by(|(left, _), (right, _)| right.cmp(left));

    let mut skills = candidates
        .iter()
        .filter(|candidate| release_is_eligible(&candidate.release, skill_draft_tag))
        .filter_map(|candidate| skill_candidate(candidate, skill_trust))
        .collect::<Vec<_>>();
    skills.sort_by(|(left, _), (right, _)| right.cmp(left));

    for (_, runtime) in runtimes {
        if let Some((_, skills)) = skills
            .iter()
            .find(|(_, skills)| candidates_are_compatible(runtime, skills))
        {
            return Ok(SelectedDevReleasePair {
                runtime: runtime.clone(),
                skills: (*skills).clone(),
            });
        }
    }

    Err(DevUpdateError::CompatiblePairMissing)
}

fn release_is_eligible(release: &GithubRelease, draft_tag: Option<&str>) -> bool {
    if !github_release_is_valid(release) {
        return false;
    }
    match draft_tag {
        Some(tag) => release.draft && release.tag_name == tag,
        None => !release.draft && release.prerelease && release.published_at.is_some(),
    }
}

fn github_release_is_valid(release: &GithubRelease) -> bool {
    !release.tag_name.trim().is_empty()
        && release
            .published_at
            .as_deref()
            .is_none_or(|value| value.contains('T') && value.ends_with('Z'))
        && !release.assets.is_empty()
        && release.assets.iter().all(github_asset_is_valid)
}

fn github_asset_is_valid(asset: &GithubAsset) -> bool {
    asset.id != 0
        && !asset.name.trim().is_empty()
        && asset.size != 0
        && asset
            .digest
            .as_deref()
            .is_none_or(|digest| digest.strip_prefix("sha256:").is_some_and(is_sha256))
        && (asset.url.starts_with("https://") || asset.url.starts_with("http://"))
}

fn runtime_candidate<'a>(
    candidate: &'a DevReleaseCandidate,
    selected_platform: RuntimePlatform,
    trust: &RuntimeReleaseLock,
) -> Option<(Version, &'a DevReleaseCandidate)> {
    let trust = trust.platform(selected_platform)?;
    let DevReleaseKind::Runtime {
        runtime_version,
        platform,
        private_skill_bundle_format,
        private_protocol_version,
        protocol_schema_digest,
        ..
    } = &candidate.kind
    else {
        return None;
    };
    let version = Version::parse(runtime_version).ok()?;
    if version.pre.is_empty()
        || candidate.release.tag_name != format!("{RUNTIME_TAG_PREFIX}{runtime_version}")
        || *platform != selected_platform
        || *private_skill_bundle_format != trust.private_skill_bundle_format
        || *private_protocol_version != trust.private_protocol_version
        || protocol_schema_digest != &trust.protocol_schema_digest
        || !has_runtime_assets(&candidate.release, selected_platform, runtime_version)
    {
        return None;
    }
    Some((version, candidate))
}

fn skill_candidate<'a>(
    candidate: &'a DevReleaseCandidate,
    trust: &SkillReleaseLock,
) -> Option<(u64, &'a DevReleaseCandidate)> {
    let DevReleaseKind::Skills {
        release_id,
        release_sequence,
        bundle_format_version,
        minimum_app_server_version,
        maximum_app_server_version,
        minimum_private_protocol_version,
        maximum_private_protocol_version,
    } = &candidate.kind
    else {
        return None;
    };
    if candidate.release.tag_name != *release_id
        || release_id
            .strip_prefix(SKILL_TAG_PREFIX)
            .is_none_or(|suffix| suffix.is_empty())
        || *release_sequence == 0
        || *bundle_format_version != trust.bundle_format_version
        || Version::parse(minimum_app_server_version).is_err()
        || Version::parse(maximum_app_server_version).is_err()
        || *minimum_private_protocol_version == 0
        || minimum_private_protocol_version > maximum_private_protocol_version
        || !has_assets(
            &candidate.release,
            &["private-skills.bundle", "private-skills-manifest.json"],
        )
    {
        return None;
    }
    Some((*release_sequence, candidate))
}

fn candidates_are_compatible(runtime: &DevReleaseCandidate, skills: &DevReleaseCandidate) -> bool {
    let DevReleaseKind::Runtime {
        catalyst_package_version,
        private_skill_bundle_format,
        private_protocol_version,
        ..
    } = &runtime.kind
    else {
        return false;
    };
    let DevReleaseKind::Skills {
        bundle_format_version,
        minimum_app_server_version,
        maximum_app_server_version,
        minimum_private_protocol_version,
        maximum_private_protocol_version,
        ..
    } = &skills.kind
    else {
        return false;
    };
    let Ok(app_server_version) = Version::parse(catalyst_package_version) else {
        return false;
    };
    let Ok(minimum_version) = Version::parse(minimum_app_server_version) else {
        return false;
    };
    let Ok(maximum_version) = Version::parse(maximum_app_server_version) else {
        return false;
    };
    private_skill_bundle_format == bundle_format_version
        && app_server_version >= minimum_version
        && app_server_version <= maximum_version
        && private_protocol_version >= minimum_private_protocol_version
        && private_protocol_version <= maximum_private_protocol_version
}

fn has_runtime_assets(release: &GithubRelease, platform: RuntimePlatform, version: &str) -> bool {
    let platform_name = match platform {
        RuntimePlatform::WindowsX64 => "windows-x64",
        RuntimePlatform::DarwinArm64 => "darwin-arm64",
        RuntimePlatform::DarwinX64 => return false,
    };
    let stem = format!("catalyst-runtime-{platform_name}-{version}");
    has_assets(
        release,
        &[
            &format!("{stem}.zip"),
            &format!("runtime-manifest-{platform_name}.json"),
            &format!("runtime-manifest-{platform_name}.sig"),
        ],
    )
}

fn has_assets(release: &GithubRelease, required: &[&str]) -> bool {
    required.iter().all(|required_name| {
        release
            .assets
            .iter()
            .any(|asset| asset.name == *required_name)
    })
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, HashMap, HashSet};
    use std::io::{Cursor, Write};
    use std::sync::{Arc, Mutex};

    use axum::Router;
    use axum::body::Bytes;
    use axum::extract::{Path as AxumPath, State};
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::get;
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use ed25519_dalek::pkcs8::EncodePublicKey;
    use ed25519_dalek::pkcs8::spki::der::pem::LineEnding;
    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use tempfile::TempDir;
    use tokio::net::TcpListener;
    use zip::ZipWriter;
    use zip::write::SimpleFileOptions;

    use super::*;
    use crate::AssetLock;

    #[derive(Clone)]
    struct DiscoveryFixtureState {
        responses: Arc<Mutex<HashMap<String, Vec<u8>>>>,
        requests: Arc<Mutex<Vec<String>>>,
        stalled: Arc<Mutex<HashSet<String>>>,
    }

    struct DiscoveryFixture {
        base_url: String,
        responses: Arc<Mutex<HashMap<String, Vec<u8>>>>,
        requests: Arc<Mutex<Vec<String>>>,
        stalled: Arc<Mutex<HashSet<String>>>,
        runtime_trust: RuntimeReleaseLock,
        skill_trust: SkillReleaseLock,
        server: tokio::task::JoinHandle<()>,
    }

    impl Drop for DiscoveryFixture {
        fn drop(&mut self) {
            self.server.abort();
        }
    }

    impl DiscoveryFixture {
        async fn start() -> Self {
            let signing = SigningKey::from_bytes(&[11; 32]);
            let public_key = signing
                .verifying_key()
                .to_public_key_pem(LineEnding::LF)
                .unwrap();
            let app_server = b"server".to_vec();
            let runtime_manifest = discovery_json(json!({
                "schemaVersion": 1,
                "runtimeVersion": "0.1.0-dev.2",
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
                    "sha256": discovery_sha256(&app_server)
                }]
            }));
            let runtime_signature =
                discovery_signature("runtime-root", &signing, &runtime_manifest);
            let runtime_archive =
                discovery_runtime_zip(&app_server, &runtime_manifest, &runtime_signature);
            let skill_bundle = vec![b's'; 2048];
            let skill_manifest = discovery_json(json!({
                "schemaVersion": 2,
                "releaseId": "skills-v2026.07.12.2",
                "releaseSequence": 2,
                "createdAt": "2026-07-12T00:00:00Z",
                "bundleFormatVersion": 2,
                "bundleLength": skill_bundle.len(),
                "bundleSha256": discovery_sha256(&skill_bundle),
                "packageCount": 1,
                "minimumAppServerVersion": "0.1.0",
                "maximumAppServerVersion": "0.2.0",
                "minimumPrivateProtocolVersion": 37,
                "maximumPrivateProtocolVersion": 37
            }));
            let skill_signature = discovery_signature("skills-root", &signing, &skill_manifest);

            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base_url = format!("http://{}", listener.local_addr().unwrap());
            let asset_url = |id| format!("{base_url}/repos/acme/runtime/releases/assets/{id}");
            let asset = |id: u64, name: &str, size: u64, digest: &str| {
                json!({
                    "id": id,
                    "name": name,
                    "size": size,
                    "digest": format!("sha256:{digest}"),
                    "url": asset_url(id)
                })
            };
            let releases = discovery_json(json!([
                {
                    "tag_name": "runtime-v0.1.0-dev.2",
                    "draft": false,
                    "prerelease": true,
                    "published_at": "2026-07-12T00:00:00Z",
                    "assets": [
                        asset(1, "catalyst-runtime-windows-x64-0.1.0-dev.2.zip", runtime_archive.len() as u64, &discovery_sha256(&runtime_archive)),
                        asset(2, "runtime-manifest-windows-x64.json", runtime_manifest.len() as u64, &discovery_sha256(&runtime_manifest)),
                        asset(3, "runtime-manifest-windows-x64.sig", runtime_signature.len() as u64, &discovery_sha256(&runtime_signature))
                    ]
                },
                {
                    "tag_name": "skills-v2026.07.12.2",
                    "draft": false,
                    "prerelease": true,
                    "published_at": "2026-07-12T00:00:00Z",
                    "assets": [
                        asset(4, "private-skills.bundle", skill_bundle.len() as u64, &discovery_sha256(&skill_bundle)),
                        asset(5, "private-skills-manifest.json", skill_manifest.len() as u64, &discovery_sha256(&skill_manifest)),
                        asset(6, "private-skills-manifest.sig", skill_signature.len() as u64, &discovery_sha256(&skill_signature))
                    ]
                }
            ]));
            let responses = Arc::new(Mutex::new(HashMap::from([
                (
                    "/repos/acme/runtime/releases?per_page=100".to_string(),
                    releases,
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
                    "/repos/acme/runtime/releases/assets/5".to_string(),
                    skill_manifest,
                ),
                (
                    "/repos/acme/runtime/releases/assets/6".to_string(),
                    skill_signature,
                ),
                (
                    "/repos/acme/runtime/releases/assets/1".to_string(),
                    runtime_archive,
                ),
                (
                    "/repos/acme/runtime/releases/assets/4".to_string(),
                    skill_bundle,
                ),
            ])));
            let requests = Arc::new(Mutex::new(Vec::new()));
            let stalled = Arc::new(Mutex::new(HashSet::new()));
            let state = DiscoveryFixtureState {
                responses: responses.clone(),
                requests: requests.clone(),
                stalled: stalled.clone(),
            };
            let application = Router::new()
                .route("/{*path}", get(discovery_handler))
                .with_state(state);
            let server = tokio::spawn(async move {
                axum::serve(listener, application).await.unwrap();
            });
            let placeholder = AssetLock {
                url: "https://example.invalid/production".to_string(),
                length: 1,
                sha256: "9".repeat(64),
            };
            let runtime_trust = RuntimeReleaseLock {
                schema_version: 3,
                signing_key_id: "runtime-root".to_string(),
                signing_public_key_pem: public_key.clone(),
                platforms: BTreeMap::from([(
                    RuntimePlatform::WindowsX64,
                    RuntimePlatformAssets {
                        release_tag: "runtime-v0.1.0-dev.1".to_string(),
                        runtime_version: "0.1.0-dev.1".to_string(),
                        catalyst_package_version: "0.1.0".to_string(),
                        codex_revision: "9999999999999999999999999999999999999999".to_string(),
                        private_skill_bundle_format: 2,
                        private_protocol_version: 37,
                        protocol_schema_digest:
                            "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
                                .to_string(),
                        source_commit: "9999999999999999999999999999999999999999".to_string(),
                        archive: placeholder.clone(),
                        manifest: placeholder.clone(),
                        signature: placeholder.clone(),
                    },
                )]),
            };
            let skill_trust = SkillReleaseLock {
                schema_version: 2,
                release_id: "skills-v2026.07.11.1".to_string(),
                release_sequence: 1,
                bundle_format_version: 2,
                minimum_app_server_version: "9.0.0".to_string(),
                maximum_app_server_version: "10.0.0".to_string(),
                minimum_private_protocol_version: 99,
                maximum_private_protocol_version: 100,
                bundle: placeholder.clone(),
                manifest: placeholder.clone(),
            };
            Self {
                base_url,
                responses,
                requests,
                stalled,
                runtime_trust,
                skill_trust,
                server,
            }
        }

        fn request(&self) -> DevUpdateRequest {
            DevUpdateRequest {
                repository: "acme/runtime".to_string(),
                api_base: self.base_url.clone(),
                token: "fixture-secret".to_string(),
                draft_tag: None,
                platform: RuntimePlatform::WindowsX64,
                cache_root: PathBuf::from("unused"),
                runtime_trust: self.runtime_trust.clone(),
                skill_trust: self.skill_trust.clone(),
            }
        }

        fn mutate_releases(&self, mutate: impl FnOnce(&mut serde_json::Value)) {
            let key = "/repos/acme/runtime/releases?per_page=100";
            let mut responses = self.responses.lock().unwrap();
            let mut releases: serde_json::Value =
                serde_json::from_slice(responses.get(key).unwrap()).unwrap();
            mutate(&mut releases);
            responses.insert(key.to_string(), discovery_json(releases));
        }

        fn replace_signed_asset(&self, id: u64, bytes: Vec<u8>) {
            self.responses.lock().unwrap().insert(
                format!("/repos/acme/runtime/releases/assets/{id}"),
                bytes.clone(),
            );
            self.mutate_releases(|releases| {
                for release in releases.as_array_mut().unwrap() {
                    for asset in release["assets"].as_array_mut().unwrap() {
                        if asset["id"] == id {
                            asset["size"] = json!(bytes.len());
                            asset["digest"] = json!(format!("sha256:{}", discovery_sha256(&bytes)));
                        }
                    }
                }
            });
        }

        fn replace_manifest(
            &self,
            manifest_id: u64,
            signature_id: u64,
            key_id: &str,
            mutate: impl FnOnce(&mut serde_json::Value),
        ) {
            let key = format!("/repos/acme/runtime/releases/assets/{manifest_id}");
            let mut manifest: serde_json::Value =
                serde_json::from_slice(self.responses.lock().unwrap().get(&key).unwrap()).unwrap();
            mutate(&mut manifest);
            let manifest = discovery_json(manifest);
            let signing = SigningKey::from_bytes(&[11; 32]);
            let signature = discovery_signature(key_id, &signing, &manifest);
            self.replace_signed_asset(manifest_id, manifest);
            self.replace_signed_asset(signature_id, signature);
        }

        fn prepend_future_runtime(&self) {
            let manifest_key = "/repos/acme/runtime/releases/assets/2";
            let mut manifest: serde_json::Value =
                serde_json::from_slice(self.responses.lock().unwrap().get(manifest_key).unwrap())
                    .unwrap();
            manifest["runtimeVersion"] = json!("0.2.0-dev.1");
            manifest["privateProtocolVersion"] = json!(38);
            manifest["protocolSchemaDigest"] = json!("d".repeat(64));
            manifest
                .as_object_mut()
                .unwrap()
                .remove("catalystPackageVersion");
            manifest["browserRuntimeVersion"] = json!(1);
            let manifest = discovery_json(manifest);
            let signing = SigningKey::from_bytes(&[11; 32]);
            let signature = discovery_signature("runtime-root", &signing, &manifest);
            let archive = b"future-runtime-archive".to_vec();
            self.responses.lock().unwrap().extend([
                (
                    "/repos/acme/runtime/releases/assets/7".to_string(),
                    archive.clone(),
                ),
                (
                    "/repos/acme/runtime/releases/assets/8".to_string(),
                    manifest.clone(),
                ),
                (
                    "/repos/acme/runtime/releases/assets/9".to_string(),
                    signature.clone(),
                ),
            ]);
            let asset_url =
                |id| format!("{}/repos/acme/runtime/releases/assets/{id}", self.base_url);
            let asset = |id: u64, name: &str, bytes: &[u8]| {
                json!({
                    "id": id,
                    "name": name,
                    "size": bytes.len(),
                    "digest": format!("sha256:{}", discovery_sha256(bytes)),
                    "url": asset_url(id)
                })
            };
            self.mutate_releases(|releases| {
                releases.as_array_mut().unwrap().insert(
                    0,
                    json!({
                        "tag_name": "runtime-v0.2.0-dev.1",
                        "draft": false,
                        "prerelease": true,
                        "published_at": "2026-07-12T01:00:00Z",
                        "assets": [
                            asset(7, "catalyst-runtime-windows-x64-0.2.0-dev.1.zip", &archive),
                            asset(8, "runtime-manifest-windows-x64.json", &manifest),
                            asset(9, "runtime-manifest-windows-x64.sig", &signature)
                        ]
                    }),
                );
            });
        }

        fn assert_no_large_downloads(&self) {
            assert!(
                self.requests
                    .lock()
                    .unwrap()
                    .iter()
                    .all(|request| !request.ends_with("/1") && !request.ends_with("/4"))
            );
        }

        fn upgrade_runtime(&self, version: &str) {
            let manifest_key = "/repos/acme/runtime/releases/assets/2";
            let mut manifest: serde_json::Value =
                serde_json::from_slice(self.responses.lock().unwrap().get(manifest_key).unwrap())
                    .unwrap();
            manifest["runtimeVersion"] = json!(version);
            let manifest = discovery_json(manifest);
            let signing = SigningKey::from_bytes(&[11; 32]);
            let signature = discovery_signature("runtime-root", &signing, &manifest);
            let archive = discovery_runtime_zip(b"server", &manifest, &signature);
            self.replace_signed_asset(2, manifest);
            self.replace_signed_asset(3, signature);
            self.replace_signed_asset(1, archive);
            self.mutate_releases(|releases| {
                releases[0]["tag_name"] = json!(format!("runtime-v{version}"));
                releases[0]["assets"][0]["name"] =
                    json!(format!("catalyst-runtime-windows-x64-{version}.zip"));
                releases[0]["assets"][1]["name"] = json!("runtime-manifest-windows-x64.json");
                releases[0]["assets"][2]["name"] = json!("runtime-manifest-windows-x64.sig");
            });
        }

        fn upgrade_skills(&self, release_id: &str, sequence: u64) {
            let bundle = vec![b't'; 2048];
            let manifest_key = "/repos/acme/runtime/releases/assets/5";
            let mut manifest: serde_json::Value =
                serde_json::from_slice(self.responses.lock().unwrap().get(manifest_key).unwrap())
                    .unwrap();
            manifest["releaseId"] = json!(release_id);
            manifest["releaseSequence"] = json!(sequence);
            manifest["bundleLength"] = json!(bundle.len());
            manifest["bundleSha256"] = json!(discovery_sha256(&bundle));
            let manifest = discovery_json(manifest);
            let signing = SigningKey::from_bytes(&[11; 32]);
            let signature = discovery_signature("skills-root", &signing, &manifest);
            self.replace_signed_asset(4, bundle);
            self.replace_signed_asset(5, manifest);
            self.replace_signed_asset(6, signature);
            self.mutate_releases(|releases| {
                releases[1]["tag_name"] = json!(release_id);
            });
        }

        fn truncate_runtime_archive_without_changing_metadata(&self) {
            self.responses.lock().unwrap().insert(
                "/repos/acme/runtime/releases/assets/1".to_string(),
                b"truncated".to_vec(),
            );
        }

        fn corrupt_runtime_archive_without_changing_metadata(&self) {
            let mut responses = self.responses.lock().unwrap();
            responses
                .get_mut("/repos/acme/runtime/releases/assets/1")
                .unwrap()[0] ^= 0xff;
        }

        fn extend_runtime_archive_without_changing_metadata(&self) {
            self.responses
                .lock()
                .unwrap()
                .get_mut("/repos/acme/runtime/releases/assets/1")
                .unwrap()
                .extend_from_slice(b"too-large");
        }

        fn replace_runtime_archive(&self, archive: Vec<u8>) {
            self.replace_signed_asset(1, archive);
        }

        fn stall(&self, path: &str) {
            self.stalled.lock().unwrap().insert(path.to_string());
        }
    }

    async fn discovery_handler(
        AxumPath(path): AxumPath<String>,
        State(state): State<DiscoveryFixtureState>,
        headers: HeaderMap,
        uri: axum::http::Uri,
    ) -> Result<Bytes, StatusCode> {
        let expected_accept = if uri.path().ends_with("/releases") {
            GITHUB_ACCEPT
        } else {
            "application/octet-stream"
        };
        if headers
            .get("authorization")
            .and_then(|value| value.to_str().ok())
            != Some("Bearer fixture-secret")
            || headers
                .get("user-agent")
                .and_then(|value| value.to_str().ok())
                != Some(USER_AGENT_VALUE)
            || headers.get("accept").and_then(|value| value.to_str().ok()) != Some(expected_accept)
        {
            return Err(StatusCode::UNAUTHORIZED);
        }
        let request = match uri.query() {
            Some(query) => format!("/{path}?{query}"),
            None => format!("/{path}"),
        };
        state.requests.lock().unwrap().push(request.clone());
        if state.stalled.lock().unwrap().contains(&request) {
            std::future::pending::<()>().await;
        }
        state
            .responses
            .lock()
            .unwrap()
            .get(&request)
            .cloned()
            .map(Bytes::from)
            .ok_or(StatusCode::NOT_FOUND)
    }

    fn discovery_json(value: serde_json::Value) -> Vec<u8> {
        let mut bytes = serde_json::to_vec(&value).unwrap();
        bytes.push(b'\n');
        bytes
    }

    fn discovery_signature(key_id: &str, signing: &SigningKey, manifest: &[u8]) -> Vec<u8> {
        discovery_json(json!({
            "keyId": key_id,
            "signature": URL_SAFE_NO_PAD.encode(signing.sign(manifest).to_bytes())
        }))
    }

    fn discovery_sha256(bytes: &[u8]) -> String {
        hex::encode(Sha256::digest(bytes))
    }

    fn discovery_runtime_zip(app_server: &[u8], manifest: &[u8], signature: &[u8]) -> Vec<u8> {
        let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
        let options = SimpleFileOptions::default();
        archive
            .start_file("bin/catalyst-app-server.exe", options)
            .unwrap();
        archive.write_all(app_server).unwrap();
        archive
            .start_file("runtime-manifest.json", options)
            .unwrap();
        archive.write_all(manifest).unwrap();
        archive.start_file("runtime-manifest.sig", options).unwrap();
        archive.write_all(signature).unwrap();
        archive.finish().unwrap().into_inner()
    }

    fn discovery_runtime_zip_without_entrypoint(manifest: &[u8], signature: &[u8]) -> Vec<u8> {
        let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
        let options = SimpleFileOptions::default();
        archive
            .start_file("runtime-manifest.json", options)
            .unwrap();
        archive.write_all(manifest).unwrap();
        archive.start_file("runtime-manifest.sig", options).unwrap();
        archive.write_all(signature).unwrap();
        archive.finish().unwrap().into_inner()
    }

    fn expected_pointer(pair: &DiscoveredPair) -> DevActiveRelease {
        let runtime = pair.runtime.platform(RuntimePlatform::WindowsX64).unwrap();
        DevActiveRelease {
            schema_version: DEV_ACTIVE_SCHEMA_VERSION,
            runtime_content_id: crate::installer::asset_set_content_id([
                &runtime.archive,
                &runtime.manifest,
                &runtime.signature,
            ]),
            skill_content_id: crate::installer::asset_set_content_id([
                &pair.skills.bundle,
                &pair.skills.manifest,
            ]),
            runtime_version: runtime.runtime_version.clone(),
            skill_release_id: pair.skills.release_id.clone(),
            runtime_manifest_sha256: runtime.manifest.sha256.clone(),
            skill_manifest_sha256: pair.skills.manifest.sha256.clone(),
        }
    }

    fn legacy_content_id<const N: usize>(assets: [&AssetLock; N]) -> String {
        let mut digest = Sha256::new();
        for asset in assets {
            digest.update(asset.length.to_le_bytes());
            digest.update(asset.sha256.as_bytes());
            digest.update([0]);
        }
        hex::encode(digest.finalize())
    }

    fn copy_tree(source: &Path, target: &Path) {
        fs::create_dir(target).unwrap();
        for entry in fs::read_dir(source).unwrap() {
            let entry = entry.unwrap();
            let destination = target.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() {
                copy_tree(&entry.path(), &destination);
            } else {
                fs::copy(entry.path(), destination).unwrap();
            }
        }
    }

    async fn legacy_two_field_layout(
        fixture: &DiscoveryFixture,
        archive_digest_ids: bool,
    ) -> (TempDir, DevUpdateRequest, PathBuf, PathBuf, Vec<u8>) {
        let source_cache = tempfile::tempdir().unwrap();
        let mut source_request = fixture.request();
        source_request.cache_root = source_cache.path().to_path_buf();
        let source = prepare_dev_runtime(source_request, |_| {}).await.unwrap();
        let pair = discover_dev_release_pair(&fixture.request()).await.unwrap();
        let runtime_assets = pair.runtime.platform(RuntimePlatform::WindowsX64).unwrap();
        let old_runtime_id = if archive_digest_ids {
            runtime_assets.archive.sha256.clone()
        } else {
            legacy_content_id([
                &runtime_assets.archive,
                &runtime_assets.manifest,
                &runtime_assets.signature,
            ])
        };
        let old_skill_id = if archive_digest_ids {
            pair.skills.bundle.sha256.clone()
        } else {
            legacy_content_id([&pair.skills.bundle, &pair.skills.manifest])
        };
        let cache = tempfile::tempdir().unwrap();
        fs::create_dir(cache.path().join("runtime")).unwrap();
        fs::create_dir(cache.path().join("skills")).unwrap();
        let old_runtime = cache.path().join("runtime").join(old_runtime_id);
        let old_skills = cache.path().join("skills").join(old_skill_id);
        copy_tree(
            source.app_server.parent().unwrap().parent().unwrap(),
            &old_runtime,
        );
        copy_tree(&source.private_skills_release, &old_skills);
        fs::write(old_runtime.join(".DS_Store"), b"legacy pollution").unwrap();
        fs::write(old_skills.join(".DS_Store"), b"legacy pollution").unwrap();
        let pointer = discovery_json(json!({
            "runtimeSha256": old_runtime.file_name().unwrap().to_string_lossy(),
            "skillSha256": old_skills.file_name().unwrap().to_string_lossy()
        }));
        fs::write(cache.path().join("active-release.json"), &pointer).unwrap();
        fs::write(cache.path().join(".dev-update.lock"), b"").unwrap();
        let mut request = fixture.request();
        request.cache_root = cache.path().to_path_buf();
        (cache, request, old_runtime, old_skills, pointer)
    }

    async fn archive_digest_legacy_layout(
        fixture: &DiscoveryFixture,
    ) -> (TempDir, DevUpdateRequest, PathBuf, PathBuf, Vec<u8>) {
        legacy_two_field_layout(fixture, true).await
    }

    #[tokio::test]
    async fn prepare_downloads_verifies_activates_then_uses_discovery_fast_path() {
        let fixture = DiscoveryFixture::start().await;
        let cache = tempfile::tempdir().unwrap();
        let mut request = fixture.request();
        request.cache_root = cache.path().to_path_buf();
        let progress = Arc::new(Mutex::new(Vec::new()));
        let events = progress.clone();

        let prepared = prepare_dev_runtime(request.clone(), move |event| {
            events.lock().unwrap().push(event);
        })
        .await
        .unwrap();

        assert!(prepared.updated);
        assert!(prepared.app_server.is_file());
        assert!(prepared.private_skills_release.is_dir());
        let events = progress.lock().unwrap().clone();
        assert_eq!(events.first(), Some(&DevUpdateProgress::Checking));
        assert_eq!(
            events.get(1),
            Some(&DevUpdateProgress::Selected {
                runtime: "0.1.0-dev.2".to_string(),
                skills: "skills-v2026.07.12.2".to_string(),
            })
        );
        let verifying = events
            .iter()
            .position(|event| *event == DevUpdateProgress::Verifying)
            .unwrap();
        let activating = events
            .iter()
            .position(|event| *event == DevUpdateProgress::Activating)
            .unwrap();
        assert!(
            events[2..verifying]
                .iter()
                .all(|event| matches!(event, DevUpdateProgress::Downloading { .. }))
        );
        assert!(verifying < activating);
        let mut completed = HashMap::new();
        for event in &events[2..verifying] {
            if let DevUpdateProgress::Downloading {
                asset,
                received,
                total,
            } = event
            {
                assert!(!asset.contains("http"));
                assert!(!asset.contains("fixture-secret"));
                completed.insert(asset.clone(), (*received, *total));
            }
        }
        assert_eq!(completed.len(), 5);
        assert!(
            completed
                .values()
                .all(|(received, total)| received == total)
        );
        for window in events[2..verifying].windows(2) {
            if let [
                DevUpdateProgress::Downloading {
                    asset: left_asset,
                    received: left,
                    ..
                },
                DevUpdateProgress::Downloading {
                    asset: right_asset,
                    received: right,
                    ..
                },
            ] = window
                && left_asset == right_asset
            {
                assert!(left <= right);
            }
        }
        fs::write(&prepared.app_server, b"corrupted after activation").unwrap();
        fs::write(
            prepared.app_server.parent().unwrap().join(".DS_Store"),
            b"metadata",
        )
        .unwrap();
        fixture.requests.lock().unwrap().clear();
        let second_events = Arc::new(Mutex::new(Vec::new()));
        let captured = second_events.clone();
        let unchanged = prepare_dev_runtime(request, move |event| {
            captured.lock().unwrap().push(event);
        })
        .await
        .unwrap();
        assert!(!unchanged.updated);
        assert_eq!(
            *second_events.lock().unwrap(),
            [
                DevUpdateProgress::Checking,
                DevUpdateProgress::Selected {
                    runtime: "0.1.0-dev.2".to_string(),
                    skills: "skills-v2026.07.12.2".to_string(),
                }
            ]
        );
        let requests = fixture.requests.lock().unwrap();
        assert!(
            requests
                .iter()
                .all(|path| !path.ends_with("/1") && !path.ends_with("/4"))
        );
        assert_eq!(requests.len(), 4);
    }

    #[tokio::test]
    async fn concurrent_different_pairs_never_publish_a_mixed_pointer() {
        let fixture_a = DiscoveryFixture::start().await;
        let fixture_b = DiscoveryFixture::start().await;
        fixture_b.upgrade_runtime("0.1.0-dev.3");
        fixture_b.upgrade_skills("skills-v2026.07.12.3", 3);
        let cache = tempfile::tempdir().unwrap();
        let mut request_a = fixture_a.request();
        request_a.cache_root = cache.path().to_path_buf();
        let mut request_b = fixture_b.request();
        request_b.cache_root = cache.path().to_path_buf();
        let pointer_a = expected_pointer(&discover_dev_release_pair(&request_a).await.unwrap());
        let pointer_b = expected_pointer(&discover_dev_release_pair(&request_b).await.unwrap());
        assert_ne!(pointer_a.runtime_content_id, pointer_b.runtime_content_id);
        assert_ne!(pointer_a.skill_content_id, pointer_b.skill_content_id);

        let (left, right) = tokio::join!(
            prepare_dev_runtime(request_a.clone(), |_| {}),
            prepare_dev_runtime(request_b.clone(), |_| {})
        );
        let right = right.unwrap();
        assert!(right.updated);
        match left {
            Ok(left) => {
                assert!(left.updated);
                assert_eq!(left.runtime_version, "0.1.0-dev.2");
                assert_eq!(left.skill_release_id, "skills-v2026.07.12.2");
            }
            Err(error) => assert_eq!(error, DevUpdateError::RollbackRejected),
        }
        assert_eq!(right.runtime_version, "0.1.0-dev.3");
        assert_eq!(right.skill_release_id, "skills-v2026.07.12.3");
        let active: DevActiveRelease =
            serde_json::from_slice(&fs::read(cache.path().join("active-release.json")).unwrap())
                .unwrap();
        assert_eq!(active, pointer_b);
        let resolved = resolve_active_dev_runtime(&request_b).unwrap();
        assert!(!resolved.updated);
        assert_eq!(resolved.runtime_version, right.runtime_version);
        assert_eq!(resolved.skill_release_id, right.skill_release_id);
        assert_eq!(resolved.app_server, right.app_server);
        assert_eq!(
            resolved.private_skills_release,
            right.private_skills_release
        );
    }

    #[tokio::test]
    async fn failed_update_does_not_fall_back_or_change_active_pair() {
        let fixture = DiscoveryFixture::start().await;
        let cache = tempfile::tempdir().unwrap();
        let mut request = fixture.request();
        request.cache_root = cache.path().to_path_buf();
        prepare_dev_runtime(request.clone(), |_| {}).await.unwrap();
        let pointer_path = cache.path().join("active-release.json");
        let old_pointer = fs::read(&pointer_path).unwrap();

        fixture.upgrade_runtime("0.1.0-dev.3");
        fixture.truncate_runtime_archive_without_changing_metadata();
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = events.clone();
        assert_eq!(
            prepare_dev_runtime(request.clone(), move |event| {
                captured.lock().unwrap().push(event);
            })
            .await,
            Err(DevUpdateError::PreparationFailed)
        );

        assert_eq!(fs::read(&pointer_path).unwrap(), old_pointer);
        assert!(
            !events
                .lock()
                .unwrap()
                .contains(&DevUpdateProgress::Activating)
        );
        let old = resolve_active_dev_runtime(&request).unwrap();
        assert_eq!(old.runtime_version, "0.1.0-dev.2");
    }

    #[tokio::test]
    async fn lookup_failure_after_activation_never_returns_the_old_prepared_pair() {
        let fixture = DiscoveryFixture::start().await;
        let cache = tempfile::tempdir().unwrap();
        let mut request = fixture.request();
        request.cache_root = cache.path().to_path_buf();
        prepare_dev_runtime(request.clone(), |_| {}).await.unwrap();
        let pointer_path = cache.path().join("active-release.json");
        let old_pointer = fs::read(&pointer_path).unwrap();
        fixture.server.abort();
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = events.clone();

        assert_eq!(
            prepare_dev_runtime(request.clone(), move |event| {
                captured.lock().unwrap().push(event);
            })
            .await,
            Err(DevUpdateError::DiscoveryFailed)
        );
        assert_eq!(*events.lock().unwrap(), [DevUpdateProgress::Checking]);
        assert_eq!(fs::read(pointer_path).unwrap(), old_pointer);
        assert_eq!(
            resolve_active_dev_runtime(&request)
                .unwrap()
                .runtime_version,
            "0.1.0-dev.2"
        );
    }

    #[tokio::test]
    async fn stalled_lookup_times_out_fail_closed_with_the_old_pointer_unchanged() {
        let fixture = DiscoveryFixture::start().await;
        let cache = tempfile::tempdir().unwrap();
        let mut request = fixture.request();
        request.cache_root = cache.path().to_path_buf();
        prepare_dev_runtime(request.clone(), |_| {}).await.unwrap();
        let pointer_path = cache.path().join("active-release.json");
        let old_pointer = fs::read(&pointer_path).unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        request.api_base = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().route(
            "/{*path}",
            get(|| async {
                std::future::pending::<()>().await;
                StatusCode::OK
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let short = DiscoveryLimits {
            connect_timeout: Duration::from_millis(50),
            read_timeout: Duration::from_millis(50),
            request_timeout: Duration::from_millis(50),
            // Leave enough time for a loaded Windows runner to dispatch the request so this
            // test exercises cancellation of an in-flight archive download, not scheduler lag.
            overall_timeout: Duration::from_millis(250),
        };
        let started = std::time::Instant::now();
        let result = prepare_dev_runtime_with_limits(request, |_| {}, short, short).await;
        server.abort();

        assert_eq!(result, Err(DevUpdateError::DiscoveryFailed));
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(fs::read(pointer_path).unwrap(), old_pointer);
    }

    #[tokio::test]
    async fn stalled_archive_download_obeys_overall_deadline_and_cleans_staging() {
        fn assert_no_staging(directory: &Path) {
            for entry in fs::read_dir(directory).unwrap() {
                let entry = entry.unwrap();
                assert!(!entry.file_name().to_string_lossy().starts_with(".staging-"));
                if entry.file_type().unwrap().is_dir() {
                    assert_no_staging(&entry.path());
                }
            }
        }

        let fixture = DiscoveryFixture::start().await;
        let cache = tempfile::tempdir().unwrap();
        let mut request = fixture.request();
        request.cache_root = cache.path().to_path_buf();
        prepare_dev_runtime(request.clone(), |_| {}).await.unwrap();
        let pointer_path = cache.path().join("active-release.json");
        let old_pointer = fs::read(&pointer_path).unwrap();
        fixture.upgrade_runtime("0.1.0-dev.3");
        fixture.stall("/repos/acme/runtime/releases/assets/1");
        fixture.requests.lock().unwrap().clear();
        let download_limits = DiscoveryLimits {
            connect_timeout: Duration::from_secs(10),
            read_timeout: Duration::from_secs(10),
            request_timeout: Duration::from_secs(10),
            // Leave enough time for a loaded Windows runner to dispatch the archive request;
            // the test is about cancelling an in-flight download, not scheduler latency.
            overall_timeout: Duration::from_millis(250),
        };
        let started = std::time::Instant::now();

        let result = prepare_dev_runtime_with_limits(
            request,
            |_| {},
            DiscoveryLimits::default(),
            download_limits,
        )
        .await;

        assert_eq!(result, Err(DevUpdateError::PreparationFailed));
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(fs::read(pointer_path).unwrap(), old_pointer);
        assert!(
            fixture
                .requests
                .lock()
                .unwrap()
                .iter()
                .any(|path| path.ends_with("/1"))
        );
        assert_no_staging(cache.path());
    }

    #[tokio::test]
    async fn incompatible_signed_update_keeps_the_old_pointer_without_large_downloads() {
        let fixture = DiscoveryFixture::start().await;
        let cache = tempfile::tempdir().unwrap();
        let mut request = fixture.request();
        request.cache_root = cache.path().to_path_buf();
        prepare_dev_runtime(request.clone(), |_| {}).await.unwrap();
        let pointer_path = cache.path().join("active-release.json");
        let old_pointer = fs::read(&pointer_path).unwrap();
        fixture.replace_manifest(5, 6, "skills-root", |manifest| {
            manifest["minimumAppServerVersion"] = json!("9.0.0");
            manifest["maximumAppServerVersion"] = json!("10.0.0");
        });
        fixture.requests.lock().unwrap().clear();

        assert_eq!(
            prepare_dev_runtime(request, |_| {}).await,
            Err(DevUpdateError::CompatiblePairMissing)
        );
        assert_eq!(fs::read(pointer_path).unwrap(), old_pointer);
        fixture.assert_no_large_downloads();
    }

    #[tokio::test]
    async fn authenticated_safe_archive_with_bad_tree_fails_before_activation() {
        let fixture = DiscoveryFixture::start().await;
        let cache = tempfile::tempdir().unwrap();
        let mut request = fixture.request();
        request.cache_root = cache.path().to_path_buf();
        prepare_dev_runtime(request.clone(), |_| {}).await.unwrap();
        let pointer_path = cache.path().join("active-release.json");
        let old_pointer = fs::read(&pointer_path).unwrap();
        fixture.upgrade_runtime("0.1.0-dev.3");
        let (manifest, signature) = {
            let responses = fixture.responses.lock().unwrap();
            (
                responses
                    .get("/repos/acme/runtime/releases/assets/2")
                    .unwrap()
                    .clone(),
                responses
                    .get("/repos/acme/runtime/releases/assets/3")
                    .unwrap()
                    .clone(),
            )
        };
        fixture.replace_runtime_archive(discovery_runtime_zip_without_entrypoint(
            &manifest, &signature,
        ));
        fixture.requests.lock().unwrap().clear();
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = events.clone();

        assert_eq!(
            prepare_dev_runtime(request, move |event| {
                captured.lock().unwrap().push(event);
            })
            .await,
            Err(DevUpdateError::PreparationFailed)
        );
        assert_eq!(fs::read(pointer_path).unwrap(), old_pointer);
        let requests = fixture.requests.lock().unwrap();
        assert!(requests.iter().any(|request| request.ends_with("/1")));
        drop(requests);
        let events = events.lock().unwrap();
        assert!(matches!(
            events.get(1),
            Some(DevUpdateProgress::Selected { runtime, skills })
                if runtime == "0.1.0-dev.3" && skills == "skills-v2026.07.12.2"
        ));
        assert!(events
            .iter()
            .any(|event| matches!(event, DevUpdateProgress::Downloading { asset, .. } if asset == "runtime archive")));
        assert!(!events.contains(&DevUpdateProgress::Activating));
    }

    #[tokio::test]
    async fn incomplete_race_winner_target_is_strictly_reverified_and_rejected() {
        let fixture = DiscoveryFixture::start().await;
        let cache = tempfile::tempdir().unwrap();
        let mut request = fixture.request();
        request.cache_root = cache.path().to_path_buf();
        prepare_dev_runtime(request.clone(), |_| {}).await.unwrap();
        let pointer_path = cache.path().join("active-release.json");
        let old_pointer = fs::read(&pointer_path).unwrap();
        fixture.upgrade_runtime("0.1.0-dev.3");
        let pair = discover_dev_release_pair(&request).await.unwrap();
        let assets = pair.runtime.platform(RuntimePlatform::WindowsX64).unwrap();
        let content_id = crate::installer::asset_set_content_id([
            &assets.archive,
            &assets.manifest,
            &assets.signature,
        ]);
        let target = cache.path().join("runtime").join(content_id);
        fs::create_dir(&target).unwrap();
        fs::write(target.join("attacker-controlled"), b"incomplete").unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = events.clone();

        assert_eq!(
            prepare_dev_runtime(request, move |event| {
                captured.lock().unwrap().push(event);
            })
            .await,
            Err(DevUpdateError::PreparationFailed)
        );
        assert_eq!(fs::read(pointer_path).unwrap(), old_pointer);
        let events = events.lock().unwrap();
        assert!(events.contains(&DevUpdateProgress::Verifying));
        assert!(!events.contains(&DevUpdateProgress::Activating));
    }

    #[tokio::test]
    async fn complete_race_winner_target_is_strictly_reverified_and_accepted() {
        let fixture = DiscoveryFixture::start().await;
        let shared_cache = tempfile::tempdir().unwrap();
        let mut shared_request = fixture.request();
        shared_request.cache_root = shared_cache.path().to_path_buf();
        prepare_dev_runtime(shared_request.clone(), |_| {})
            .await
            .unwrap();
        fixture.upgrade_runtime("0.1.0-dev.3");

        let winner_cache = tempfile::tempdir().unwrap();
        let mut winner_request = fixture.request();
        winner_request.cache_root = winner_cache.path().to_path_buf();
        let winner = prepare_dev_runtime(winner_request, |_| {}).await.unwrap();
        let winner_runtime = winner.app_server.parent().unwrap().parent().unwrap();
        let content_id = winner_runtime.file_name().unwrap();
        let shared_target = shared_cache.path().join("runtime").join(content_id);
        copy_tree(winner_runtime, &shared_target);

        let loser = prepare_dev_runtime(shared_request.clone(), |_| {})
            .await
            .unwrap();
        assert!(winner.updated);
        assert!(loser.updated);
        assert_eq!(loser.runtime_version, "0.1.0-dev.3");
        let resolved = resolve_active_dev_runtime(&shared_request).unwrap();
        assert_eq!(resolved.app_server, loser.app_server);
        assert_eq!(resolved.runtime_version, loser.runtime_version);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn namespace_symlinks_never_receive_staging_or_content() {
        use std::os::unix::fs::symlink;

        for namespace in ["runtime", "skills"] {
            let fixture = DiscoveryFixture::start().await;
            let cache = tempfile::tempdir().unwrap();
            let outside = tempfile::tempdir().unwrap();
            let mut request = fixture.request();
            request.cache_root = cache.path().to_path_buf();
            prepare_dev_runtime(request.clone(), |_| {}).await.unwrap();
            let pointer_path = cache.path().join("active-release.json");
            let old_pointer = fs::read(&pointer_path).unwrap();
            fs::rename(
                cache.path().join(namespace),
                cache.path().join(format!("{namespace}-old")),
            )
            .unwrap();
            symlink(outside.path(), cache.path().join(namespace)).unwrap();
            match namespace {
                "runtime" => fixture.upgrade_runtime("0.1.0-dev.3"),
                "skills" => fixture.upgrade_skills("skills-v2026.07.12.3", 3),
                _ => unreachable!(),
            }
            let events = Arc::new(Mutex::new(Vec::new()));
            let captured = events.clone();

            assert_eq!(
                prepare_dev_runtime(request, move |event| {
                    captured.lock().unwrap().push(event);
                })
                .await,
                Err(DevUpdateError::ActiveCacheInvalid),
                "{namespace} namespace symlink must fail closed"
            );
            assert_eq!(fs::read(pointer_path).unwrap(), old_pointer);
            assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
            let events = events.lock().unwrap();
            assert!(matches!(events.as_slice(), [DevUpdateProgress::Checking]));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn signed_complete_content_symlink_is_not_accepted_as_a_race_winner() {
        use std::os::unix::fs::symlink;

        for namespace in ["runtime", "skills"] {
            let fixture = DiscoveryFixture::start().await;
            let shared_cache = tempfile::tempdir().unwrap();
            let mut shared_request = fixture.request();
            shared_request.cache_root = shared_cache.path().to_path_buf();
            prepare_dev_runtime(shared_request.clone(), |_| {})
                .await
                .unwrap();
            let pointer_path = shared_cache.path().join("active-release.json");
            let old_pointer = fs::read(&pointer_path).unwrap();
            fixture.upgrade_runtime("0.1.0-dev.3");
            fixture.upgrade_skills("skills-v2026.07.12.3", 3);

            let winner_cache = tempfile::tempdir().unwrap();
            let mut winner_request = fixture.request();
            winner_request.cache_root = winner_cache.path().to_path_buf();
            let winner = prepare_dev_runtime(winner_request, |_| {}).await.unwrap();
            let complete_tree = match namespace {
                "runtime" => winner.app_server.parent().unwrap().parent().unwrap(),
                "skills" => winner.private_skills_release.as_path(),
                _ => unreachable!(),
            };
            let target = shared_cache
                .path()
                .join(namespace)
                .join(complete_tree.file_name().unwrap());
            symlink(complete_tree, target).unwrap();
            let events = Arc::new(Mutex::new(Vec::new()));
            let captured = events.clone();

            assert_eq!(
                prepare_dev_runtime(shared_request, move |event| {
                    captured.lock().unwrap().push(event);
                })
                .await,
                Err(DevUpdateError::PreparationFailed),
                "{namespace} content symlink must fail closed"
            );
            assert_eq!(fs::read(pointer_path).unwrap(), old_pointer);
            let events = events.lock().unwrap();
            assert!(matches!(
                events.as_slice(),
                [
                    DevUpdateProgress::Checking,
                    DevUpdateProgress::Selected { .. }
                ]
            ));
        }
    }

    #[tokio::test]
    async fn archive_digest_legacy_dirs_are_never_scanned_or_reused_for_v2() {
        let fixture = DiscoveryFixture::start().await;
        let (_cache, request, old_runtime, old_skills, _pointer) =
            archive_digest_legacy_layout(&fixture).await;
        let old_app_server = old_runtime.join("bin/catalyst-app-server.exe");
        let old_bundle = old_skills.join("private-skills.bundle");
        fs::write(&old_app_server, b"corrupted declared runtime file").unwrap();
        fs::write(&old_bundle, b"corrupted declared skill bundle").unwrap();
        fixture.requests.lock().unwrap().clear();

        let migrated = prepare_dev_runtime(request.clone(), |_| {}).await.unwrap();

        assert!(migrated.updated);
        let requests = fixture.requests.lock().unwrap().clone();
        assert!(requests.iter().any(|path| path.ends_with("/1")));
        assert!(requests.iter().any(|path| path.ends_with("/4")));
        assert_eq!(
            fs::read(&old_app_server).unwrap(),
            b"corrupted declared runtime file"
        );
        assert_eq!(
            fs::read(&old_bundle).unwrap(),
            b"corrupted declared skill bundle"
        );
        assert!(old_runtime.join(".DS_Store").exists());
        assert!(old_skills.join(".DS_Store").exists());
        assert_eq!(fs::read(&migrated.app_server).unwrap(), b"server");
        assert_eq!(
            fs::read(
                migrated
                    .private_skills_release
                    .join("private-skills.bundle")
            )
            .unwrap(),
            vec![b's'; 2048]
        );
        assert!(
            !migrated
                .app_server
                .parent()
                .unwrap()
                .parent()
                .unwrap()
                .join(".DS_Store")
                .exists()
        );
        assert!(!migrated.private_skills_release.join(".DS_Store").exists());

        fixture.requests.lock().unwrap().clear();
        let unchanged = prepare_dev_runtime(request, |_| {}).await.unwrap();
        assert!(!unchanged.updated);
        fixture.assert_no_large_downloads();
    }

    #[tokio::test]
    async fn clean_archive_digest_legacy_dirs_are_redownloaded_once() {
        let fixture = DiscoveryFixture::start().await;
        let (_cache, request, old_runtime, old_skills, _pointer) =
            archive_digest_legacy_layout(&fixture).await;
        fixture.requests.lock().unwrap().clear();

        let migrated = prepare_dev_runtime(request, |_| {}).await.unwrap();

        assert!(migrated.updated);
        assert!(old_runtime.is_dir());
        assert!(old_skills.is_dir());
        let requests = fixture.requests.lock().unwrap();
        assert!(requests.iter().any(|path| path.ends_with("/1")));
        assert!(requests.iter().any(|path| path.ends_with("/4")));
    }

    #[tokio::test]
    async fn incomplete_v2_race_winner_never_advances_the_pair_pointer() {
        for namespace in ["runtime", "skills"] {
            let fixture = DiscoveryFixture::start().await;
            let cache = tempfile::tempdir().unwrap();
            let mut request = fixture.request();
            request.cache_root = cache.path().to_path_buf();
            prepare_dev_runtime(request.clone(), |_| {}).await.unwrap();
            let pointer_path = cache.path().join("active-release.json");
            let old_pointer = fs::read(&pointer_path).unwrap();
            fixture.upgrade_runtime("0.1.0-dev.3");
            fixture.upgrade_skills("skills-v2026.07.12.3", 3);
            let pair = discover_dev_release_pair(&request).await.unwrap();
            let target_id = match namespace {
                "runtime" => {
                    let assets = pair.runtime.platform(RuntimePlatform::WindowsX64).unwrap();
                    crate::installer::asset_set_content_id([
                        &assets.archive,
                        &assets.manifest,
                        &assets.signature,
                    ])
                }
                "skills" => crate::installer::asset_set_content_id([
                    &pair.skills.bundle,
                    &pair.skills.manifest,
                ]),
                _ => unreachable!(),
            };
            let namespace_root = cache.path().join(namespace);
            let target = namespace_root.join(target_id);
            fs::create_dir(&target).unwrap();
            fs::write(target.join("incomplete"), b"race winner").unwrap();

            assert_eq!(
                prepare_dev_runtime(request, |_| {}).await,
                Err(DevUpdateError::PreparationFailed),
                "{namespace} incomplete v2 race winner must fail closed"
            );
            assert_eq!(fs::read(pointer_path).unwrap(), old_pointer);
        }
    }

    #[tokio::test]
    async fn legacy_pointers_and_polluted_unsalted_dirs_migrate_to_clean_cache_v2() {
        for extended_schema_one in [false, true] {
            let fixture = DiscoveryFixture::start().await;
            let source_cache = tempfile::tempdir().unwrap();
            let mut source_request = fixture.request();
            source_request.cache_root = source_cache.path().to_path_buf();
            let source = prepare_dev_runtime(source_request, |_| {}).await.unwrap();
            let pair = discover_dev_release_pair(&fixture.request()).await.unwrap();
            let runtime_assets = pair.runtime.platform(RuntimePlatform::WindowsX64).unwrap();
            let old_runtime_id = legacy_content_id([
                &runtime_assets.archive,
                &runtime_assets.manifest,
                &runtime_assets.signature,
            ]);
            let old_skill_id = legacy_content_id([&pair.skills.bundle, &pair.skills.manifest]);
            let cache = tempfile::tempdir().unwrap();
            fs::create_dir(cache.path().join("runtime")).unwrap();
            fs::create_dir(cache.path().join("skills")).unwrap();
            let old_runtime = cache.path().join("runtime").join(&old_runtime_id);
            let old_skills = cache.path().join("skills").join(&old_skill_id);
            copy_tree(
                source.app_server.parent().unwrap().parent().unwrap(),
                &old_runtime,
            );
            copy_tree(&source.private_skills_release, &old_skills);
            fs::write(old_runtime.join(".DS_Store"), b"legacy pollution").unwrap();
            fs::write(old_skills.join(".DS_Store"), b"legacy pollution").unwrap();
            let runtime_manifest = fs::read(old_runtime.join("runtime-manifest.json")).unwrap();
            let skill_manifest = fs::read(old_skills.join("private-skills-manifest.json")).unwrap();
            let legacy_pointer = if extended_schema_one {
                discovery_json(json!({
                    "schemaVersion": 1,
                    "runtimeContentId": old_runtime_id,
                    "skillContentId": old_skill_id,
                    "runtimeVersion": pair.runtime.platform(RuntimePlatform::WindowsX64).unwrap().runtime_version,
                    "skillReleaseId": pair.skills.release_id,
                    "runtimeManifestSha256": discovery_sha256(&runtime_manifest),
                    "skillManifestSha256": discovery_sha256(&skill_manifest)
                }))
            } else {
                discovery_json(json!({
                    "runtimeSha256": old_runtime_id,
                    "skillSha256": old_skill_id
                }))
            };
            let pointer_path = cache.path().join("active-release.json");
            fs::write(&pointer_path, &legacy_pointer).unwrap();
            let mut request = fixture.request();
            request.cache_root = cache.path().to_path_buf();
            fixture.requests.lock().unwrap().clear();

            let migrated = prepare_dev_runtime(request.clone(), |_| {}).await.unwrap();

            assert!(migrated.updated);
            let requests = fixture.requests.lock().unwrap().clone();
            assert!(requests.iter().any(|path| path.ends_with("/1")));
            assert!(requests.iter().any(|path| path.ends_with("/4")));
            let active: DevActiveRelease =
                serde_json::from_slice(&fs::read(&pointer_path).unwrap()).unwrap();
            assert_eq!(active.schema_version, DEV_ACTIVE_SCHEMA_VERSION);
            assert_ne!(active.runtime_content_id, old_runtime_id);
            assert_ne!(active.skill_content_id, old_skill_id);
            let new_runtime = cache
                .path()
                .join("runtime")
                .join(&active.runtime_content_id);
            let new_skills = cache.path().join("skills").join(&active.skill_content_id);
            assert!(!new_runtime.join(".DS_Store").exists());
            assert!(!new_skills.join(".DS_Store").exists());
            assert!(old_runtime.join(".DS_Store").exists());
            assert!(old_skills.join(".DS_Store").exists());

            fixture.requests.lock().unwrap().clear();
            let unchanged = prepare_dev_runtime(request, |_| {}).await.unwrap();
            assert!(!unchanged.updated);
            fixture.assert_no_large_downloads();
        }
    }

    #[tokio::test]
    async fn failed_v2_download_keeps_legacy_pointer_and_polluted_dirs_byte_identical() {
        let fixture = DiscoveryFixture::start().await;
        let (cache, request, old_runtime, old_skills, legacy_pointer) =
            archive_digest_legacy_layout(&fixture).await;
        fixture.truncate_runtime_archive_without_changing_metadata();
        fixture.requests.lock().unwrap().clear();

        assert_eq!(
            prepare_dev_runtime(request, |_| {}).await,
            Err(DevUpdateError::PreparationFailed)
        );
        assert_eq!(
            fs::read(cache.path().join("active-release.json")).unwrap(),
            legacy_pointer
        );
        assert_eq!(
            fs::read(old_runtime.join(".DS_Store")).unwrap(),
            b"legacy pollution"
        );
        assert_eq!(
            fs::read(old_skills.join(".DS_Store")).unwrap(),
            b"legacy pollution"
        );
    }

    #[tokio::test]
    async fn authenticated_legacy_floor_rejects_published_rollback_without_downloads() {
        let fixture = DiscoveryFixture::start().await;
        fixture.upgrade_runtime("0.1.0-dev.3");
        fixture.upgrade_skills("skills-v2026.07.12.3", 3);
        let (cache, request, old_runtime, old_skills, legacy_pointer) =
            archive_digest_legacy_layout(&fixture).await;
        fixture.upgrade_runtime("0.1.0-dev.2");
        fixture.upgrade_skills("skills-v2026.07.12.2", 2);
        fixture.requests.lock().unwrap().clear();

        assert_eq!(
            prepare_dev_runtime(request, |_| {}).await,
            Err(DevUpdateError::RollbackRejected)
        );
        assert_eq!(
            fs::read(cache.path().join("active-release.json")).unwrap(),
            legacy_pointer
        );
        assert!(old_runtime.join(".DS_Store").exists());
        assert!(old_skills.join(".DS_Store").exists());
        fixture.assert_no_large_downloads();
    }

    #[tokio::test]
    async fn legacy_floor_keeps_the_non_draft_half_of_each_pair_monotonic() {
        for runtime_draft in [true, false] {
            let fixture = DiscoveryFixture::start().await;
            fixture.upgrade_runtime("0.1.0-dev.3");
            fixture.upgrade_skills("skills-v2026.07.12.3", 3);
            let (cache, mut request, _runtime, _skills, legacy_pointer) =
                archive_digest_legacy_layout(&fixture).await;
            fixture.upgrade_runtime("0.1.0-dev.2");
            fixture.upgrade_skills("skills-v2026.07.12.2", 2);
            fixture.mutate_releases(|releases| {
                let index = if runtime_draft { 0 } else { 1 };
                releases[index]["draft"] = json!(true);
                releases[index]["prerelease"] = json!(false);
                releases[index]["published_at"] = serde_json::Value::Null;
            });
            request.draft_tag = Some(if runtime_draft {
                "runtime-v0.1.0-dev.2".to_string()
            } else {
                "skills-v2026.07.12.2".to_string()
            });
            fixture.requests.lock().unwrap().clear();

            assert_eq!(
                prepare_dev_runtime(request, |_| {}).await,
                Err(DevUpdateError::RollbackRejected)
            );
            assert_eq!(
                fs::read(cache.path().join("active-release.json")).unwrap(),
                legacy_pointer
            );
            fixture.assert_no_large_downloads();
        }
    }

    #[tokio::test]
    async fn authenticated_legacy_floor_allows_a_newer_pair_to_migrate_to_v2() {
        let fixture = DiscoveryFixture::start().await;
        let (_cache, request, _runtime, _skills, _pointer) =
            archive_digest_legacy_layout(&fixture).await;
        fixture.upgrade_runtime("0.1.0-dev.3");
        fixture.upgrade_skills("skills-v2026.07.12.3", 3);
        fixture.requests.lock().unwrap().clear();

        let migrated = prepare_dev_runtime(request, |_| {}).await.unwrap();

        assert!(migrated.updated);
        assert_eq!(migrated.runtime_version, "0.1.0-dev.3");
        assert_eq!(migrated.skill_release_id, "skills-v2026.07.12.3");
    }

    #[tokio::test]
    async fn unauthenticated_legacy_manifests_fail_before_large_downloads() {
        for missing_runtime_signature in [true, false] {
            let fixture = DiscoveryFixture::start().await;
            let (cache, request, old_runtime, old_skills, legacy_pointer) =
                archive_digest_legacy_layout(&fixture).await;
            if missing_runtime_signature {
                fs::remove_file(old_runtime.join("runtime-manifest.sig")).unwrap();
            } else {
                fs::write(
                    old_skills.join("private-skills-manifest.json"),
                    b"{\"schemaVersion\":2}",
                )
                .unwrap();
            }
            fixture.requests.lock().unwrap().clear();

            assert_eq!(
                prepare_dev_runtime(request, |_| {}).await,
                Err(DevUpdateError::ActiveCacheInvalid)
            );
            assert_eq!(
                fs::read(cache.path().join("active-release.json")).unwrap(),
                legacy_pointer
            );
            fixture.assert_no_large_downloads();
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn failed_v2_pointer_write_keeps_legacy_pointer_and_dirs_unchanged() {
        use std::os::unix::fs::PermissionsExt;

        let fixture = DiscoveryFixture::start().await;
        let (cache, request, old_runtime, old_skills, legacy_pointer) =
            archive_digest_legacy_layout(&fixture).await;
        fixture.requests.lock().unwrap().clear();
        let original_mode = fs::metadata(cache.path()).unwrap().permissions().mode();
        fs::set_permissions(cache.path(), fs::Permissions::from_mode(0o555)).unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = events.clone();
        let result = prepare_dev_runtime(request, move |event| {
            captured.lock().unwrap().push(event);
        })
        .await;
        fs::set_permissions(cache.path(), fs::Permissions::from_mode(original_mode)).unwrap();

        assert_eq!(result, Err(DevUpdateError::PreparationFailed));
        assert!(
            events
                .lock()
                .unwrap()
                .contains(&DevUpdateProgress::Activating)
        );
        assert_eq!(
            fs::read(cache.path().join("active-release.json")).unwrap(),
            legacy_pointer
        );
        assert!(old_runtime.join(".DS_Store").exists());
        assert!(old_skills.join(".DS_Store").exists());
    }

    #[tokio::test]
    async fn digest_and_size_failures_leave_the_previous_pointer_untouched() {
        for corrupt in [
            DiscoveryFixture::corrupt_runtime_archive_without_changing_metadata,
            DiscoveryFixture::extend_runtime_archive_without_changing_metadata,
        ] {
            let fixture = DiscoveryFixture::start().await;
            let cache = tempfile::tempdir().unwrap();
            let mut request = fixture.request();
            request.cache_root = cache.path().to_path_buf();
            prepare_dev_runtime(request.clone(), |_| {}).await.unwrap();
            let pointer_path = cache.path().join("active-release.json");
            let old_pointer = fs::read(&pointer_path).unwrap();
            fixture.upgrade_runtime("0.1.0-dev.3");
            corrupt(&fixture);

            assert_eq!(
                prepare_dev_runtime(request, |_| {}).await,
                Err(DevUpdateError::PreparationFailed)
            );
            assert_eq!(fs::read(pointer_path).unwrap(), old_pointer);
        }
    }

    #[tokio::test]
    async fn discovery_authentication_failure_leaves_previous_pointer_untouched() {
        let fixture = DiscoveryFixture::start().await;
        let cache = tempfile::tempdir().unwrap();
        let mut request = fixture.request();
        request.cache_root = cache.path().to_path_buf();
        prepare_dev_runtime(request.clone(), |_| {}).await.unwrap();
        let pointer_path = cache.path().join("active-release.json");
        let old_pointer = fs::read(&pointer_path).unwrap();
        fixture.upgrade_runtime("0.1.0-dev.3");
        fixture.replace_signed_asset(3, b"invalid signature document".to_vec());
        fixture.requests.lock().unwrap().clear();

        assert_eq!(
            prepare_dev_runtime(request, |_| {}).await,
            Err(DevUpdateError::CandidateInvalid)
        );
        assert_eq!(fs::read(pointer_path).unwrap(), old_pointer);
        fixture.assert_no_large_downloads();
    }

    #[tokio::test]
    async fn unsafe_archive_fails_closed_without_changing_active_pair() {
        let fixture = DiscoveryFixture::start().await;
        let cache = tempfile::tempdir().unwrap();
        let mut request = fixture.request();
        request.cache_root = cache.path().to_path_buf();
        prepare_dev_runtime(request.clone(), |_| {}).await.unwrap();
        let pointer_path = cache.path().join("active-release.json");
        let old_pointer = fs::read(&pointer_path).unwrap();

        fixture.upgrade_runtime("0.1.0-dev.3");
        let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
        archive
            .start_file("../escaped", SimpleFileOptions::default())
            .unwrap();
        archive.write_all(b"escape").unwrap();
        fixture.replace_runtime_archive(archive.finish().unwrap().into_inner());

        assert_eq!(
            prepare_dev_runtime(request, |_| {}).await,
            Err(DevUpdateError::PreparationFailed)
        );
        assert_eq!(fs::read(pointer_path).unwrap(), old_pointer);
        assert!(!cache.path().join("escaped").exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pointer_write_failure_keeps_previous_pair_byte_identical() {
        use std::os::unix::fs::PermissionsExt;

        let fixture = DiscoveryFixture::start().await;
        let cache = tempfile::tempdir().unwrap();
        let mut request = fixture.request();
        request.cache_root = cache.path().to_path_buf();
        prepare_dev_runtime(request.clone(), |_| {}).await.unwrap();
        let pointer_path = cache.path().join("active-release.json");
        let old_pointer = fs::read(&pointer_path).unwrap();
        fixture.upgrade_runtime("0.1.0-dev.3");

        let original_mode = fs::metadata(cache.path()).unwrap().permissions().mode();
        fs::set_permissions(cache.path(), fs::Permissions::from_mode(0o555)).unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = events.clone();
        let result = prepare_dev_runtime(request, move |event| {
            captured.lock().unwrap().push(event);
        })
        .await;
        fs::set_permissions(cache.path(), fs::Permissions::from_mode(original_mode)).unwrap();

        assert_eq!(result, Err(DevUpdateError::PreparationFailed));
        assert!(
            events
                .lock()
                .unwrap()
                .contains(&DevUpdateProgress::Activating)
        );
        assert_eq!(fs::read(pointer_path).unwrap(), old_pointer);
    }

    #[tokio::test]
    async fn discovery_authenticates_bounded_manifests_before_large_assets() {
        let fixture = DiscoveryFixture::start().await;

        let pair = discover_dev_release_pair(&fixture.request())
            .await
            .expect("signed compatible releases are discovered");

        let runtime = pair.runtime.platform(RuntimePlatform::WindowsX64).unwrap();
        assert_eq!(runtime.runtime_version, "0.1.0-dev.2");
        assert_eq!(pair.skills.release_id, "skills-v2026.07.12.2");
        assert_eq!(
            runtime.codex_revision,
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        );
        assert_eq!(
            *fixture.requests.lock().unwrap(),
            [
                "/repos/acme/runtime/releases?per_page=100",
                "/repos/acme/runtime/releases/assets/2",
                "/repos/acme/runtime/releases/assets/3",
                "/repos/acme/runtime/releases/assets/5",
            ]
        );
    }

    #[tokio::test]
    async fn discovery_skips_an_authenticated_future_runtime_when_a_compatible_one_exists() {
        let fixture = DiscoveryFixture::start().await;
        fixture.prepend_future_runtime();

        let pair = discover_dev_release_pair(&fixture.request())
            .await
            .expect("the newest compatible Runtime should still be selected");

        assert_eq!(
            pair.runtime
                .platform(RuntimePlatform::WindowsX64)
                .unwrap()
                .runtime_version,
            "0.1.0-dev.2"
        );
        assert_eq!(pair.skills.release_id, "skills-v2026.07.12.2");
        assert_eq!(
            *fixture.requests.lock().unwrap(),
            [
                "/repos/acme/runtime/releases?per_page=100",
                "/repos/acme/runtime/releases/assets/8",
                "/repos/acme/runtime/releases/assets/9",
                "/repos/acme/runtime/releases/assets/2",
                "/repos/acme/runtime/releases/assets/3",
                "/repos/acme/runtime/releases/assets/5",
            ]
        );
        fixture.assert_no_large_downloads();
    }

    #[test]
    fn real_dev3_manifest_metadata_and_signature_match_the_published_contract() {
        let releases: Vec<GithubRelease> =
            serde_json::from_str(include_str!("../tests/fixtures/real-dev3/releases.json"))
                .unwrap();
        let release = releases
            .iter()
            .find(|release| release.tag_name == "runtime-v0.1.0-dev.3")
            .unwrap();
        let manifest_bytes =
            include_bytes!("../tests/fixtures/real-dev3/runtime-manifest-darwin-arm64.json");
        let signature_bytes =
            include_bytes!("../tests/fixtures/real-dev3/runtime-manifest-darwin-arm64.sig");
        assert!(manifest_bytes.len() > 1024 * 1024);
        assert!(manifest_bytes.len() as u64 <= MAX_MANIFEST_BYTES);
        assert!(
            release
                .assets
                .iter()
                .any(|asset| { asset.name == "catalyst-runtime-darwin-arm64-0.1.0-dev.3.zip" })
        );
        assert!(release.assets.iter().any(|asset| {
            asset.name == "runtime-manifest-darwin-arm64.json"
                && asset.size == manifest_bytes.len() as u64
        }));
        assert!(release.assets.iter().any(|asset| {
            asset.name == "runtime-manifest-darwin-arm64.sig"
                && asset.size == signature_bytes.len() as u64
        }));
        let trust: RuntimeReleaseLock = serde_json::from_str(include_str!(
            "../tests/fixtures/real-dev3/runtime-release.lock.json"
        ))
        .unwrap();
        verify_signature(
            manifest_bytes,
            signature_bytes,
            &trust.signing_key_id,
            &trust.signing_public_key_pem,
        )
        .unwrap();
        let manifest: RuntimeManifest = serde_json::from_slice(manifest_bytes).unwrap();
        assert!(manifest.catalyst_package_version.is_none());
        let empty_files = manifest
            .files
            .iter()
            .filter(|file| file.length == 0)
            .collect::<Vec<_>>();
        assert_eq!(empty_files.len(), 4);
        assert!(empty_files.iter().all(|file| {
            file.sha256 == "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        }));
        validate_discovered_runtime_manifest(
            &manifest,
            release,
            RuntimePlatform::DarwinArm64,
            &trust,
        )
        .unwrap();
        assert_eq!(
            discovered_package_version(
                &manifest,
                trust.platform(RuntimePlatform::DarwinArm64).unwrap(),
            )
            .unwrap(),
            "0.1.0"
        );
    }

    #[test]
    fn real_runtime_metadata_is_platform_applicable_before_windowing() {
        let releases: Vec<GithubRelease> =
            serde_json::from_str(include_str!("../tests/fixtures/real-dev3/releases.json"))
                .unwrap();
        let runtime = releases
            .iter()
            .filter(|release| release.tag_name.starts_with(RUNTIME_TAG_PREFIX))
            .collect::<Vec<_>>();
        assert_eq!(
            runtime
                .iter()
                .filter(|release| runtime_release_applies(release, RuntimePlatform::WindowsX64))
                .map(|release| release.tag_name.as_str())
                .collect::<Vec<_>>(),
            ["runtime-v0.1.0-dev.1"]
        );
        assert!(runtime.iter().any(|release| {
            release.tag_name == "runtime-v0.1.0-dev.3"
                && runtime_release_applies(release, RuntimePlatform::DarwinArm64)
        }));
    }

    #[tokio::test]
    async fn partial_current_platform_runtime_release_fails_closed() {
        let fixture = DiscoveryFixture::start().await;
        fixture.mutate_releases(|releases| {
            releases[0]["assets"].as_array_mut().unwrap().truncate(1);
        });
        assert_eq!(
            discover_dev_release_pair(&fixture.request()).await,
            Err(DevUpdateError::CandidateInvalid)
        );
        assert_eq!(
            *fixture.requests.lock().unwrap(),
            ["/repos/acme/runtime/releases?per_page=100"]
        );
    }

    #[tokio::test]
    async fn signed_zero_length_file_requires_canonical_empty_digest_before_archive() {
        let invalid = DiscoveryFixture::start().await;
        invalid.replace_manifest(2, 3, "runtime-root", |manifest| {
            manifest["files"][0]["length"] = json!(0);
            manifest["files"][0]["sha256"] = json!("a".repeat(64));
        });
        assert_eq!(
            discover_dev_release_pair(&invalid.request()).await,
            Err(DevUpdateError::CandidateInvalid)
        );
        invalid.assert_no_large_downloads();

        let valid = DiscoveryFixture::start().await;
        valid.replace_manifest(2, 3, "runtime-root", |manifest| {
            manifest["files"][0]["length"] = json!(0);
            manifest["files"][0]["sha256"] =
                json!("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        });
        assert!(discover_dev_release_pair(&valid.request()).await.is_ok());
        valid.assert_no_large_downloads();
    }

    #[tokio::test]
    async fn discovery_rejects_missing_or_malformed_asset_digests_before_large_downloads() {
        for malformed in [None, Some("sha256:not-a-digest")] {
            let fixture = DiscoveryFixture::start().await;
            fixture.mutate_releases(|releases| {
                releases[0]["assets"][0]["digest"] = match malformed {
                    Some(value) => json!(value),
                    None => serde_json::Value::Null,
                };
            });

            assert_eq!(
                discover_dev_release_pair(&fixture.request()).await,
                Err(DevUpdateError::CandidateInvalid)
            );
            fixture.assert_no_large_downloads();
        }
    }

    #[tokio::test]
    async fn discovery_rejects_wrong_key_or_signature_before_large_downloads() {
        let wrong_key = DiscoveryFixture::start().await;
        wrong_key.replace_manifest(2, 3, "another-key", |_| {});
        assert_eq!(
            discover_dev_release_pair(&wrong_key.request()).await,
            Err(DevUpdateError::CandidateInvalid)
        );
        wrong_key.assert_no_large_downloads();

        let wrong_signature = DiscoveryFixture::start().await;
        let signing = SigningKey::from_bytes(&[12; 32]);
        let manifest = wrong_signature
            .responses
            .lock()
            .unwrap()
            .get("/repos/acme/runtime/releases/assets/2")
            .unwrap()
            .clone();
        wrong_signature
            .replace_signed_asset(3, discovery_signature("runtime-root", &signing, &manifest));
        assert_eq!(
            discover_dev_release_pair(&wrong_signature.request()).await,
            Err(DevUpdateError::CandidateInvalid)
        );
        wrong_signature.assert_no_large_downloads();
    }

    #[tokio::test]
    async fn discovery_rejects_strict_manifest_and_platform_failures() {
        let unknown_field = DiscoveryFixture::start().await;
        unknown_field.replace_manifest(2, 3, "runtime-root", |manifest| {
            manifest["unexpected"] = json!(true);
        });
        assert_eq!(
            discover_dev_release_pair(&unknown_field.request()).await,
            Err(DevUpdateError::CandidateInvalid)
        );
        unknown_field.assert_no_large_downloads();

        let malformed = DiscoveryFixture::start().await;
        malformed.replace_signed_asset(2, b"not-json\n".to_vec());
        let signing = SigningKey::from_bytes(&[11; 32]);
        malformed.replace_signed_asset(
            3,
            discovery_signature("runtime-root", &signing, b"not-json\n"),
        );
        assert_eq!(
            discover_dev_release_pair(&malformed.request()).await,
            Err(DevUpdateError::CandidateInvalid)
        );
        malformed.assert_no_large_downloads();

        let wrong_platform = DiscoveryFixture::start().await;
        wrong_platform.replace_manifest(2, 3, "runtime-root", |manifest| {
            manifest["platform"] = json!("darwin-arm64");
        });
        assert_eq!(
            discover_dev_release_pair(&wrong_platform.request()).await,
            Err(DevUpdateError::CandidateInvalid)
        );
        wrong_platform.assert_no_large_downloads();

        let unknown_skill_field = DiscoveryFixture::start().await;
        unknown_skill_field.replace_manifest(5, 6, "skills-root", |manifest| {
            manifest["unexpected"] = json!(true);
        });
        assert_eq!(
            discover_dev_release_pair(&unknown_skill_field.request()).await,
            Err(DevUpdateError::CandidateInvalid)
        );
        unknown_skill_field.assert_no_large_downloads();
    }

    #[tokio::test]
    async fn discovery_rejects_incompatible_authenticated_ranges() {
        for mutation in ["app", "protocol"] {
            let fixture = DiscoveryFixture::start().await;
            fixture.replace_manifest(5, 6, "skills-root", |manifest| match mutation {
                "app" => {
                    manifest["minimumAppServerVersion"] = json!("9.0.0");
                    manifest["maximumAppServerVersion"] = json!("10.0.0");
                }
                "protocol" => {
                    manifest["minimumPrivateProtocolVersion"] = json!(100);
                    manifest["maximumPrivateProtocolVersion"] = json!(101);
                }
                _ => unreachable!(),
            });
            assert_eq!(
                discover_dev_release_pair(&fixture.request()).await,
                Err(DevUpdateError::CompatiblePairMissing)
            );
            fixture.assert_no_large_downloads();
        }

        let bundle_format = DiscoveryFixture::start().await;
        bundle_format.replace_manifest(5, 6, "skills-root", |manifest| {
            manifest["bundleFormatVersion"] = json!(99);
        });
        assert_eq!(
            discover_dev_release_pair(&bundle_format.request()).await,
            Err(DevUpdateError::CandidateInvalid)
        );
        bundle_format.assert_no_large_downloads();
    }

    #[tokio::test]
    async fn discovery_rejects_unsafe_inputs_urls_and_oversized_documents() {
        let fixture = DiscoveryFixture::start().await;
        for repository in ["acme", "acme/runtime/extra", "../runtime", "acme/run time"] {
            let mut request = fixture.request();
            request.repository = repository.to_string();
            assert_eq!(
                discover_dev_release_pair(&request).await,
                Err(DevUpdateError::RequestInvalid)
            );
        }
        for api_base in [
            "http://example.com",
            "file:///tmp",
            "https://user@example.com",
        ] {
            let mut request = fixture.request();
            request.api_base = api_base.to_string();
            assert_eq!(
                discover_dev_release_pair(&request).await,
                Err(DevUpdateError::RequestInvalid)
            );
        }
        assert!(fixture.requests.lock().unwrap().is_empty());

        let unsafe_asset = DiscoveryFixture::start().await;
        unsafe_asset.mutate_releases(|releases| {
            releases[0]["assets"][1]["url"] =
                json!("https://evil.example/repos/acme/runtime/releases/assets/2");
        });
        assert_eq!(
            discover_dev_release_pair(&unsafe_asset.request()).await,
            Err(DevUpdateError::CandidateInvalid)
        );
        unsafe_asset.assert_no_large_downloads();

        let oversized = DiscoveryFixture::start().await;
        oversized.mutate_releases(|releases| {
            releases[0]["assets"][1]["size"] = json!(MAX_MANIFEST_BYTES + 1);
        });
        assert_eq!(
            discover_dev_release_pair(&oversized.request()).await,
            Err(DevUpdateError::CandidateInvalid)
        );
        assert_eq!(
            *oversized.requests.lock().unwrap(),
            ["/repos/acme/runtime/releases?per_page=100"]
        );
        oversized.assert_no_large_downloads();

        let oversized_signature = DiscoveryFixture::start().await;
        oversized_signature.mutate_releases(|releases| {
            releases[0]["assets"][2]["size"] = json!(MAX_SIGNATURE_BYTES + 1);
        });
        assert_eq!(
            discover_dev_release_pair(&oversized_signature.request()).await,
            Err(DevUpdateError::CandidateInvalid)
        );
        assert_eq!(
            *oversized_signature.requests.lock().unwrap(),
            [
                "/repos/acme/runtime/releases?per_page=100",
                "/repos/acme/runtime/releases/assets/2",
            ]
        );
        oversized_signature.assert_no_large_downloads();
    }

    #[tokio::test]
    async fn discovery_honors_named_draft_without_published_fallback() {
        let fixture = DiscoveryFixture::start().await;
        fixture.mutate_releases(|releases| {
            releases[0]["draft"] = json!(true);
            releases[0]["prerelease"] = json!(false);
            releases[0]["published_at"] = serde_json::Value::Null;
        });
        let mut request = fixture.request();
        request.draft_tag = Some("runtime-v0.1.0-dev.2".to_string());
        let pair = discover_dev_release_pair(&request).await.unwrap();
        assert_eq!(
            pair.runtime
                .platform(RuntimePlatform::WindowsX64)
                .unwrap()
                .release_tag,
            "runtime-v0.1.0-dev.2"
        );

        let missing = DiscoveryFixture::start().await;
        let mut request = missing.request();
        request.draft_tag = Some("runtime-v0.1.0-dev.99".to_string());
        assert_eq!(
            discover_dev_release_pair(&request).await,
            Err(DevUpdateError::CompatiblePairMissing)
        );
        assert_eq!(
            *missing.requests.lock().unwrap(),
            ["/repos/acme/runtime/releases?per_page=100"]
        );
    }

    #[tokio::test]
    async fn published_discovery_rejects_rollback_but_named_draft_can_opt_in() {
        let fixture = DiscoveryFixture::start().await;
        fixture.upgrade_runtime("0.1.0-dev.0");
        assert_eq!(
            discover_dev_release_pair(&fixture.request()).await,
            Err(DevUpdateError::RollbackRejected)
        );
        fixture.assert_no_large_downloads();

        fixture.mutate_releases(|releases| {
            releases[0]["draft"] = json!(true);
            releases[0]["prerelease"] = json!(false);
            releases[0]["published_at"] = serde_json::Value::Null;
        });
        let mut request = fixture.request();
        request.draft_tag = Some("runtime-v0.1.0-dev.0".to_string());
        assert_eq!(
            discover_dev_release_pair(&request)
                .await
                .unwrap()
                .runtime
                .platform(RuntimePlatform::WindowsX64)
                .unwrap()
                .runtime_version,
            "0.1.0-dev.0"
        );
    }

    #[tokio::test]
    async fn published_discovery_rejects_skill_sequence_below_trust_baseline() {
        let fixture = DiscoveryFixture::start().await;
        let mut request = fixture.request();
        request.skill_trust.release_id = "skills-v2026.07.13.3".to_string();
        request.skill_trust.release_sequence = 3;
        assert_eq!(
            discover_dev_release_pair(&request).await,
            Err(DevUpdateError::RollbackRejected)
        );
        fixture.assert_no_large_downloads();
    }

    #[tokio::test]
    async fn runtime_draft_does_not_exempt_published_skills_from_rollback_floor() {
        let fixture = DiscoveryFixture::start().await;
        fixture.mutate_releases(|releases| {
            releases[0]["draft"] = json!(true);
            releases[0]["published_at"] = serde_json::Value::Null;
        });
        let mut request = fixture.request();
        request.draft_tag = Some("runtime-v0.1.0-dev.2".to_string());
        request.skill_trust.release_id = "skills-v2026.07.13.3".to_string();
        request.skill_trust.release_sequence = 3;
        assert_eq!(
            discover_dev_release_pair(&request).await,
            Err(DevUpdateError::RollbackRejected)
        );
        fixture.assert_no_large_downloads();
    }

    #[tokio::test]
    async fn skills_draft_does_not_exempt_published_runtime_from_rollback_floor() {
        let fixture = DiscoveryFixture::start().await;
        fixture.upgrade_runtime("0.1.0-dev.0");
        fixture.mutate_releases(|releases| {
            releases[1]["draft"] = json!(true);
            releases[1]["published_at"] = serde_json::Value::Null;
        });
        let mut request = fixture.request();
        request.draft_tag = Some("skills-v2026.07.12.2".to_string());
        assert_eq!(
            discover_dev_release_pair(&request).await,
            Err(DevUpdateError::RollbackRejected)
        );
        fixture.assert_no_large_downloads();
    }

    #[tokio::test]
    async fn runtime_draft_keeps_active_skills_floor_and_pointer() {
        let fixture = DiscoveryFixture::start().await;
        fixture.upgrade_skills("skills-v2026.07.12.3", 3);
        let cache = tempfile::tempdir().unwrap();
        let mut request = fixture.request();
        request.cache_root = cache.path().to_path_buf();
        prepare_dev_runtime(request.clone(), |_| {}).await.unwrap();
        let pointer_path = cache.path().join("active-release.json");
        let pointer_before = fs::read(&pointer_path).unwrap();
        fixture.upgrade_skills("skills-v2026.07.12.2", 2);
        fixture.mutate_releases(|releases| {
            releases[0]["draft"] = json!(true);
            releases[0]["published_at"] = serde_json::Value::Null;
        });
        request.draft_tag = Some("runtime-v0.1.0-dev.2".to_string());
        fixture.requests.lock().unwrap().clear();
        assert_eq!(
            prepare_dev_runtime(request, |_| {}).await,
            Err(DevUpdateError::RollbackRejected)
        );
        assert_eq!(fs::read(pointer_path).unwrap(), pointer_before);
        fixture.assert_no_large_downloads();
    }

    #[tokio::test]
    async fn skills_draft_keeps_active_runtime_floor_and_pointer() {
        let fixture = DiscoveryFixture::start().await;
        fixture.upgrade_runtime("0.1.0-dev.3");
        let cache = tempfile::tempdir().unwrap();
        let mut request = fixture.request();
        request.cache_root = cache.path().to_path_buf();
        prepare_dev_runtime(request.clone(), |_| {}).await.unwrap();
        let pointer_path = cache.path().join("active-release.json");
        let pointer_before = fs::read(&pointer_path).unwrap();
        fixture.upgrade_runtime("0.1.0-dev.2");
        fixture.mutate_releases(|releases| {
            releases[1]["draft"] = json!(true);
            releases[1]["published_at"] = serde_json::Value::Null;
        });
        request.draft_tag = Some("skills-v2026.07.12.2".to_string());
        fixture.requests.lock().unwrap().clear();
        assert_eq!(
            prepare_dev_runtime(request, |_| {}).await,
            Err(DevUpdateError::RollbackRejected)
        );
        assert_eq!(fs::read(pointer_path).unwrap(), pointer_before);
        fixture.assert_no_large_downloads();
    }

    #[test]
    #[ignore = "subprocess helper"]
    fn file_lock_child_helper() {
        let cache = PathBuf::from(std::env::var("CATALYST_LOCK_TEST_CACHE").unwrap());
        let expected = std::env::var("CATALYST_LOCK_TEST_EXPECT").unwrap();
        let result = acquire_cache_update_lock_blocking(&cache, Duration::from_millis(120));
        assert_eq!(result.is_ok(), expected == "acquired");
    }

    #[test]
    fn cache_update_lock_is_cross_process_and_cache_scoped() {
        let cache = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let guard =
            acquire_cache_update_lock_blocking(cache.path(), Duration::from_secs(1)).unwrap();
        let other_guard =
            acquire_cache_update_lock_blocking(other.path(), Duration::from_millis(120)).unwrap();
        drop(other_guard);

        let run_child = |expected: &str| {
            std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--ignored",
                    "--exact",
                    "dev_update::tests::file_lock_child_helper",
                ])
                .env("CATALYST_LOCK_TEST_CACHE", cache.path())
                .env("CATALYST_LOCK_TEST_EXPECT", expected)
                .status()
                .unwrap()
        };
        assert!(run_child("blocked").success());
        drop(guard);
        assert!(run_child("acquired").success());
    }

    #[cfg(unix)]
    #[test]
    fn cache_update_lock_rejects_symlink_file() {
        use std::os::unix::fs::symlink;
        let cache = tempfile::tempdir().unwrap();
        let target = cache.path().join("target");
        fs::write(&target, b"").unwrap();
        symlink(target, cache.path().join(".dev-update.lock")).unwrap();
        assert!(
            acquire_cache_update_lock_blocking(cache.path(), Duration::from_millis(20)).is_err()
        );
    }

    #[cfg(unix)]
    #[test]
    fn cache_update_lock_rejects_fifo_without_blocking() {
        let cache = tempfile::tempdir().unwrap();
        assert!(
            std::process::Command::new("mkfifo")
                .arg(cache.path().join(".dev-update.lock"))
                .status()
                .unwrap()
                .success()
        );
        let started = std::time::Instant::now();
        assert!(
            acquire_cache_update_lock_blocking(cache.path(), Duration::from_millis(20)).is_err()
        );
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[cfg(unix)]
    #[test]
    fn cache_lease_rejects_lock_file_replacement_after_open() {
        let cache = tempfile::tempdir().unwrap();
        let lease =
            acquire_cache_update_lock_blocking(cache.path(), Duration::from_secs(1)).unwrap();
        let lock_path = cache.path().join(".dev-update.lock");
        fs::remove_file(&lock_path).unwrap();
        fs::write(lock_path, b"").unwrap();
        assert_eq!(lease.validate(), Err(DevUpdateError::PreparationFailed));
    }

    #[cfg(windows)]
    #[test]
    fn windows_path_and_open_handle_identities_match() {
        let cache = tempfile::tempdir().unwrap();
        let file_path = cache.path().join("identity");
        let file = fs::File::create(&file_path).unwrap();

        let directory_identity = path_identity(cache.path()).unwrap();
        let path_file_identity = path_identity(&file_path).unwrap();
        let opened_identity = opened_file_identity(&file).unwrap();

        assert_eq!(path_file_identity, opened_identity);
        assert_ne!(directory_identity, path_file_identity);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cache_root_replacement_at_checking_fails_before_discovery_or_replacement_touch() {
        let fixture = DiscoveryFixture::start().await;
        let base = tempfile::tempdir().unwrap();
        let cache = base.path().join("cache");
        let old = base.path().join("cache-old");
        let mut request = fixture.request();
        request.cache_root = cache.clone();
        let result = prepare_dev_runtime(request, |event| {
            if event == DevUpdateProgress::Checking {
                fs::rename(&cache, &old).unwrap();
                fs::create_dir(&cache).unwrap();
            }
        })
        .await;
        assert_eq!(result, Err(DevUpdateError::PreparationFailed));
        assert!(fixture.requests.lock().unwrap().is_empty());
        assert_eq!(fs::read_dir(&cache).unwrap().count(), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cache_root_replacement_before_activation_cannot_publish_pointer() {
        let fixture = DiscoveryFixture::start().await;
        let base = tempfile::tempdir().unwrap();
        let cache = base.path().join("cache");
        let old = base.path().join("cache-old");
        let mut request = fixture.request();
        request.cache_root = cache.clone();
        let result = prepare_dev_runtime(request, |event| {
            if event == DevUpdateProgress::Activating {
                fs::rename(&cache, &old).unwrap();
                fs::create_dir(&cache).unwrap();
            }
        })
        .await;
        assert_eq!(result, Err(DevUpdateError::PreparationFailed));
        assert!(!cache.join("active-release.json").exists());
        assert_eq!(fs::read_dir(&cache).unwrap().count(), 0);
        assert!(!old.join("active-release.json").exists());
    }

    #[tokio::test]
    async fn authenticated_active_floor_rejects_hidden_newer_release_without_pointer_change() {
        let fixture = DiscoveryFixture::start().await;
        let cache = tempfile::tempdir().unwrap();
        let mut request = fixture.request();
        request.cache_root = cache.path().to_path_buf();
        prepare_dev_runtime(request.clone(), |_| {}).await.unwrap();
        let pointer_path = cache.path().join("active-release.json");
        let pointer_before = fs::read(&pointer_path).unwrap();
        fixture.requests.lock().unwrap().clear();
        fixture.upgrade_runtime("0.1.0-dev.1");

        assert_eq!(
            prepare_dev_runtime(request, |_| {}).await,
            Err(DevUpdateError::RollbackRejected)
        );
        assert_eq!(fs::read(pointer_path).unwrap(), pointer_before);
        fixture.assert_no_large_downloads();
    }

    #[tokio::test]
    async fn oversized_sparse_active_manifest_fails_without_pointer_change_or_large_download() {
        let fixture = DiscoveryFixture::start().await;
        let cache = tempfile::tempdir().unwrap();
        let mut request = fixture.request();
        request.cache_root = cache.path().to_path_buf();
        prepare_dev_runtime(request.clone(), |_| {}).await.unwrap();
        let pointer_path = cache.path().join("active-release.json");
        let pointer_before = fs::read(&pointer_path).unwrap();
        let pointer: DevActiveRelease = serde_json::from_slice(&pointer_before).unwrap();
        let manifest_path = cache
            .path()
            .join("runtime")
            .join(pointer.runtime_content_id)
            .join("runtime-manifest.json");
        fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(manifest_path)
            .unwrap()
            .set_len(MAX_MANIFEST_BYTES + 1)
            .unwrap();
        fixture.requests.lock().unwrap().clear();

        assert_eq!(
            prepare_dev_runtime(request, |_| {}).await,
            Err(DevUpdateError::ActiveCacheInvalid)
        );
        assert_eq!(fs::read(pointer_path).unwrap(), pointer_before);
        fixture.assert_no_large_downloads();
    }

    #[tokio::test]
    async fn discovery_inherits_legacy_package_version_from_matching_semver_base() {
        let newer = DiscoveryFixture::start().await;
        newer.replace_manifest(2, 3, "runtime-root", |manifest| {
            manifest
                .as_object_mut()
                .unwrap()
                .remove("catalystPackageVersion");
        });
        let pair = discover_dev_release_pair(&newer.request()).await.unwrap();
        assert_eq!(
            pair.runtime
                .platform(RuntimePlatform::WindowsX64)
                .unwrap()
                .catalyst_package_version,
            "0.1.0"
        );

        let mismatch = DiscoveryFixture::start().await;
        mismatch.upgrade_runtime("0.2.0-dev.1");
        mismatch.replace_manifest(2, 3, "runtime-root", |manifest| {
            manifest
                .as_object_mut()
                .unwrap()
                .remove("catalystPackageVersion");
        });
        assert_eq!(
            discover_dev_release_pair(&mismatch.request()).await,
            Err(DevUpdateError::CandidateInvalid)
        );

        for field in [
            "privateProtocolVersion",
            "protocolSchemaDigest",
            "privateSkillBundleFormat",
        ] {
            let mismatch = DiscoveryFixture::start().await;
            mismatch.replace_manifest(2, 3, "runtime-root", |manifest| {
                manifest
                    .as_object_mut()
                    .unwrap()
                    .remove("catalystPackageVersion");
                manifest[field] = match field {
                    "protocolSchemaDigest" => json!("d".repeat(64)),
                    _ => json!(99),
                };
            });
            assert_eq!(
                discover_dev_release_pair(&mismatch.request()).await,
                Err(DevUpdateError::CandidateInvalid),
                "{field} mismatch must fail closed"
            );
        }
        newer.assert_no_large_downloads();

        let pinned = DiscoveryFixture::start().await;
        pinned.replace_manifest(2, 3, "runtime-root", |manifest| {
            manifest
                .as_object_mut()
                .unwrap()
                .remove("catalystPackageVersion");
        });
        let mut request = pinned.request();
        let placeholder = AssetLock {
            url: "https://example.invalid/pinned".to_string(),
            length: 1,
            sha256: "9".repeat(64),
        };
        request.runtime_trust.platforms = BTreeMap::from([(
            RuntimePlatform::WindowsX64,
            RuntimePlatformAssets {
                release_tag: "runtime-v0.1.0-dev.2".to_string(),
                runtime_version: "0.1.0-dev.2".to_string(),
                catalyst_package_version: "0.1.0".to_string(),
                codex_revision: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_string(),
                private_skill_bundle_format: 2,
                private_protocol_version: 37,
                protocol_schema_digest:
                    "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc".to_string(),
                source_commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
                archive: placeholder.clone(),
                manifest: placeholder.clone(),
                signature: placeholder,
            },
        )]);

        let pair = discover_dev_release_pair(&request).await.unwrap();
        assert_eq!(
            pair.runtime
                .platform(RuntimePlatform::WindowsX64)
                .unwrap()
                .catalyst_package_version,
            "0.1.0"
        );
    }

    #[tokio::test]
    async fn discovery_deadline_cancels_a_stalled_operation_promptly() {
        let started = std::time::Instant::now();
        let result = with_discovery_deadline(
            std::future::pending::<Result<(), DevUpdateError>>(),
            std::time::Duration::from_millis(5),
        )
        .await;

        assert_eq!(result, Err(DevUpdateError::DiscoveryFailed));
        // The deadline is 10ms; allow scheduler and cold-start variance while still proving that
        // the stalled response is cancelled promptly rather than waiting for the server.
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
    }

    #[tokio::test]
    async fn discovery_deadline_cancels_a_stalled_http_response() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().route(
            "/{*path}",
            get(|| async {
                std::future::pending::<()>().await;
                StatusCode::OK
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let fixture = DiscoveryFixture::start().await;
        let mut request = fixture.request();
        request.api_base = base_url;
        let limits = DiscoveryLimits {
            connect_timeout: Duration::from_secs(1),
            read_timeout: Duration::from_secs(1),
            request_timeout: Duration::from_secs(1),
            overall_timeout: Duration::from_millis(10),
        };
        let result = with_discovery_deadline(
            discover_dev_release_pair_inner(&request, limits),
            limits.overall_timeout,
        )
        .await;

        assert_eq!(result, Err(DevUpdateError::DiscoveryFailed));
        server.abort();
    }

    #[tokio::test]
    async fn discovery_bounds_large_release_history_to_the_latest_window() {
        let fixture = DiscoveryFixture::start().await;
        fixture.mutate_releases(|releases| {
            let runtime = releases[0].clone();
            for _ in 0..8 {
                releases.as_array_mut().unwrap().push(runtime.clone());
            }
            let outside = releases.as_array_mut().unwrap().last_mut().unwrap();
            outside["assets"][1]["url"] = json!(format!(
                "{}/repos/acme/runtime/releases/assets/99",
                fixture.base_url
            ));
            outside["assets"][1]["id"] = json!(99);
        });

        let pair = discover_dev_release_pair(&fixture.request()).await.unwrap();

        assert_eq!(
            pair.runtime
                .platform(RuntimePlatform::WindowsX64)
                .unwrap()
                .release_tag,
            "runtime-v0.1.0-dev.2"
        );
        let requests = fixture.requests.lock().unwrap();
        assert_eq!(requests.len(), 1 + MAX_RUNTIME_CANDIDATES * 2 + 1);
        assert!(!requests.iter().any(|request| request.ends_with("/99")));
    }

    #[tokio::test]
    async fn discovery_does_not_fall_back_when_the_newest_candidate_is_invalid() {
        let fixture = DiscoveryFixture::start().await;
        let invalid_signature = b"{\"keyId\":\"runtime-root\",\"signature\":\"AA\"}\n".to_vec();
        fixture.responses.lock().unwrap().insert(
            "/repos/acme/runtime/releases/assets/98".to_string(),
            invalid_signature.clone(),
        );
        fixture.mutate_releases(|releases| {
            let older = releases[0].clone();
            releases.as_array_mut().unwrap().push(older);
            releases[0]["assets"][2]["id"] = json!(98);
            releases[0]["assets"][2]["url"] = json!(format!(
                "{}/repos/acme/runtime/releases/assets/98",
                fixture.base_url
            ));
            releases[0]["assets"][2]["size"] = json!(invalid_signature.len());
            releases[0]["assets"][2]["digest"] =
                json!(format!("sha256:{}", discovery_sha256(&invalid_signature)));
        });

        assert_eq!(
            discover_dev_release_pair(&fixture.request()).await,
            Err(DevUpdateError::CandidateInvalid)
        );
        assert_eq!(
            *fixture.requests.lock().unwrap(),
            [
                "/repos/acme/runtime/releases?per_page=100",
                "/repos/acme/runtime/releases/assets/2",
                "/repos/acme/runtime/releases/assets/98",
            ]
        );
    }

    #[tokio::test]
    async fn skills_horizon_preserves_github_order_and_selects_signed_sequence() {
        let fixture = DiscoveryFixture::start().await;
        let signing = SigningKey::from_bytes(&[11; 32]);
        let mut skill_releases = Vec::new();
        for sequence in (2_u64..=10).rev() {
            let tag = format!("skills-v2026.07.12.{sequence}");
            let manifest = discovery_json(json!({
                "schemaVersion": 2, "releaseId": tag, "releaseSequence": sequence,
                "createdAt": "2026-07-12T00:00:00Z", "bundleFormatVersion": 2,
                "bundleLength": 2048, "bundleSha256": "e".repeat(64),
                "packageCount": 1, "minimumAppServerVersion": "0.1.0",
                "maximumAppServerVersion": "0.2.0", "minimumPrivateProtocolVersion": 37,
                "maximumPrivateProtocolVersion": 37
            }));
            let signature = discovery_signature("skills-root", &signing, &manifest);
            let manifest_id = 200 + sequence * 2;
            let signature_id = manifest_id + 1;
            let url = |id| {
                format!(
                    "{}/repos/acme/runtime/releases/assets/{id}",
                    fixture.base_url
                )
            };
            fixture.responses.lock().unwrap().insert(
                format!("/repos/acme/runtime/releases/assets/{manifest_id}"),
                manifest.clone(),
            );
            fixture.responses.lock().unwrap().insert(
                format!("/repos/acme/runtime/releases/assets/{signature_id}"),
                signature.clone(),
            );
            skill_releases.push(json!({
                "tag_name": tag, "draft": false, "prerelease": true,
                "published_at": "2026-07-12T00:00:00Z", "assets": [
                    {"id":4,"name":"private-skills.bundle","size":2048,"digest":format!("sha256:{}", "e".repeat(64)),"url":url(4)},
                    {"id":manifest_id,"name":"private-skills-manifest.json","size":manifest.len(),"digest":format!("sha256:{}",discovery_sha256(&manifest)),"url":url(manifest_id)},
                    {"id":signature_id,"name":"private-skills-manifest.sig","size":signature.len(),"digest":format!("sha256:{}",discovery_sha256(&signature)),"url":url(signature_id)}
                ]
            }));
        }
        fixture.mutate_releases(|releases| {
            releases.as_array_mut().unwrap().truncate(1);
            releases.as_array_mut().unwrap().extend(skill_releases);
        });

        let pair = discover_dev_release_pair(&fixture.request()).await.unwrap();
        assert_eq!(pair.skills.release_sequence, 10);
        let requests = fixture.requests.lock().unwrap();
        assert!(requests.iter().any(|request| request.ends_with("/220")));
        assert!(!requests.iter().any(|request| request.ends_with("/204")));
        assert_eq!(requests.len(), 1 + 2 + MAX_SKILL_CANDIDATES);
    }

    #[test]
    fn redirect_policy_rejects_scheme_downgrade_and_untrusted_origins() {
        let api = reqwest::Url::parse("https://api.github.com").unwrap();
        let source =
            reqwest::Url::parse("https://api.github.com/repos/acme/runtime/releases/assets/123")
                .unwrap();
        let downgrade =
            reqwest::Url::parse("http://api.github.com:443/repos/acme/runtime").unwrap();
        let untrusted = reqwest::Url::parse("https://internal.example/secret").unwrap();
        let github_asset =
            reqwest::Url::parse("https://release-assets.githubusercontent.com/object").unwrap();

        assert!(!redirect_target_is_allowed(&api, &source, &downgrade));
        assert!(!redirect_target_is_allowed(&api, &source, &untrusted));
        assert!(redirect_target_is_allowed(&api, &source, &github_asset));
    }

    #[tokio::test]
    async fn cross_origin_redirect_is_rejected_without_transmitting_bearer() {
        let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_url = format!("http://{}", target.local_addr().unwrap());
        let source = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let source_url = format!("http://{}", source.local_addr().unwrap());
        let redirect_location = target_url.clone();
        let app = Router::new().route(
            "/",
            get(move || {
                let redirect_location = redirect_location.clone();
                async move {
                    (
                        StatusCode::FOUND,
                        [(axum::http::header::LOCATION, redirect_location)],
                    )
                }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(source, app).await.unwrap() });
        let api = reqwest::Url::parse(&source_url).unwrap();
        let client = github_client("fixture-secret", &api, DiscoveryLimits::default()).unwrap();

        assert!(client.get(format!("{source_url}/")).send().await.is_err());
        assert!(
            tokio::time::timeout(Duration::from_millis(25), target.accept())
                .await
                .is_err()
        );
        server.abort();
    }

    fn release(
        tag: &str,
        draft: bool,
        prerelease: bool,
        published: bool,
        assets: &[&str],
    ) -> GithubRelease {
        GithubRelease {
            tag_name: tag.to_string(),
            draft,
            prerelease,
            published_at: published.then(|| "2026-07-12T08:00:00Z".to_string()),
            assets: assets
                .iter()
                .enumerate()
                .map(|(index, name)| GithubAsset {
                    id: 470_000_000 + index as u64,
                    name: (*name).to_string(),
                    size: 1024 + index as u64,
                    digest: Some(format!("sha256:{}", "a".repeat(64))),
                    url: format!(
                        "https://api.github.com/repos/acme/runtime/releases/assets/{index}"
                    ),
                })
                .collect(),
        }
    }

    fn runtime(
        tag: &str,
        version: &str,
        platform: RuntimePlatform,
        trust: &RuntimeReleaseLock,
    ) -> DevReleaseCandidate {
        let trust = trust.platform(platform).unwrap();
        let platform_name = match platform {
            RuntimePlatform::WindowsX64 => "windows-x64",
            RuntimePlatform::DarwinArm64 => "darwin-arm64",
            RuntimePlatform::DarwinX64 => "darwin-x64",
        };
        let stem = format!("catalyst-runtime-{platform_name}-{version}");
        DevReleaseCandidate {
            release: release(
                tag,
                false,
                true,
                true,
                &[
                    &format!("{stem}.zip"),
                    &format!("runtime-manifest-{platform_name}.json"),
                    &format!("runtime-manifest-{platform_name}.sig"),
                ],
            ),
            kind: DevReleaseKind::Runtime {
                runtime_version: version.to_string(),
                platform,
                catalyst_package_version: trust.catalyst_package_version.clone(),
                source_commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
                codex_revision: trust.codex_revision.clone(),
                private_skill_bundle_format: trust.private_skill_bundle_format,
                private_protocol_version: trust.private_protocol_version,
                protocol_schema_digest: trust.protocol_schema_digest.clone(),
            },
        }
    }

    fn skills(tag: &str, sequence: u64, trust: &SkillReleaseLock) -> DevReleaseCandidate {
        DevReleaseCandidate {
            release: release(
                tag,
                false,
                true,
                true,
                &[
                    "private-skills.bundle",
                    "private-skills-manifest.json",
                    "private-skills-manifest.sig",
                ],
            ),
            kind: DevReleaseKind::Skills {
                release_id: tag.to_string(),
                release_sequence: sequence,
                bundle_format_version: trust.bundle_format_version,
                minimum_app_server_version: "0.1.0-dev.1".to_string(),
                maximum_app_server_version: "1.0.0".to_string(),
                minimum_private_protocol_version: trust.minimum_private_protocol_version,
                maximum_private_protocol_version: trust.maximum_private_protocol_version,
            },
        }
    }

    fn trusts() -> (RuntimeReleaseLock, SkillReleaseLock) {
        (
            serde_json::from_str(include_str!("../tests/fixtures/runtime-lock.json")).unwrap(),
            serde_json::from_str(include_str!("../tests/fixtures/skill-lock.json")).unwrap(),
        )
    }

    #[test]
    fn selects_newest_compatible_published_prereleases_and_ignores_drafts() {
        let (runtime_trust, skill_trust) = trusts();

        for platform in [RuntimePlatform::WindowsX64, RuntimePlatform::DarwinArm64] {
            let mut candidates = vec![
                runtime(
                    "runtime-v0.1.0-dev.1",
                    "0.1.0-dev.1",
                    platform,
                    &runtime_trust,
                ),
                runtime(
                    "runtime-v0.1.0-dev.2",
                    "0.1.0-dev.2",
                    platform,
                    &runtime_trust,
                ),
                skills("skills-v2026.07.12.10", 2, &skill_trust),
                skills("skills-v2026.07.12.2", 3, &skill_trust),
            ];

            let mut draft = runtime(
                "runtime-v0.1.0-dev.9",
                "0.1.0-dev.9",
                platform,
                &runtime_trust,
            );
            draft.release.draft = true;
            draft.release.published_at = None;
            candidates.push(draft);

            let mut stable = runtime("runtime-v0.2.0", "0.2.0", platform, &runtime_trust);
            stable.release.prerelease = true;
            candidates.push(stable);

            let mut unpublished = skills("skills-v2026.07.13.1", 99, &skill_trust);
            unpublished.release.published_at = None;
            candidates.push(unpublished);

            let selected =
                select_dev_release_pair(&candidates, platform, None, &runtime_trust, &skill_trust)
                    .unwrap();

            assert_eq!(selected.runtime.release.tag_name, "runtime-v0.1.0-dev.2");
            assert_eq!(selected.skills.release.tag_name, "skills-v2026.07.12.2");
        }
    }

    #[test]
    fn fails_when_no_published_compatible_pair_exists() {
        let (runtime_trust, skill_trust) = trusts();
        let mut candidates = vec![
            runtime(
                "runtime-v0.1.0-dev.2",
                "0.1.0-dev.2",
                RuntimePlatform::WindowsX64,
                &runtime_trust,
            ),
            skills("skills-v2026.07.12.2", 2, &skill_trust),
        ];
        if let DevReleaseKind::Skills {
            minimum_app_server_version,
            maximum_app_server_version,
            ..
        } = &mut candidates[1].kind
        {
            *minimum_app_server_version = "9.0.0".to_string();
            *maximum_app_server_version = "10.0.0".to_string();
        }

        let error = select_dev_release_pair(
            &candidates,
            RuntimePlatform::WindowsX64,
            None,
            &runtime_trust,
            &skill_trust,
        )
        .unwrap_err();
        assert_eq!(error.code(), "dev_release_compatible_pair_missing");

        let error = select_dev_release_pair(
            &candidates,
            RuntimePlatform::DarwinX64,
            None,
            &runtime_trust,
            &skill_trust,
        )
        .unwrap_err();
        assert_eq!(error.code(), "dev_release_platform_unsupported");
    }

    #[test]
    fn selects_named_runtime_draft_with_published_compatible_skills() {
        let (runtime_trust, skill_trust) = trusts();
        let mut named_draft = runtime(
            "runtime-v0.1.0-dev.9",
            "0.1.0-dev.9",
            RuntimePlatform::WindowsX64,
            &runtime_trust,
        );
        named_draft.release.draft = true;
        named_draft.release.published_at = None;
        let candidates = vec![
            runtime(
                "runtime-v0.1.0-dev.2",
                "0.1.0-dev.2",
                RuntimePlatform::WindowsX64,
                &runtime_trust,
            ),
            skills("skills-v2026.07.12.2", 2, &skill_trust),
            named_draft,
        ];

        let selected = select_dev_release_pair(
            &candidates,
            RuntimePlatform::WindowsX64,
            Some("runtime-v0.1.0-dev.9"),
            &runtime_trust,
            &skill_trust,
        )
        .unwrap();

        assert_eq!(selected.runtime.release.tag_name, "runtime-v0.1.0-dev.9");
        assert_eq!(selected.skills.release.tag_name, "skills-v2026.07.12.2");
    }

    #[test]
    fn selects_named_skills_draft_with_published_compatible_runtime() {
        let (runtime_trust, skill_trust) = trusts();
        let mut named_draft = skills("skills-v2026.07.13.1", 10, &skill_trust);
        named_draft.release.draft = true;
        named_draft.release.published_at = None;
        let candidates = vec![
            runtime(
                "runtime-v0.1.0-dev.2",
                "0.1.0-dev.2",
                RuntimePlatform::WindowsX64,
                &runtime_trust,
            ),
            skills("skills-v2026.07.12.2", 2, &skill_trust),
            named_draft,
        ];

        let selected = select_dev_release_pair(
            &candidates,
            RuntimePlatform::WindowsX64,
            Some("skills-v2026.07.13.1"),
            &runtime_trust,
            &skill_trust,
        )
        .unwrap();

        assert_eq!(selected.runtime.release.tag_name, "runtime-v0.1.0-dev.2");
        assert_eq!(selected.skills.release.tag_name, "skills-v2026.07.13.1");
    }

    #[test]
    fn missing_incompatible_or_unknown_named_draft_does_not_fall_back() {
        let (runtime_trust, skill_trust) = trusts();
        let published = vec![
            runtime(
                "runtime-v0.1.0-dev.2",
                "0.1.0-dev.2",
                RuntimePlatform::WindowsX64,
                &runtime_trust,
            ),
            skills("skills-v2026.07.12.2", 2, &skill_trust),
        ];

        let missing_error = select_dev_release_pair(
            &published,
            RuntimePlatform::WindowsX64,
            Some("runtime-v0.1.0-dev.10"),
            &runtime_trust,
            &skill_trust,
        )
        .unwrap_err();
        assert_eq!(missing_error.code(), "dev_release_compatible_pair_missing");

        let unknown_error = select_dev_release_pair(
            &published,
            RuntimePlatform::WindowsX64,
            Some("latest"),
            &runtime_trust,
            &skill_trust,
        )
        .unwrap_err();
        assert_eq!(unknown_error.code(), "dev_release_compatible_pair_missing");

        let mut incompatible_draft = runtime(
            "runtime-v0.1.0-dev.9",
            "0.1.0-dev.9",
            RuntimePlatform::WindowsX64,
            &runtime_trust,
        );
        incompatible_draft.release.draft = true;
        incompatible_draft.release.published_at = None;
        if let DevReleaseKind::Runtime {
            protocol_schema_digest,
            ..
        } = &mut incompatible_draft.kind
        {
            *protocol_schema_digest = "b".repeat(64);
        }
        let mut candidates = published;
        candidates.push(incompatible_draft);
        let incompatible_error = select_dev_release_pair(
            &candidates,
            RuntimePlatform::WindowsX64,
            Some("runtime-v0.1.0-dev.9"),
            &runtime_trust,
            &skill_trust,
        )
        .unwrap_err();
        assert_eq!(
            incompatible_error.code(),
            "dev_release_compatible_pair_missing"
        );
    }

    #[test]
    fn rejects_malformed_or_mismatched_runtime_candidate_metadata() {
        let (runtime_trust, skill_trust) = trusts();
        type Mutation = Box<dyn Fn(&mut DevReleaseCandidate)>;
        let cases: Vec<(&str, Mutation)> = vec![
            (
                "missing required asset",
                Box::new(|candidate| {
                    candidate
                        .release
                        .assets
                        .retain(|asset| asset.name != "runtime-manifest-windows-x64.sig");
                }),
            ),
            (
                "tag and manifest version mismatch",
                Box::new(|candidate| {
                    candidate.release.tag_name = "runtime-v0.1.0-dev.3".to_string();
                }),
            ),
            (
                "wrong platform",
                Box::new(|candidate| {
                    if let DevReleaseKind::Runtime { platform, .. } = &mut candidate.kind {
                        *platform = RuntimePlatform::DarwinArm64;
                    }
                }),
            ),
            (
                "malformed digest",
                Box::new(|candidate| {
                    candidate.release.assets[0].digest = Some("sha256:not-a-digest".to_string());
                }),
            ),
            (
                "malformed URL",
                Box::new(|candidate| {
                    candidate.release.assets[0].url = "file:///tmp/runtime.zip".to_string();
                }),
            ),
            (
                "malformed timestamp",
                Box::new(|candidate| {
                    candidate.release.published_at = Some("yesterday".to_string());
                }),
            ),
        ];

        for (case, mutate) in cases {
            let mut runtime = runtime(
                "runtime-v0.1.0-dev.2",
                "0.1.0-dev.2",
                RuntimePlatform::WindowsX64,
                &runtime_trust,
            );
            mutate(&mut runtime);
            let candidates = vec![runtime, skills("skills-v2026.07.12.2", 2, &skill_trust)];

            let error = select_dev_release_pair(
                &candidates,
                RuntimePlatform::WindowsX64,
                None,
                &runtime_trust,
                &skill_trust,
            )
            .expect_err(case);
            assert_eq!(
                error.code(),
                "dev_release_compatible_pair_missing",
                "{case}"
            );
        }
    }

    #[test]
    fn orders_runtime_prereleases_by_semver_not_lexically() {
        let (runtime_trust, skill_trust) = trusts();
        let candidates = vec![
            runtime(
                "runtime-v0.1.0-dev.2",
                "0.1.0-dev.2",
                RuntimePlatform::WindowsX64,
                &runtime_trust,
            ),
            runtime(
                "runtime-v0.1.0-dev.10",
                "0.1.0-dev.10",
                RuntimePlatform::WindowsX64,
                &runtime_trust,
            ),
            skills("skills-v2026.07.12.2", 2, &skill_trust),
        ];

        let selected = select_dev_release_pair(
            &candidates,
            RuntimePlatform::WindowsX64,
            None,
            &runtime_trust,
            &skill_trust,
        )
        .unwrap();

        assert_eq!(selected.runtime.release.tag_name, "runtime-v0.1.0-dev.10");
    }

    #[test]
    fn public_contracts_redact_tokens_and_serialize_camel_case() {
        let (runtime_trust, skill_trust) = trusts();
        let request = DevUpdateRequest {
            repository: "acme/catalyst-runtime".to_string(),
            api_base: "https://api.github.com".to_string(),
            token: "github_pat_super_secret".to_string(),
            draft_tag: None,
            platform: RuntimePlatform::WindowsX64,
            cache_root: PathBuf::from(".runtime"),
            runtime_trust,
            skill_trust,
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
        let json = serde_json::to_value(prepared).unwrap();
        assert_eq!(json["runtimeVersion"], "0.1.0-dev.2");
        assert_eq!(json["skillReleaseId"], "skills-v2026.07.12.2");
        assert_eq!(
            DevUpdateError::CompatiblePairMissing.to_string(),
            "no compatible Runtime and Skill release pair exists"
        );
    }
}

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use reqwest::header::{CONTENT_LENGTH, CONTENT_RANGE, RANGE, RETRY_AFTER};
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::io::AsyncWriteExt;
use zip::ZipArchive;

use crate::{
    DesktopComponentName, DesktopRuntimeComponent, DesktopRuntimeSelection, RuntimePlatform,
};

const COMPONENT_MANIFEST_NAME: &str = "component-manifest.json";
const COMPLETION_NAME: &str = "completion.json";
const PARTIAL_STATE_NAME: &str = ".partial-state.json";
const MAX_COMPONENT_MANIFEST_BYTES: u64 = 8 * 1024 * 1024;
const PARTIAL_MAX_AGE_SECONDS: u64 = 24 * 60 * 60;
const LEASE_MAX_AGE_SECONDS: u64 = 7 * 24 * 60 * 60;
const DOWNLOAD_MAX_ATTEMPTS: usize = 4;
const DOWNLOAD_STALL_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_RETRY_BASE_DELAY: Duration = Duration::from_millis(250);
const DOWNLOAD_RETRY_MAX_DELAY: Duration = Duration::from_secs(30);
const DOWNLOAD_PROGRESS_INTERVAL: Duration = Duration::from_millis(250);
const INSTALL_FREE_SPACE_RESERVE_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct DesktopRuntimeInstallRequest {
    pub selection: DesktopRuntimeSelection,
    pub runtime_root: PathBuf,
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesktopRuntimeResolution {
    pub schema_version: u32,
    pub platform: RuntimePlatform,
    pub lock_digest: String,
    pub component_set_id: String,
    pub components: BTreeMap<DesktopComponentName, PathBuf>,
    pub resolution_path: PathBuf,
    pub lease_path: PathBuf,
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DesktopRuntimeProgress {
    Plan {
        components: Vec<DesktopComponentName>,
        total_bytes: u64,
    },
    ComponentStarted {
        component: DesktopComponentName,
    },
    DownloadProgress {
        component: DesktopComponentName,
        completed_bytes: u64,
        total_bytes: u64,
    },
    ComponentReady {
        component: DesktopComponentName,
        path: PathBuf,
    },
    Completed {
        resolution: DesktopRuntimeResolution,
    },
    Failed {
        code: String,
    },
}

#[derive(Clone, Copy, Debug, Error, Eq, PartialEq)]
pub enum DesktopRuntimeInstallError {
    #[error("desktop Runtime download failed")]
    Download,
    #[error("desktop Runtime archive integrity check failed")]
    Integrity,
    #[error("desktop Runtime archive is unsafe")]
    ArchiveUnsafe,
    #[error("desktop Runtime component manifest is invalid")]
    ManifestInvalid,
    #[error("desktop Runtime cache operation failed")]
    Io,
    #[error("desktop Runtime installation needs more free disk space")]
    InsufficientSpace,
}

impl DesktopRuntimeInstallError {
    pub const fn code(self) -> &'static str {
        match self {
            Self::Download => "desktop_runtime_download_failed",
            Self::Integrity => "desktop_runtime_integrity_failed",
            Self::ArchiveUnsafe => "desktop_runtime_archive_unsafe",
            Self::ManifestInvalid => "desktop_runtime_manifest_invalid",
            Self::Io => "desktop_runtime_cache_failed",
            Self::InsufficientSpace => "desktop_runtime_insufficient_space",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ComponentManifest {
    schema_version: u32,
    component: DesktopComponentName,
    platform: RuntimePlatform,
    files: Vec<ComponentManifestFile>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ComponentManifestFile {
    path: String,
    length: u64,
    sha256: String,
    executable: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ComponentCompletion {
    schema_version: u32,
    component: DesktopComponentName,
    content_id: String,
    archive_sha256: String,
    lock_digest: String,
    file_count: u64,
    unpacked_length: u64,
    created_at_unix_seconds: u64,
}

struct DesktopRuntimeCacheLock {
    _file: File,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopRuntimeLease<'a> {
    schema_version: u32,
    process_id: u32,
    created_at_unix_seconds: u64,
    lock_digest: &'a str,
    components: BTreeMap<DesktopComponentName, &'a str>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CacheAgeDocument {
    created_at_unix_seconds: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedLease {
    created_at_unix_seconds: u64,
    components: BTreeMap<DesktopComponentName, String>,
}

pub async fn install_desktop_runtime_with_progress<F>(
    request: DesktopRuntimeInstallRequest,
    mut progress: F,
) -> Result<DesktopRuntimeResolution, DesktopRuntimeInstallError>
where
    F: FnMut(DesktopRuntimeProgress),
{
    let result = install_desktop_runtime_inner(&request, &mut progress).await;
    match result {
        Ok(resolution) => {
            progress(DesktopRuntimeProgress::Completed {
                resolution: resolution.clone(),
            });
            Ok(resolution)
        }
        Err(error) => {
            progress(DesktopRuntimeProgress::Failed {
                code: error.code().to_owned(),
            });
            Err(error)
        }
    }
}

async fn install_desktop_runtime_inner<F>(
    request: &DesktopRuntimeInstallRequest,
    progress: &mut F,
) -> Result<DesktopRuntimeResolution, DesktopRuntimeInstallError>
where
    F: FnMut(DesktopRuntimeProgress),
{
    let total_bytes = request
        .selection
        .components
        .iter()
        .try_fold(0_u64, |total, component| {
            total.checked_add(component.length)
        })
        .ok_or(DesktopRuntimeInstallError::ManifestInvalid)?;
    progress(DesktopRuntimeProgress::Plan {
        components: request
            .selection
            .components
            .iter()
            .map(|component| component.name)
            .collect(),
        total_bytes,
    });

    let _cache_lock = acquire_desktop_runtime_lock(&request.runtime_root).await?;
    let runtime_root =
        fs::canonicalize(&request.runtime_root).map_err(|_| DesktopRuntimeInstallError::Io)?;
    garbage_collect_download_cache(&runtime_root, &request.selection, unix_seconds_now()?)?;

    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(30 * 60))
        .build()
        .map_err(|_| DesktopRuntimeInstallError::Download)?;
    let mut components = BTreeMap::new();
    for component in &request.selection.components {
        progress(DesktopRuntimeProgress::ComponentStarted {
            component: component.name,
        });
        let path = install_component(
            &client,
            &runtime_root,
            &request.selection,
            component,
            progress,
        )
        .await?;
        progress(DesktopRuntimeProgress::ComponentReady {
            component: component.name,
            path: path.clone(),
        });
        components.insert(component.name, path);
    }
    let lease_components = components
        .iter()
        .filter_map(|(name, path)| {
            path.file_name()
                .and_then(|value| value.to_str())
                .map(|cache_id| (*name, cache_id.to_owned()))
        })
        .collect();
    let lease_path = create_runtime_lease(&runtime_root, &request.selection, lease_components)?;
    let resolution = DesktopRuntimeResolution {
        schema_version: 2,
        platform: request.selection.platform,
        lock_digest: request.selection.lock_digest.clone(),
        component_set_id: request.selection.component_set_id.clone(),
        components,
        resolution_path: runtime_root.join("resolution.json"),
        lease_path,
    };
    write_resolution(&runtime_root, &resolution)?;
    garbage_collect_desktop_runtime_cache(&runtime_root, &request.selection, unix_seconds_now()?)?;
    Ok(resolution)
}

async fn install_component<F>(
    client: &Client,
    runtime_root: &Path,
    selection: &DesktopRuntimeSelection,
    component: &DesktopRuntimeComponent,
    progress: &mut F,
) -> Result<PathBuf, DesktopRuntimeInstallError>
where
    F: FnMut(DesktopRuntimeProgress),
{
    let component_parent = runtime_root
        .join("components")
        .join(component.name.as_str());
    tokio::fs::create_dir_all(&component_parent)
        .await
        .map_err(|_| DesktopRuntimeInstallError::Io)?;
    let target = component_parent.join(component_cache_id(component));
    // A completion marker matching this exact version means the component was fully installed
    // before; capture that before removing the invalid target so a post-completion corruption is
    // told apart from a first install.
    let was_completed =
        target.join(COMPLETION_NAME).is_file() && verify_completion(&target, component).is_ok();
    if was_completed && verify_component_tree(&target, selection, component).is_ok() {
        return Ok(target);
    }
    remove_invalid_component_target(
        runtime_root,
        component.name,
        component_cache_id(component),
        &target,
    )?;

    let downloads = runtime_root.join(".downloads");
    tokio::fs::create_dir_all(&downloads)
        .await
        .map_err(|_| DesktopRuntimeInstallError::Io)?;
    let archive = downloads.join(format!("{}.zip", component.sha256));
    let archive_ready = archive.is_file()
        && verify_regular_file(&archive, component.length, &component.sha256).is_ok();
    let partial_promoted = !archive_ready && promote_complete_partial(component, &archive).await?;
    // A component that was fully installed but no longer verifies, with no locally verified archive
    // to re-extract from, was tampered with or corrupted after completion. Fail closed as an
    // integrity error rather than trusting a network re-fetch to "repair" a completed install.
    if was_completed && !archive_ready && !partial_promoted {
        return Err(DesktopRuntimeInstallError::Integrity);
    }
    ensure_install_space(&downloads, component, archive_ready || partial_promoted)?;
    if !archive_ready && !partial_promoted {
        if let Err(error) = download_component(client, component, &archive, progress).await {
            if let Some(previous) =
                find_verified_previous_component(&component_parent, component, selection.platform)
            {
                tracing::warn!(
                    component = ?component.name,
                    path = %previous.display(),
                    download_error = ?error,
                    "desktop Runtime download failed; using the verified previous component"
                );
                return Ok(previous);
            }
            return Err(error);
        }
    }

    let temp = tempfile::Builder::new()
        .prefix(&format!(".partial-{}-", component.content_id))
        .tempdir_in(&component_parent)
        .map_err(|_| DesktopRuntimeInstallError::Io)?;
    let temp_path = temp.path().to_path_buf();
    let partial_state = CacheAgeDocument {
        created_at_unix_seconds: unix_seconds_now()?,
    };
    write_new_file(
        &temp.path().join(PARTIAL_STATE_NAME),
        &serde_json::to_vec(&partial_state).map_err(|_| DesktopRuntimeInstallError::Io)?,
    )?;
    let archive_for_extract = archive.clone();
    let component_for_extract = component.clone();
    tokio::task::spawn_blocking(move || {
        extract_archive(&archive_for_extract, &temp_path, &component_for_extract)
    })
    .await
    .map_err(|_| DesktopRuntimeInstallError::Io)??;
    fs::remove_file(temp.path().join(PARTIAL_STATE_NAME))
        .map_err(|_| DesktopRuntimeInstallError::Io)?;
    verify_component_tree(temp.path(), selection, component)?;
    let completion = ComponentCompletion {
        schema_version: 2,
        component: component.name,
        content_id: component.content_id.clone(),
        archive_sha256: component.sha256.clone(),
        lock_digest: selection.lock_digest.clone(),
        file_count: component.file_count,
        unpacked_length: component.unpacked_length,
        created_at_unix_seconds: unix_seconds_now()?,
    };
    let completion_bytes =
        serde_json::to_vec_pretty(&completion).map_err(|_| DesktopRuntimeInstallError::Io)?;
    write_new_file(&temp.path().join(COMPLETION_NAME), &completion_bytes)?;
    let published = temp.keep();
    fs::rename(&published, &target).map_err(|_| DesktopRuntimeInstallError::Io)?;
    Ok(target)
}

fn ensure_install_space(
    downloads: &Path,
    component: &DesktopRuntimeComponent,
    archive_ready: bool,
) -> Result<(), DesktopRuntimeInstallError> {
    let download_bytes = if archive_ready {
        0
    } else {
        let partial = downloads.join(format!("{}.zip.partial", component.sha256));
        let present = fs::metadata(partial)
            .map(|metadata| metadata.len())
            .unwrap_or(0);
        if present <= component.length {
            component.length - present
        } else {
            component.length
        }
    };
    let required = download_bytes
        .checked_add(component.unpacked_length)
        .and_then(|bytes| bytes.checked_add(INSTALL_FREE_SPACE_RESERVE_BYTES))
        .ok_or(DesktopRuntimeInstallError::ManifestInvalid)?;
    let available = fs2::available_space(downloads).map_err(|_| DesktopRuntimeInstallError::Io)?;
    if available < required {
        return Err(DesktopRuntimeInstallError::InsufficientSpace);
    }
    Ok(())
}

fn remove_invalid_component_target(
    runtime_root: &Path,
    component_name: DesktopComponentName,
    content_id: &str,
    target: &Path,
) -> Result<(), DesktopRuntimeInstallError> {
    let metadata = match fs::symlink_metadata(target) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(DesktopRuntimeInstallError::Io),
    };
    let active = read_active_leases(runtime_root, unix_seconds_now()?)?;
    if active
        .get(&component_name)
        .is_some_and(|contents| contents.contains(content_id))
    {
        return Err(DesktopRuntimeInstallError::ManifestInvalid);
    }
    if metadata.file_type().is_symlink() || metadata.is_file() {
        fs::remove_file(target).map_err(|_| DesktopRuntimeInstallError::Io)?;
    } else if metadata.is_dir() {
        fs::remove_dir_all(target).map_err(|_| DesktopRuntimeInstallError::Io)?;
    } else {
        return Err(DesktopRuntimeInstallError::Io);
    }
    Ok(())
}

async fn promote_complete_partial(
    component: &DesktopRuntimeComponent,
    archive: &Path,
) -> Result<bool, DesktopRuntimeInstallError> {
    let partial = archive.with_extension("zip.partial");
    let metadata = match tokio::fs::symlink_metadata(&partial).await {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err(DesktopRuntimeInstallError::Io),
    };
    if !metadata.file_type().is_file() || metadata.len() != component.length {
        return Ok(false);
    }
    let verify_path = partial.clone();
    let expected_length = component.length;
    let expected_sha256 = component.sha256.clone();
    let valid = tokio::task::spawn_blocking(move || {
        verify_regular_file(&verify_path, expected_length, &expected_sha256).is_ok()
    })
    .await
    .map_err(|_| DesktopRuntimeInstallError::Io)?;
    if !valid {
        tokio::fs::remove_file(&partial)
            .await
            .map_err(|_| DesktopRuntimeInstallError::Io)?;
        return Ok(false);
    }
    match tokio::fs::remove_file(archive).await {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(DesktopRuntimeInstallError::Io),
    }
    tokio::fs::rename(&partial, archive)
        .await
        .map_err(|_| DesktopRuntimeInstallError::Io)?;
    Ok(true)
}

fn component_cache_id(component: &DesktopRuntimeComponent) -> &str {
    if component.url.contains("/desktop-runtime/v3/") {
        &component.sha256
    } else {
        &component.content_id
    }
}

fn find_verified_previous_component(
    component_parent: &Path,
    current: &DesktopRuntimeComponent,
    platform: RuntimePlatform,
) -> Option<PathBuf> {
    let mut candidates = fs::read_dir(component_parent)
        .ok()?
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let file_type = entry.file_type().ok()?;
            if !file_type.is_dir() || file_type.is_symlink() {
                return None;
            }
            let path = entry.path();
            let cache_id = entry.file_name().to_string_lossy().into_owned();
            if cache_id == component_cache_id(current) || !is_lower_sha256(&cache_id) {
                return None;
            }
            let created = read_created_at(&path.join(COMPLETION_NAME)).unwrap_or(0);
            Some((created, cache_id, path))
        })
        .collect::<Vec<_>>();
    candidates.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(&right.1)));
    candidates
        .into_iter()
        .map(|(_, _, path)| path)
        .find(|path| verify_previous_component(path, current.name, platform).is_ok())
}

fn verify_previous_component(
    root: &Path,
    component_name: DesktopComponentName,
    platform: RuntimePlatform,
) -> Result<(), DesktopRuntimeInstallError> {
    let bytes = fs::read(root.join(COMPLETION_NAME))
        .map_err(|_| DesktopRuntimeInstallError::ManifestInvalid)?;
    let completion: ComponentCompletion =
        serde_json::from_slice(&bytes).map_err(|_| DesktopRuntimeInstallError::ManifestInvalid)?;
    if completion.schema_version != 2
        || completion.component != component_name
        || !is_lower_sha256(&completion.content_id)
        || !is_lower_sha256(&completion.archive_sha256)
        || completion.created_at_unix_seconds == 0
    {
        return Err(DesktopRuntimeInstallError::ManifestInvalid);
    }
    let manifest_bytes = fs::read(root.join(COMPONENT_MANIFEST_NAME))
        .map_err(|_| DesktopRuntimeInstallError::ManifestInvalid)?;
    let manifest_digest = sha256_bytes(&manifest_bytes);
    if manifest_digest != completion.content_id {
        return Err(DesktopRuntimeInstallError::ManifestInvalid);
    }
    let fallback = DesktopRuntimeComponent {
        name: component_name,
        content_id: completion.content_id,
        url: String::new(),
        length: 0,
        sha256: completion.archive_sha256,
        manifest_sha256: manifest_digest,
        file_count: completion.file_count,
        unpacked_length: completion.unpacked_length,
    };
    let selection = DesktopRuntimeSelection {
        platform,
        signing_key_id: String::new(),
        signing_public_key_pem: String::new(),
        component_set_id: String::new(),
        lock_digest: String::new(),
        components: vec![fallback.clone()],
    };
    verify_component_tree(root, &selection, &fallback)
}

async fn acquire_desktop_runtime_lock(
    runtime_root: &Path,
) -> Result<DesktopRuntimeCacheLock, DesktopRuntimeInstallError> {
    let runtime_root = runtime_root.to_path_buf();
    tokio::task::spawn_blocking(move || acquire_desktop_runtime_lock_blocking(&runtime_root))
        .await
        .map_err(|_| DesktopRuntimeInstallError::Io)?
}

fn acquire_desktop_runtime_lock_blocking(
    runtime_root: &Path,
) -> Result<DesktopRuntimeCacheLock, DesktopRuntimeInstallError> {
    fs::create_dir_all(runtime_root).map_err(|_| DesktopRuntimeInstallError::Io)?;
    let canonical_root =
        fs::canonicalize(runtime_root).map_err(|_| DesktopRuntimeInstallError::Io)?;
    let root_metadata =
        fs::symlink_metadata(&canonical_root).map_err(|_| DesktopRuntimeInstallError::Io)?;
    if root_metadata.file_type().is_symlink() || !root_metadata.is_dir() {
        return Err(DesktopRuntimeInstallError::Io);
    }
    let lock_path = canonical_root.join(".desktop-runtime.lock");
    let file = match OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&lock_path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            let metadata =
                fs::symlink_metadata(&lock_path).map_err(|_| DesktopRuntimeInstallError::Io)?;
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                return Err(DesktopRuntimeInstallError::Io);
            }
            OpenOptions::new()
                .read(true)
                .write(true)
                .open(&lock_path)
                .map_err(|_| DesktopRuntimeInstallError::Io)?
        }
        Err(_) => return Err(DesktopRuntimeInstallError::Io),
    };
    file.lock().map_err(|_| DesktopRuntimeInstallError::Io)?;
    let path_metadata =
        fs::symlink_metadata(&lock_path).map_err(|_| DesktopRuntimeInstallError::Io)?;
    let open_metadata = file
        .metadata()
        .map_err(|_| DesktopRuntimeInstallError::Io)?;
    if path_metadata.file_type().is_symlink()
        || !path_metadata.is_file()
        || !open_metadata.is_file()
        || fs::canonicalize(&lock_path).map_err(|_| DesktopRuntimeInstallError::Io)? != lock_path
    {
        return Err(DesktopRuntimeInstallError::Io);
    }
    Ok(DesktopRuntimeCacheLock { _file: file })
}

fn create_runtime_lease(
    runtime_root: &Path,
    selection: &DesktopRuntimeSelection,
    components: BTreeMap<DesktopComponentName, String>,
) -> Result<PathBuf, DesktopRuntimeInstallError> {
    let leases = runtime_root.join("leases");
    fs::create_dir_all(&leases).map_err(|_| DesktopRuntimeInstallError::Io)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| DesktopRuntimeInstallError::Io)?;
    let lease_path = leases.join(format!(
        "{}-{}-{}.json",
        std::process::id(),
        now.as_secs(),
        now.subsec_nanos()
    ));
    let lease = DesktopRuntimeLease {
        schema_version: 1,
        process_id: std::process::id(),
        created_at_unix_seconds: now.as_secs(),
        lock_digest: &selection.lock_digest,
        components: components
            .iter()
            .map(|(name, id)| (*name, id.as_str()))
            .collect(),
    };
    let bytes = serde_json::to_vec_pretty(&lease).map_err(|_| DesktopRuntimeInstallError::Io)?;
    write_new_file(&lease_path, &bytes)?;
    Ok(lease_path)
}

fn write_resolution(
    runtime_root: &Path,
    resolution: &DesktopRuntimeResolution,
) -> Result<(), DesktopRuntimeInstallError> {
    let bytes =
        serde_json::to_vec_pretty(resolution).map_err(|_| DesktopRuntimeInstallError::Io)?;
    let mut temporary = tempfile::NamedTempFile::new_in(runtime_root)
        .map_err(|_| DesktopRuntimeInstallError::Io)?;
    temporary
        .write_all(&bytes)
        .map_err(|_| DesktopRuntimeInstallError::Io)?;
    temporary
        .as_file()
        .sync_all()
        .map_err(|_| DesktopRuntimeInstallError::Io)?;
    temporary
        .persist(runtime_root.join("resolution.json"))
        .map_err(|_| DesktopRuntimeInstallError::Io)?;
    Ok(())
}

fn verify_completion(
    root: &Path,
    component: &DesktopRuntimeComponent,
) -> Result<(), DesktopRuntimeInstallError> {
    let bytes = fs::read(root.join(COMPLETION_NAME))
        .map_err(|_| DesktopRuntimeInstallError::ManifestInvalid)?;
    if bytes.len() > 64 * 1024 {
        return Err(DesktopRuntimeInstallError::ManifestInvalid);
    }
    let completion: ComponentCompletion =
        serde_json::from_slice(&bytes).map_err(|_| DesktopRuntimeInstallError::ManifestInvalid)?;
    if completion.schema_version != 2
        || completion.component != component.name
        || completion.content_id != component.content_id
        || completion.archive_sha256 != component.sha256
        || completion.file_count != component.file_count
        || completion.unpacked_length != component.unpacked_length
        || completion.created_at_unix_seconds == 0
    {
        return Err(DesktopRuntimeInstallError::ManifestInvalid);
    }
    Ok(())
}

fn garbage_collect_desktop_runtime_cache(
    runtime_root: &Path,
    selection: &DesktopRuntimeSelection,
    now: u64,
) -> Result<(), DesktopRuntimeInstallError> {
    let active = read_active_leases(runtime_root, now)?;
    for component in &selection.components {
        let namespace = runtime_root
            .join("components")
            .join(component.name.as_str());
        if !namespace.is_dir() {
            continue;
        }
        let mut candidates = Vec::new();
        for entry in fs::read_dir(&namespace).map_err(|_| DesktopRuntimeInstallError::Io)? {
            let entry = entry.map_err(|_| DesktopRuntimeInstallError::Io)?;
            let file_type = entry
                .file_type()
                .map_err(|_| DesktopRuntimeInstallError::Io)?;
            if !file_type.is_dir() || file_type.is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            if name.starts_with(".partial-") {
                let created = read_created_at(&path.join(PARTIAL_STATE_NAME)).unwrap_or(now);
                if now.saturating_sub(created) > PARTIAL_MAX_AGE_SECONDS {
                    fs::remove_dir_all(path).map_err(|_| DesktopRuntimeInstallError::Io)?;
                }
                continue;
            }
            if !is_lower_sha256(&name) {
                continue;
            }
            let created = read_created_at(&path.join(COMPLETION_NAME)).unwrap_or(0);
            candidates.push((created, name, path));
        }
        candidates.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(&right.1)));
        let previous = candidates
            .iter()
            .find(|(_, content_id, _)| content_id != component_cache_id(component))
            .map(|(_, content_id, _)| content_id.clone());
        for (_, content_id, path) in candidates {
            let leased = active
                .get(&component.name)
                .is_some_and(|contents| contents.contains(&content_id));
            if content_id == component_cache_id(component)
                || previous.as_ref() == Some(&content_id)
                || leased
            {
                continue;
            }
            fs::remove_dir_all(path).map_err(|_| DesktopRuntimeInstallError::Io)?;
        }
    }
    garbage_collect_download_cache(runtime_root, selection, now)?;
    Ok(())
}

fn garbage_collect_download_cache(
    runtime_root: &Path,
    selection: &DesktopRuntimeSelection,
    now: u64,
) -> Result<(), DesktopRuntimeInstallError> {
    let downloads = runtime_root.join(".downloads");
    if !downloads.is_dir() {
        return Ok(());
    }
    let retained = selection
        .components
        .iter()
        .map(|component| component.sha256.as_str())
        .collect::<BTreeSet<_>>();
    for entry in fs::read_dir(downloads).map_err(|_| DesktopRuntimeInstallError::Io)? {
        let entry = entry.map_err(|_| DesktopRuntimeInstallError::Io)?;
        let file_type = entry
            .file_type()
            .map_err(|_| DesktopRuntimeInstallError::Io)?;
        if !file_type.is_file() || file_type.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if let Some(hash) = name.strip_suffix(".zip") {
            if is_lower_sha256(hash) && !retained.contains(hash) {
                fs::remove_file(entry.path()).map_err(|_| DesktopRuntimeInstallError::Io)?;
            }
            continue;
        }
        let Some(hash) = name.strip_suffix(".zip.partial") else {
            continue;
        };
        if !is_lower_sha256(hash) || retained.contains(hash) {
            continue;
        }
        let modified = entry
            .metadata()
            .ok()
            .and_then(|metadata| metadata.modified().ok())
            .and_then(|value| value.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_secs())
            .unwrap_or(now);
        if now.saturating_sub(modified) > PARTIAL_MAX_AGE_SECONDS {
            fs::remove_file(entry.path()).map_err(|_| DesktopRuntimeInstallError::Io)?;
        }
    }
    Ok(())
}

fn read_active_leases(
    runtime_root: &Path,
    now: u64,
) -> Result<BTreeMap<DesktopComponentName, BTreeSet<String>>, DesktopRuntimeInstallError> {
    let leases = runtime_root.join("leases");
    let mut active: BTreeMap<DesktopComponentName, BTreeSet<String>> = BTreeMap::new();
    if !leases.is_dir() {
        return Ok(active);
    }
    for entry in fs::read_dir(&leases).map_err(|_| DesktopRuntimeInstallError::Io)? {
        let entry = entry.map_err(|_| DesktopRuntimeInstallError::Io)?;
        if !entry
            .file_type()
            .map_err(|_| DesktopRuntimeInstallError::Io)?
            .is_file()
        {
            continue;
        }
        let path = entry.path();
        let refreshed_at = entry
            .metadata()
            .ok()
            .and_then(|metadata| metadata.modified().ok())
            .and_then(|modified| modified.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_secs());
        let lease = fs::read(&path)
            .ok()
            .filter(|bytes| bytes.len() <= 64 * 1024)
            .and_then(|bytes| serde_json::from_slice::<CachedLease>(&bytes).ok());
        let Some(lease) = lease else {
            continue;
        };
        let last_active = refreshed_at
            .unwrap_or(lease.created_at_unix_seconds)
            .max(lease.created_at_unix_seconds);
        if now.saturating_sub(last_active) > LEASE_MAX_AGE_SECONDS {
            fs::remove_file(path).map_err(|_| DesktopRuntimeInstallError::Io)?;
            continue;
        }
        for (component, content_id) in lease.components {
            if is_lower_sha256(&content_id) {
                active.entry(component).or_default().insert(content_id);
            }
        }
    }
    Ok(active)
}

fn read_created_at(path: &Path) -> Option<u64> {
    let bytes = fs::read(path).ok()?;
    if bytes.len() > 64 * 1024 {
        return None;
    }
    serde_json::from_slice::<CacheAgeDocument>(&bytes)
        .ok()
        .map(|document| document.created_at_unix_seconds)
}

fn unix_seconds_now() -> Result<u64, DesktopRuntimeInstallError> {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .map_err(|_| DesktopRuntimeInstallError::Io)
}

async fn download_component<F>(
    client: &Client,
    component: &DesktopRuntimeComponent,
    archive: &Path,
    progress: &mut F,
) -> Result<(), DesktopRuntimeInstallError>
where
    F: FnMut(DesktopRuntimeProgress),
{
    for attempt in 0..DOWNLOAD_MAX_ATTEMPTS {
        match download_component_attempt(client, component, archive, progress).await {
            Ok(()) => return Ok(()),
            Err(DownloadAttemptError::Terminal(error)) => return Err(error),
            Err(DownloadAttemptError::Retryable(server_delay))
                if attempt + 1 < DOWNLOAD_MAX_ATTEMPTS =>
            {
                tokio::time::sleep(retry_delay(attempt, server_delay)).await;
            }
            Err(DownloadAttemptError::Retryable(_)) => {
                return Err(DesktopRuntimeInstallError::Download);
            }
        }
    }
    Err(DesktopRuntimeInstallError::Download)
}

fn retry_delay(attempt: usize, server_delay: Option<Duration>) -> Duration {
    if let Some(delay) = server_delay {
        return delay.min(DOWNLOAD_RETRY_MAX_DELAY);
    }
    let ceiling = DOWNLOAD_RETRY_BASE_DELAY
        .checked_mul(1_u32 << attempt)
        .unwrap_or(DOWNLOAD_RETRY_MAX_DELAY)
        .min(DOWNLOAD_RETRY_MAX_DELAY);
    Duration::from_millis(rand::random_range(0..=ceiling.as_millis() as u64))
}

enum DownloadAttemptError {
    Retryable(Option<Duration>),
    Terminal(DesktopRuntimeInstallError),
}

async fn download_component_attempt<F>(
    client: &Client,
    component: &DesktopRuntimeComponent,
    archive: &Path,
    progress: &mut F,
) -> Result<(), DownloadAttemptError>
where
    F: FnMut(DesktopRuntimeProgress),
{
    let partial = archive.with_extension("zip.partial");
    let mut offset = tokio::fs::metadata(&partial)
        .await
        .map(|metadata| metadata.len())
        .unwrap_or(0);
    if offset > component.length {
        tokio::fs::remove_file(&partial)
            .await
            .map_err(|_| DownloadAttemptError::Terminal(DesktopRuntimeInstallError::Io))?;
        offset = 0;
    }
    let mut request = client.get(&component.url);
    if offset > 0 {
        request = request.header(RANGE, format!("bytes={offset}-"));
    }
    let response = request
        .send()
        .await
        .map_err(|_| DownloadAttemptError::Retryable(None))?;
    if response.status().is_redirection() || !response.status().is_success() {
        if response.status() == StatusCode::REQUEST_TIMEOUT
            || response.status() == StatusCode::TOO_MANY_REQUESTS
            || response.status().is_server_error()
        {
            let retry_after = response
                .headers()
                .get(RETRY_AFTER)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.parse::<u64>().ok())
                .map(Duration::from_secs);
            return Err(DownloadAttemptError::Retryable(retry_after));
        }
        return Err(DownloadAttemptError::Terminal(
            DesktopRuntimeInstallError::Download,
        ));
    }
    let append = offset > 0
        && response.status() == StatusCode::PARTIAL_CONTENT
        && valid_content_range(
            response.headers().get(CONTENT_RANGE),
            offset,
            component.length,
        );
    if offset > 0 && !append {
        offset = 0;
    }
    let expected_response_length = component.length - offset;
    if response
        .headers()
        .get(CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .is_some_and(|length| length != expected_response_length)
    {
        return Err(DownloadAttemptError::Terminal(
            DesktopRuntimeInstallError::Integrity,
        ));
    }
    let mut options = tokio::fs::OpenOptions::new();
    options.create(true).write(true);
    if append {
        options.append(true);
    } else {
        options.truncate(true);
    }
    let mut output = options.open(&partial).await.map_err(download_io_error)?;
    let mut received = offset;
    let mut stream = response.bytes_stream();
    let mut last_progress_at = Instant::now();
    loop {
        let next = match tokio::time::timeout(DOWNLOAD_STALL_TIMEOUT, stream.next()).await {
            Ok(next) => next,
            Err(_) => {
                persist_partial(&mut output).await?;
                return Err(DownloadAttemptError::Retryable(None));
            }
        };
        let Some(chunk) = next else { break };
        let chunk = match chunk {
            Ok(chunk) => chunk,
            Err(_) => {
                persist_partial(&mut output).await?;
                return Err(DownloadAttemptError::Retryable(None));
            }
        };
        received =
            received
                .checked_add(chunk.len() as u64)
                .ok_or(DownloadAttemptError::Terminal(
                    DesktopRuntimeInstallError::Integrity,
                ))?;
        if received > component.length {
            return Err(DownloadAttemptError::Terminal(
                DesktopRuntimeInstallError::Integrity,
            ));
        }
        output.write_all(&chunk).await.map_err(download_io_error)?;
        if received == component.length || last_progress_at.elapsed() >= DOWNLOAD_PROGRESS_INTERVAL
        {
            progress(DesktopRuntimeProgress::DownloadProgress {
                component: component.name,
                completed_bytes: received,
                total_bytes: component.length,
            });
            last_progress_at = Instant::now();
        }
    }
    persist_partial(&mut output).await?;
    drop(output);
    if received != component.length {
        return Err(DownloadAttemptError::Retryable(None));
    }
    verify_regular_file(&partial, component.length, &component.sha256)
        .map_err(DownloadAttemptError::Terminal)?;
    if archive.exists() {
        fs::remove_file(archive)
            .map_err(|_| DownloadAttemptError::Terminal(DesktopRuntimeInstallError::Io))?;
    }
    fs::rename(&partial, archive)
        .map_err(|_| DownloadAttemptError::Terminal(DesktopRuntimeInstallError::Io))?;
    Ok(())
}

async fn persist_partial(output: &mut tokio::fs::File) -> Result<(), DownloadAttemptError> {
    output.flush().await.map_err(download_io_error)?;
    output.sync_all().await.map_err(download_io_error)
}

fn download_io_error(error: std::io::Error) -> DownloadAttemptError {
    DownloadAttemptError::Terminal(cache_io_error(error))
}

fn cache_io_error(error: std::io::Error) -> DesktopRuntimeInstallError {
    if error.kind() == std::io::ErrorKind::StorageFull {
        DesktopRuntimeInstallError::InsufficientSpace
    } else {
        DesktopRuntimeInstallError::Io
    }
}

fn archive_write_error(error: std::io::Error) -> DesktopRuntimeInstallError {
    if error.kind() == std::io::ErrorKind::StorageFull {
        DesktopRuntimeInstallError::InsufficientSpace
    } else {
        DesktopRuntimeInstallError::ArchiveUnsafe
    }
}

fn valid_content_range(
    value: Option<&reqwest::header::HeaderValue>,
    offset: u64,
    total: u64,
) -> bool {
    let Some(value) = value.and_then(|value| value.to_str().ok()) else {
        return false;
    };
    let Some(range) = value.strip_prefix("bytes ") else {
        return false;
    };
    let Some((span, declared_total)) = range.split_once('/') else {
        return false;
    };
    let Some((start, end)) = span.split_once('-') else {
        return false;
    };
    start.parse::<u64>() == Ok(offset)
        && end.parse::<u64>().ok() == total.checked_sub(1)
        && declared_total.parse::<u64>() == Ok(total)
}

fn extract_archive(
    archive_path: &Path,
    output_root: &Path,
    component: &DesktopRuntimeComponent,
) -> Result<(), DesktopRuntimeInstallError> {
    let file = File::open(archive_path).map_err(|_| DesktopRuntimeInstallError::Io)?;
    let mut archive =
        ZipArchive::new(file).map_err(|_| DesktopRuntimeInstallError::ArchiveUnsafe)?;
    if archive.len() as u64 != component.file_count + 1 {
        return Err(DesktopRuntimeInstallError::ArchiveUnsafe);
    }
    let mut seen = BTreeSet::new();
    let mut unpacked = 0_u64;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|_| DesktopRuntimeInstallError::ArchiveUnsafe)?;
        let relative = entry
            .enclosed_name()
            .ok_or(DesktopRuntimeInstallError::ArchiveUnsafe)?
            .to_path_buf();
        validate_relative_path(&relative)?;
        if !seen.insert(relative.clone()) {
            return Err(DesktopRuntimeInstallError::ArchiveUnsafe);
        }
        let mode = entry.unix_mode().unwrap_or(0);
        let kind = mode & 0o170000;
        if kind != 0 && kind != 0o040000 && kind != 0o100000 {
            return Err(DesktopRuntimeInstallError::ArchiveUnsafe);
        }
        let destination = output_root.join(&relative);
        if entry.is_dir() || kind == 0o040000 {
            return Err(DesktopRuntimeInstallError::ArchiveUnsafe);
        }
        if relative == Path::new(COMPONENT_MANIFEST_NAME) {
            if entry.size() == 0 || entry.size() > MAX_COMPONENT_MANIFEST_BYTES {
                return Err(DesktopRuntimeInstallError::ArchiveUnsafe);
            }
        } else {
            unpacked = unpacked
                .checked_add(entry.size())
                .ok_or(DesktopRuntimeInstallError::ArchiveUnsafe)?;
            if unpacked > component.unpacked_length {
                return Err(DesktopRuntimeInstallError::ArchiveUnsafe);
            }
        }
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent).map_err(cache_io_error)?;
        }
        let mut output = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&destination)
            .map_err(archive_write_error)?;
        std::io::copy(&mut entry, &mut output).map_err(archive_write_error)?;
        output.sync_all().map_err(cache_io_error)?;
        set_executable_mode(&destination, mode)?;
    }
    if unpacked != component.unpacked_length {
        return Err(DesktopRuntimeInstallError::ArchiveUnsafe);
    }
    Ok(())
}

fn verify_component_tree(
    root: &Path,
    selection: &DesktopRuntimeSelection,
    component: &DesktopRuntimeComponent,
) -> Result<(), DesktopRuntimeInstallError> {
    let manifest_path = root.join(COMPONENT_MANIFEST_NAME);
    let manifest_metadata =
        fs::metadata(&manifest_path).map_err(|_| DesktopRuntimeInstallError::ManifestInvalid)?;
    if !manifest_metadata.is_file()
        || manifest_metadata.len() == 0
        || manifest_metadata.len() > MAX_COMPONENT_MANIFEST_BYTES
    {
        return Err(DesktopRuntimeInstallError::ManifestInvalid);
    }
    let manifest_bytes =
        fs::read(&manifest_path).map_err(|_| DesktopRuntimeInstallError::ManifestInvalid)?;
    if sha256_bytes(&manifest_bytes) != component.manifest_sha256
        || component.content_id != component.manifest_sha256
    {
        return Err(DesktopRuntimeInstallError::ManifestInvalid);
    }
    let manifest: ComponentManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|_| DesktopRuntimeInstallError::ManifestInvalid)?;
    if manifest.schema_version != 1
        || manifest.component != component.name
        || manifest.platform != selection.platform
        || manifest.files.len() as u64 != component.file_count
    {
        return Err(DesktopRuntimeInstallError::ManifestInvalid);
    }
    let mut paths = BTreeSet::new();
    let mut total = 0_u64;
    for entry in &manifest.files {
        let relative = Path::new(&entry.path);
        validate_relative_path(relative)
            .map_err(|_| DesktopRuntimeInstallError::ManifestInvalid)?;
        if entry.path == COMPONENT_MANIFEST_NAME
            || entry.path == COMPLETION_NAME
            || !paths.insert(entry.path.clone())
            || !is_lower_sha256(&entry.sha256)
        {
            return Err(DesktopRuntimeInstallError::ManifestInvalid);
        }
        total = total
            .checked_add(entry.length)
            .ok_or(DesktopRuntimeInstallError::ManifestInvalid)?;
        verify_regular_file(&root.join(relative), entry.length, &entry.sha256)
            .map_err(|_| DesktopRuntimeInstallError::ManifestInvalid)?;
        verify_executable_mode(&root.join(relative), entry.executable)?;
    }
    if total != component.unpacked_length {
        return Err(DesktopRuntimeInstallError::ManifestInvalid);
    }
    let actual = collect_regular_files(root)?;
    let mut expected = paths;
    expected.insert(COMPONENT_MANIFEST_NAME.to_owned());
    if root.join(COMPLETION_NAME).is_file() {
        expected.insert(COMPLETION_NAME.to_owned());
    }
    if actual != expected {
        return Err(DesktopRuntimeInstallError::ManifestInvalid);
    }
    Ok(())
}

fn collect_regular_files(root: &Path) -> Result<BTreeSet<String>, DesktopRuntimeInstallError> {
    let mut files = BTreeSet::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        for entry in fs::read_dir(&directory).map_err(|_| DesktopRuntimeInstallError::Io)? {
            let entry = entry.map_err(|_| DesktopRuntimeInstallError::Io)?;
            let file_type = entry
                .file_type()
                .map_err(|_| DesktopRuntimeInstallError::Io)?;
            let path = entry.path();
            if file_type.is_symlink() {
                return Err(DesktopRuntimeInstallError::ArchiveUnsafe);
            }
            if file_type.is_dir() {
                pending.push(path);
            } else if file_type.is_file() {
                files.insert(
                    path.strip_prefix(root)
                        .map_err(|_| DesktopRuntimeInstallError::ArchiveUnsafe)?
                        .to_string_lossy()
                        .replace('\\', "/"),
                );
            } else {
                return Err(DesktopRuntimeInstallError::ArchiveUnsafe);
            }
        }
    }
    Ok(files)
}

fn validate_relative_path(path: &Path) -> Result<(), DesktopRuntimeInstallError> {
    let portable = path
        .to_str()
        .ok_or(DesktopRuntimeInstallError::ArchiveUnsafe)?;
    let bytes = portable.as_bytes();
    let has_windows_drive_prefix =
        bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    if portable.is_empty()
        || portable.contains('\\')
        || has_windows_drive_prefix
        || path.is_absolute()
        || !path
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
    {
        return Err(DesktopRuntimeInstallError::ArchiveUnsafe);
    }
    Ok(())
}

fn verify_regular_file(
    path: &Path,
    expected_length: u64,
    expected_sha256: &str,
) -> Result<(), DesktopRuntimeInstallError> {
    let metadata = fs::symlink_metadata(path).map_err(|_| DesktopRuntimeInstallError::Integrity)?;
    if !metadata.file_type().is_file() || metadata.len() != expected_length {
        return Err(DesktopRuntimeInstallError::Integrity);
    }
    let mut file = File::open(path).map_err(|_| DesktopRuntimeInstallError::Integrity)?;
    let mut digest = Sha256::new();
    let mut buffer = vec![0_u8; 1024 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|_| DesktopRuntimeInstallError::Integrity)?;
        if read == 0 {
            break;
        }
        digest.update(&buffer[..read]);
    }
    if format!("{:x}", digest.finalize()) != expected_sha256 {
        return Err(DesktopRuntimeInstallError::Integrity);
    }
    Ok(())
}

fn sha256_bytes(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn is_lower_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn write_new_file(path: &Path, bytes: &[u8]) -> Result<(), DesktopRuntimeInstallError> {
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(path)
        .map_err(|_| DesktopRuntimeInstallError::Io)?;
    file.write_all(bytes)
        .map_err(|_| DesktopRuntimeInstallError::Io)?;
    file.sync_all().map_err(|_| DesktopRuntimeInstallError::Io)
}

#[cfg(unix)]
fn set_executable_mode(path: &Path, mode: u32) -> Result<(), DesktopRuntimeInstallError> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode & 0o777))
        .map_err(|_| DesktopRuntimeInstallError::Io)
}

#[cfg(not(unix))]
fn set_executable_mode(_path: &Path, _mode: u32) -> Result<(), DesktopRuntimeInstallError> {
    Ok(())
}

#[cfg(unix)]
fn verify_executable_mode(
    path: &Path,
    expected_executable: bool,
) -> Result<(), DesktopRuntimeInstallError> {
    use std::os::unix::fs::PermissionsExt;
    let mode = fs::metadata(path)
        .map_err(|_| DesktopRuntimeInstallError::ManifestInvalid)?
        .permissions()
        .mode();
    if (mode & 0o111 != 0) != expected_executable {
        return Err(DesktopRuntimeInstallError::ManifestInvalid);
    }
    Ok(())
}

#[cfg(not(unix))]
fn verify_executable_mode(
    _path: &Path,
    _expected_executable: bool,
) -> Result<(), DesktopRuntimeInstallError> {
    Ok(())
}

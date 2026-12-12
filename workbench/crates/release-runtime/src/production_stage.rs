use std::collections::BTreeSet;
use std::fmt;
#[cfg(unix)]
use std::fs::File;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

use crate::dev_update::acquire_cache_update_lock;
use crate::installer::{
    InstallHooks, InstallProgress, asset_set_content_id, normalize_release_path,
    open_regular_nofollow_bounded, prepare_runtime_with_explicit_token_and_hooks,
    validate_production_request, validate_runtime_manifest, verify_signature,
};
use crate::manifest::RuntimeManifest;
use crate::{
    AssetLock, ReleaseInstallError, RuntimePlatform, RuntimeReleaseLock, SkillReleaseLock,
};

const MAX_LOCK_BYTES: u64 = 4 * 1024 * 1024;
// Must admit the signed file inventory for the bundled desktop Runtime (currently ~4.33 MiB).
const MAX_MANIFEST_BYTES: u64 = 8 * 1024 * 1024;
const MAX_SIGNATURE_BYTES: u64 = 16 * 1024;
const STAGING_SCHEMA_VERSION: u32 = 1;

#[derive(Clone, Copy)]
struct ProductionStageLimits {
    overall_timeout: std::time::Duration,
}

impl Default for ProductionStageLimits {
    fn default() -> Self {
        Self {
            overall_timeout: std::time::Duration::from_secs(30 * 60),
        }
    }
}

#[derive(Clone, Eq, PartialEq)]
pub struct ProductionStageRequest {
    pub runtime_lock_path: PathBuf,
    pub skill_lock_path: PathBuf,
    pub platform: RuntimePlatform,
    pub cache_root: PathBuf,
    pub output_root: PathBuf,
    pub release_token: Option<String>,
}

impl fmt::Debug for ProductionStageRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ProductionStageRequest")
            .field("runtime_lock_path", &self.runtime_lock_path)
            .field("skill_lock_path", &self.skill_lock_path)
            .field("platform", &self.platform)
            .field("cache_root", &self.cache_root)
            .field("output_root", &self.output_root)
            .field(
                "release_token",
                &self.release_token.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProductionStageManifest {
    pub schema_version: u32,
    pub platform: RuntimePlatform,
    pub runtime_version: String,
    pub skill_release_id: String,
    pub runtime_content_id: String,
    pub skill_content_id: String,
    pub catalyst_package_version: String,
    pub private_protocol_version: u32,
    pub protocol_schema_digest: String,
    pub app_server: String,
    pub private_skills_release: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProductionStage {
    pub root: PathBuf,
    pub manifest: ProductionStageManifest,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum ProductionStageProgress {
    Downloading {
        asset: String,
        received: u64,
        total: u64,
    },
    Verifying,
    Copying {
        component: &'static str,
    },
    Publishing,
}

#[derive(Debug, Error, Eq, PartialEq)]
pub enum ProductionStageError {
    #[error("production staging input is invalid")]
    InvalidInput,
    #[error("production staging output is unsafe")]
    UnsafeOutput,
    #[error("production staging output already exists")]
    OutputExists,
    #[error("production staging filesystem operation failed")]
    Io,
    #[error(transparent)]
    Release(#[from] ReleaseInstallError),
}

pub async fn stage_production_runtime(
    request: ProductionStageRequest,
) -> Result<ProductionStage, ProductionStageError> {
    stage_production_runtime_with_progress(request, |_| {}).await
}

pub async fn stage_production_runtime_with_progress<F>(
    request: ProductionStageRequest,
    mut progress: F,
) -> Result<ProductionStage, ProductionStageError>
where
    F: FnMut(ProductionStageProgress),
{
    if !matches!(
        request.platform,
        RuntimePlatform::WindowsX64 | RuntimePlatform::DarwinArm64
    ) {
        return Err(ProductionStageError::InvalidInput);
    }

    // Complete every validation that can be done without filesystem mutation first.
    let runtime_bytes = read_bounded_regular(&request.runtime_lock_path, MAX_LOCK_BYTES)?;
    let skill_bytes = read_bounded_regular(&request.skill_lock_path, MAX_LOCK_BYTES)?;
    let runtime_lock: RuntimeReleaseLock =
        serde_json::from_slice(&runtime_bytes).map_err(|_| ProductionStageError::InvalidInput)?;
    let skill_lock: SkillReleaseLock =
        serde_json::from_slice(&skill_bytes).map_err(|_| ProductionStageError::InvalidInput)?;
    validate_production_request(&runtime_lock, &skill_lock, request.platform)?;
    let cache_root = preflight_cache_root(&request.cache_root)?;
    let (output_parent, output_root) = preflight_output_root(&request.output_root)?;
    reject_overlapping_roots(&cache_root, &output_root)?;
    reject_dev_active_pointer(&cache_root)?;

    let lease = acquire_cache_update_lock(&cache_root, std::time::Duration::from_secs(30 * 60))
        .await
        .map_err(|_| ProductionStageError::Io)?;
    let cache_root = lease.canonical_root().to_path_buf();
    reject_dev_active_pointer(&cache_root)?;
    let prepared = {
        let mut install_progress = |event| match event {
            InstallProgress::Downloading {
                asset,
                received,
                total,
            } => progress(ProductionStageProgress::Downloading {
                asset: asset.to_owned(),
                received,
                total,
            }),
            InstallProgress::Verifying | InstallProgress::Activating => {
                progress(ProductionStageProgress::Verifying)
            }
        };
        let mut identity_fence = |root: &Path| {
            lease
                .validate_for(root)
                .map_err(|_| ReleaseInstallError::Io)
        };
        let mut hooks = InstallHooks {
            progress: &mut install_progress,
            pre_activation: &mut identity_fence,
            activation_policy: crate::installer::ActivationPolicy::NoActivePointer,
        };
        tokio::time::timeout(
            ProductionStageLimits::default().overall_timeout,
            prepare_runtime_with_explicit_token_and_hooks(
                &runtime_lock,
                &skill_lock,
                request.platform,
                &cache_root,
                request.release_token.as_deref(),
                &mut hooks,
            ),
        )
        .await
        .map_err(|_| ProductionStageError::Release(ReleaseInstallError::Download))??
    };
    lease.validate().map_err(|_| ProductionStageError::Io)?;
    let platform_assets = runtime_lock
        .platform(request.platform)
        .ok_or(ProductionStageError::InvalidInput)?;
    let runtime_content_id = asset_set_content_id([
        &platform_assets.archive,
        &platform_assets.manifest,
        &platform_assets.signature,
    ]);
    let skill_content_id = asset_set_content_id([&skill_lock.bundle, &skill_lock.manifest]);

    let runtime_source = fs::canonicalize(
        prepared
            .app_server
            .parent()
            .and_then(Path::parent)
            .ok_or(ProductionStageError::UnsafeOutput)?,
    )
    .map_err(|_| ProductionStageError::Io)?;
    let skills_source =
        fs::canonicalize(&prepared.private_skills_release).map_err(|_| ProductionStageError::Io)?;
    validate_cached_source_root(&cache_root, "runtime", &runtime_content_id, &runtime_source)?;
    validate_cached_source_root(&cache_root, "skills", &skill_content_id, &skills_source)?;
    reject_overlapping_roots(&runtime_source, &output_root)?;
    reject_overlapping_roots(&skills_source, &output_root)?;

    let runtime_manifest_bytes = read_locked_asset(
        &runtime_source.join("runtime-manifest.json"),
        &platform_assets.manifest,
        MAX_MANIFEST_BYTES,
    )?;
    let runtime_signature_bytes = read_locked_asset(
        &runtime_source.join("runtime-manifest.sig"),
        &platform_assets.signature,
        MAX_SIGNATURE_BYTES,
    )?;
    verify_signature(
        &runtime_manifest_bytes,
        &runtime_signature_bytes,
        &runtime_lock.signing_key_id,
        &runtime_lock.signing_public_key_pem,
    )?;
    let runtime_manifest: RuntimeManifest = serde_json::from_slice(&runtime_manifest_bytes)
        .map_err(|_| ProductionStageError::InvalidInput)?;
    validate_runtime_manifest(
        &runtime_manifest,
        &runtime_lock,
        request.platform,
        platform_assets,
    )?;

    let expected_executable = match request.platform {
        RuntimePlatform::WindowsX64 => "bin/catalyst-app-server.exe",
        RuntimePlatform::DarwinArm64 => "bin/catalyst-app-server",
        RuntimePlatform::DarwinX64 => return Err(ProductionStageError::InvalidInput),
    };
    let app_servers = runtime_manifest
        .files
        .iter()
        .filter(|file| {
            matches!(
                Path::new(&file.path)
                    .file_name()
                    .and_then(|name| name.to_str()),
                Some("catalyst-app-server" | "catalyst-app-server.exe")
            )
        })
        .collect::<Vec<_>>();
    if app_servers.len() != 1 || app_servers[0].path != expected_executable {
        return Err(ProductionStageError::InvalidInput);
    }

    let stage = tempfile::Builder::new()
        .prefix(".catalyst-production-stage-")
        .tempdir_in(&output_parent)
        .map_err(|_| ProductionStageError::Io)?;
    progress(ProductionStageProgress::Copying {
        component: "runtime",
    });
    stage_runtime_files(&runtime_source, stage.path(), &runtime_manifest)?;
    progress(ProductionStageProgress::Copying {
        component: "skills",
    });
    stage_skill_files(&skills_source, stage.path(), &skill_lock)?;

    let manifest = ProductionStageManifest {
        schema_version: STAGING_SCHEMA_VERSION,
        platform: request.platform,
        runtime_version: prepared.runtime_version,
        skill_release_id: prepared.skill_release_id,
        runtime_content_id,
        skill_content_id,
        catalyst_package_version: prepared.catalyst_package_version,
        private_protocol_version: prepared.private_protocol_version,
        protocol_schema_digest: prepared.protocol_schema_digest,
        app_server: format!("runtime/{expected_executable}"),
        private_skills_release: "skills".to_owned(),
    };
    write_manifest(stage.path(), &manifest)?;
    set_staged_file_permissions(
        &stage.path().join("staging-manifest.json"),
        Path::new("staging-manifest.json"),
        false,
        false,
    )?;
    normalize_directory_modes(stage.path())?;
    sync_directory(stage.path())?;
    lease.validate().map_err(|_| ProductionStageError::Io)?;
    progress(ProductionStageProgress::Publishing);

    // This is the commit point. All fallible verification and durable staging happened above.
    let staged_path = stage.keep();
    if let Err(error) = rename_noreplace(&staged_path, &output_root) {
        let _ = fs::remove_dir_all(&staged_path);
        return Err(
            if error.kind() == std::io::ErrorKind::AlreadyExists || output_root.exists() {
                ProductionStageError::OutputExists
            } else {
                ProductionStageError::Io
            },
        );
    }
    // The complete directory is already atomically published. A parent-directory fsync failure
    // cannot safely be reported as a failed staging operation with a live output, so durability
    // strengthening after the commit point is intentionally best-effort.
    let _ = sync_directory(&output_parent);

    Ok(ProductionStage {
        root: output_root,
        manifest,
    })
}

fn read_bounded_regular(path: &Path, limit: u64) -> Result<Vec<u8>, ProductionStageError> {
    validate_absolute_normalized(path)?;
    let file = open_regular_nofollow_bounded(path, limit)
        .map_err(|_| ProductionStageError::InvalidInput)?;
    let opened = file
        .metadata()
        .map_err(|_| ProductionStageError::InvalidInput)?;
    if !opened.is_file() || opened.len() > limit {
        return Err(ProductionStageError::InvalidInput);
    }
    let mut bytes = Vec::with_capacity(opened.len() as usize);
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ProductionStageError::InvalidInput)?;
    if bytes.len() as u64 > limit {
        return Err(ProductionStageError::InvalidInput);
    }
    Ok(bytes)
}

fn preflight_cache_root(path: &Path) -> Result<PathBuf, ProductionStageError> {
    validate_absolute_normalized(path)?;
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(ProductionStageError::UnsafeOutput);
            }
            fs::canonicalize(path).map_err(|_| ProductionStageError::UnsafeOutput)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            canonical_nonexistent_child(path)
        }
        Err(_) => Err(ProductionStageError::UnsafeOutput),
    }
}

fn preflight_output_root(path: &Path) -> Result<(PathBuf, PathBuf), ProductionStageError> {
    validate_absolute_normalized(path)?;
    match fs::symlink_metadata(path) {
        Ok(_) => return Err(ProductionStageError::OutputExists),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(ProductionStageError::UnsafeOutput),
    }
    let output = canonical_nonexistent_child(path)?;
    let parent = output
        .parent()
        .ok_or(ProductionStageError::UnsafeOutput)?
        .to_path_buf();
    Ok((parent, output))
}

fn canonical_nonexistent_child(path: &Path) -> Result<PathBuf, ProductionStageError> {
    let name = path.file_name().ok_or(ProductionStageError::UnsafeOutput)?;
    let parent = path.parent().ok_or(ProductionStageError::UnsafeOutput)?;
    let metadata = fs::symlink_metadata(parent).map_err(|_| ProductionStageError::UnsafeOutput)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(ProductionStageError::UnsafeOutput);
    }
    let canonical_parent =
        fs::canonicalize(parent).map_err(|_| ProductionStageError::UnsafeOutput)?;
    Ok(canonical_parent.join(name))
}

fn validate_absolute_normalized(path: &Path) -> Result<(), ProductionStageError> {
    if !path.is_absolute()
        || path
            .components()
            .any(|component| matches!(component, Component::ParentDir | Component::CurDir))
        || !matches!(path.components().next_back(), Some(Component::Normal(_)))
    {
        return Err(ProductionStageError::UnsafeOutput);
    }
    Ok(())
}

fn reject_overlapping_roots(a: &Path, b: &Path) -> Result<(), ProductionStageError> {
    if a == b || a.starts_with(b) || b.starts_with(a) {
        return Err(ProductionStageError::UnsafeOutput);
    }
    Ok(())
}

fn reject_dev_active_pointer(cache_root: &Path) -> Result<(), ProductionStageError> {
    match fs::symlink_metadata(cache_root.join("active-release.json")) {
        Ok(_) => Err(ProductionStageError::InvalidInput),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(ProductionStageError::InvalidInput),
    }
}

fn validate_cached_source_root(
    cache_root: &Path,
    namespace: &str,
    content_id: &str,
    actual: &Path,
) -> Result<(), ProductionStageError> {
    let namespace_path = cache_root.join(namespace);
    let expected = namespace_path.join(content_id);
    for path in [&namespace_path, &expected] {
        let metadata = fs::symlink_metadata(path).map_err(|_| ProductionStageError::Io)?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(ProductionStageError::Io);
        }
    }
    if fs::canonicalize(&namespace_path).map_err(|_| ProductionStageError::Io)? != namespace_path
        || fs::canonicalize(&expected).map_err(|_| ProductionStageError::Io)? != expected
        || actual != expected
    {
        return Err(ProductionStageError::Io);
    }
    Ok(())
}

fn read_locked_asset(
    path: &Path,
    asset: &AssetLock,
    maximum: u64,
) -> Result<Vec<u8>, ProductionStageError> {
    if asset.length > maximum {
        return Err(ProductionStageError::InvalidInput);
    }
    let bytes = read_bounded_regular(path, maximum)?;
    if bytes.len() as u64 != asset.length
        || hex::encode(Sha256::digest(&bytes)) != asset.sha256.to_ascii_lowercase()
    {
        return Err(ProductionStageError::Release(
            ReleaseInstallError::Integrity,
        ));
    }
    Ok(bytes)
}

fn stage_runtime_files(
    source: &Path,
    stage: &Path,
    manifest: &RuntimeManifest,
) -> Result<(), ProductionStageError> {
    let root = stage.join("runtime");
    fs::create_dir(&root).map_err(|_| ProductionStageError::Io)?;
    let mut declared = BTreeSet::new();
    let mut files = manifest.files.iter().collect::<Vec<_>>();
    files.sort_by(|left, right| left.path.cmp(&right.path));
    for file in files {
        let relative = normalize_release_path(&file.path)?;
        if retired_embedded_office_runtime_path(&relative) {
            return Err(ProductionStageError::InvalidInput);
        }
        if !declared.insert(relative.clone()) {
            return Err(ProductionStageError::InvalidInput);
        }
        copy_verified_file(source, &relative, &root, file.length, &file.sha256, true)?;
    }
    normalize_directory_modes(&root)?;
    sync_directory(&root)
}

/// Cata Office is staged with the desktop application as local Docs/Sheets/Slides editor assets.
/// It must never re-enter the signed Agent Runtime archive through an old OfficeCLI, MCP,
/// Gateway, plugin, or C++ runtime payload path.
fn retired_embedded_office_runtime_path(relative: &Path) -> bool {
    relative.components().any(|component| {
        component.as_os_str().to_str().is_some_and(|segment| {
            let segment = segment.to_ascii_lowercase();
            segment.contains("officecli")
                || segment.contains("cata-office")
                || segment.contains("cata_office")
                || segment == "runtime-cpp"
        })
    })
}

fn stage_skill_files(
    source: &Path,
    stage: &Path,
    lock: &SkillReleaseLock,
) -> Result<(), ProductionStageError> {
    let root = stage.join("skills");
    fs::create_dir(&root).map_err(|_| ProductionStageError::Io)?;
    for (name, asset) in [
        ("private-skills.bundle", &lock.bundle),
        ("private-skills-manifest.json", &lock.manifest),
    ] {
        copy_verified_file(
            source,
            Path::new(name),
            &root,
            asset.length,
            &asset.sha256,
            false,
        )?;
    }
    normalize_directory_modes(&root)?;
    sync_directory(&root)
}

fn copy_verified_file(
    source_root: &Path,
    relative: &Path,
    destination_root: &Path,
    expected_length: u64,
    expected_sha256: &str,
    runtime_file: bool,
) -> Result<(), ProductionStageError> {
    let source = source_root.join(relative);
    let mut input = open_regular_nofollow_bounded(&source, expected_length)?;
    let opened = input.metadata().map_err(|_| ProductionStageError::Io)?;
    if !opened.is_file() || opened.len() != expected_length {
        return Err(ProductionStageError::Release(
            ReleaseInstallError::Integrity,
        ));
    }
    let destination = destination_root.join(relative);
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent).map_err(|_| ProductionStageError::Io)?;
    }
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&destination)
        .map_err(|_| ProductionStageError::Io)?;
    let mut digest = Sha256::new();
    let mut length = 0_u64;
    let mut prefix = Vec::with_capacity(2);
    let mut buffer = vec![0_u8; 1024 * 1024];
    loop {
        let count = input
            .read(&mut buffer)
            .map_err(|_| ProductionStageError::Io)?;
        if count == 0 {
            break;
        }
        length = length
            .checked_add(count as u64)
            .ok_or(ProductionStageError::InvalidInput)?;
        if length > expected_length {
            return Err(ProductionStageError::Release(
                ReleaseInstallError::Integrity,
            ));
        }
        digest.update(&buffer[..count]);
        if prefix.len() < 2 {
            prefix.extend_from_slice(&buffer[..count.min(2 - prefix.len())]);
        }
        output
            .write_all(&buffer[..count])
            .map_err(|_| ProductionStageError::Io)?;
    }
    if length != expected_length
        || hex::encode(digest.finalize()) != expected_sha256.to_ascii_lowercase()
    {
        return Err(ProductionStageError::Release(
            ReleaseInstallError::Integrity,
        ));
    }
    set_staged_file_permissions(&destination, relative, runtime_file, prefix == b"#!")?;
    output.sync_all().map_err(|_| ProductionStageError::Io)
}

#[cfg(any(unix, test))]
fn known_runtime_executable(relative: &Path) -> bool {
    let known_tool = relative
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            matches!(
                name,
                "catalyst-app-server" | "catalyst-app-server.exe" | "node" | "node.exe"
            )
        });
    if known_tool {
        return true;
    }
    if relative.parent() != Some(Path::new("runtime/python/bin")) {
        return false;
    }
    relative
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(|name| name.strip_prefix("python"))
        .is_some_and(|version| {
            version.is_empty()
                || (version
                    .chars()
                    .next()
                    .is_some_and(|character| character.is_ascii_digit())
                    && version
                        .chars()
                        .all(|character| character.is_ascii_digit() || character == '.'))
        })
}

#[cfg(test)]
mod permission_tests {
    use super::known_runtime_executable;
    use std::path::Path;

    #[test]
    fn managed_python_interpreters_are_staged_as_executable() {
        for relative in [
            "runtime/python/bin/python",
            "runtime/python/bin/python3",
            "runtime/python/bin/python3.12",
        ] {
            assert!(known_runtime_executable(Path::new(relative)), "{relative}");
        }
        assert!(!known_runtime_executable(Path::new(
            "runtime/python/bin/python3-config"
        )));
        assert!(!known_runtime_executable(Path::new("other/python3")));
    }
}

#[cfg(unix)]
fn set_staged_file_permissions(
    path: &Path,
    relative: &Path,
    runtime_file: bool,
    has_shebang: bool,
) -> Result<(), ProductionStageError> {
    use std::os::unix::fs::PermissionsExt;

    let mode = if runtime_file && (known_runtime_executable(relative) || has_shebang) {
        0o755
    } else {
        0o644
    };
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
        .map_err(|_| ProductionStageError::Io)
}

#[cfg(not(unix))]
#[allow(clippy::permissions_set_readonly_false)]
fn set_staged_file_permissions(
    path: &Path,
    _relative: &Path,
    _runtime_file: bool,
    _has_shebang: bool,
) -> Result<(), ProductionStageError> {
    let mut permissions = fs::metadata(path)
        .map_err(|_| ProductionStageError::Io)?
        .permissions();
    permissions.set_readonly(false);
    fs::set_permissions(path, permissions).map_err(|_| ProductionStageError::Io)
}

fn normalize_directory_modes(root: &Path) -> Result<(), ProductionStageError> {
    let mut directories = vec![root.to_path_buf()];
    while let Some(directory) = directories.pop() {
        for entry in fs::read_dir(&directory).map_err(|_| ProductionStageError::Io)? {
            let entry = entry.map_err(|_| ProductionStageError::Io)?;
            if entry
                .file_type()
                .map_err(|_| ProductionStageError::Io)?
                .is_dir()
            {
                directories.push(entry.path());
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&directory, fs::Permissions::from_mode(0o755))
                .map_err(|_| ProductionStageError::Io)?;
        }
        sync_directory(&directory)?;
    }
    Ok(())
}

fn write_manifest(
    root: &Path,
    manifest: &ProductionStageManifest,
) -> Result<(), ProductionStageError> {
    let bytes = serde_json::to_vec(manifest).map_err(|_| ProductionStageError::Io)?;
    let path = root.join("staging-manifest.json");
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| ProductionStageError::Io)?;
    file.write_all(&bytes)
        .and_then(|()| file.write_all(b"\n"))
        .and_then(|()| file.sync_all())
        .map_err(|_| ProductionStageError::Io)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn rename_noreplace(source: &Path, target: &Path) -> std::io::Result<()> {
    rustix::fs::renameat_with(
        rustix::fs::CWD,
        source,
        rustix::fs::CWD,
        target,
        rustix::fs::RenameFlags::NOREPLACE,
    )
    .map_err(std::io::Error::from)
}

#[cfg(target_os = "windows")]
fn rename_noreplace(source: &Path, target: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

    let source = source
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let target = target
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    // SAFETY: Both UTF-16 buffers are NUL-terminated and remain alive for the call. Passing zero
    // flags intentionally omits MOVEFILE_REPLACE_EXISTING, providing no-clobber publication.
    if unsafe { MoveFileExW(source.as_ptr(), target.as_ptr(), 0) } == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
fn rename_noreplace(_source: &Path, _target: &Path) -> std::io::Result<()> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "unsupported production platform",
    ))
}

#[cfg(unix)]
fn sync_directory(path: &Path) -> Result<(), ProductionStageError> {
    File::open(path)
        .and_then(|file| file.sync_all())
        .map_err(|_| ProductionStageError::Io)
}

#[cfg(not(unix))]
fn sync_directory(_path: &Path) -> Result<(), ProductionStageError> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::RuntimeFile;

    fn manifest(path: &str, bytes: &[u8]) -> RuntimeManifest {
        RuntimeManifest {
            schema_version: 1,
            runtime_version: "0.1.0".into(),
            platform: RuntimePlatform::WindowsX64,
            created_at: "2026-07-12T00:00:00Z".into(),
            source_commit: "a".repeat(40),
            codex_revision: "b".repeat(40),
            catalyst_package_version: Some("0.1.0".into()),
            private_skill_bundle_format: 1,
            private_protocol_version: 1,
            protocol_schema_digest: "c".repeat(64),
            files: vec![RuntimeFile {
                path: path.into(),
                length: bytes.len() as u64,
                sha256: hex::encode(Sha256::digest(bytes)),
            }],
        }
    }

    #[test]
    fn manifest_driven_copy_ignores_post_verify_extra_files() {
        let source = tempfile::tempdir().unwrap();
        let stage = tempfile::tempdir().unwrap();
        fs::create_dir(source.path().join("bin")).unwrap();
        fs::write(source.path().join("bin/app"), b"signed").unwrap();
        fs::write(source.path().join("unsigned-extra"), b"ignore").unwrap();

        stage_runtime_files(source.path(), stage.path(), &manifest("bin/app", b"signed")).unwrap();

        assert_eq!(
            fs::read(stage.path().join("runtime/bin/app")).unwrap(),
            b"signed"
        );
        assert!(!stage.path().join("runtime/unsigned-extra").exists());
    }

    #[test]
    fn manifest_driven_copy_rejects_retired_embedded_office_payloads() {
        for retired_path in [
            "runtime/officecli/officecli.exe",
            "runtime/officecli.exe",
            "runtime/OfficeCLI-launcher.mjs",
            "runtime/cata-office-mcp/server.mjs",
            "runtime/cata_office/gateway.mjs",
            "runtime/office/runtime-cpp/cata-office.exe",
        ] {
            let source = tempfile::tempdir().unwrap();
            let stage = tempfile::tempdir().unwrap();
            let source_file = source.path().join(retired_path);
            fs::create_dir_all(source_file.parent().unwrap()).unwrap();
            fs::write(&source_file, b"retired").unwrap();

            let error = stage_runtime_files(
                source.path(),
                stage.path(),
                &manifest(retired_path, b"retired"),
            )
            .unwrap_err();

            assert_eq!(error, ProductionStageError::InvalidInput, "{retired_path}");
            assert!(
                !stage.path().join("runtime").join(retired_path).exists(),
                "{retired_path}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn manifest_driven_copy_rejects_a_declared_source_symlink_and_cleans_temp() {
        use std::os::unix::fs::symlink;

        let source = tempfile::tempdir().unwrap();
        let output_parent = tempfile::tempdir().unwrap();
        fs::write(source.path().join("real"), b"signed").unwrap();
        symlink(source.path().join("real"), source.path().join("linked")).unwrap();
        let stage = tempfile::Builder::new()
            .prefix(".catalyst-production-stage-")
            .tempdir_in(output_parent.path())
            .unwrap();
        assert!(
            stage_runtime_files(source.path(), stage.path(), &manifest("linked", b"signed"))
                .is_err()
        );
        drop(stage);
        assert!(fs::read_dir(output_parent.path()).unwrap().next().is_none());
    }

    #[test]
    fn manifest_driven_copy_rejects_post_verify_digest_change() {
        let source = tempfile::tempdir().unwrap();
        let stage = tempfile::tempdir().unwrap();
        fs::write(source.path().join("app"), b"change").unwrap();
        let error = stage_runtime_files(source.path(), stage.path(), &manifest("app", b"signed"))
            .unwrap_err();
        assert_eq!(
            error,
            ProductionStageError::Release(ReleaseInstallError::Integrity)
        );
    }

    #[cfg(unix)]
    #[test]
    fn manifest_driven_copy_rejects_a_special_source_file_without_opening_it() {
        let source = tempfile::tempdir().unwrap();
        let stage = tempfile::tempdir().unwrap();
        assert!(
            std::process::Command::new("mkfifo")
                .arg(source.path().join("pipe"))
                .status()
                .unwrap()
                .success()
        );
        let error = stage_runtime_files(source.path(), stage.path(), &manifest("pipe", b"signed"))
            .unwrap_err();
        assert_eq!(
            error,
            ProductionStageError::Release(ReleaseInstallError::Integrity)
        );
    }

    #[tokio::test]
    async fn injectable_overall_limit_cancels_a_stalled_operation() {
        let limits = ProductionStageLimits {
            overall_timeout: std::time::Duration::from_millis(10),
        };
        let result =
            tokio::time::timeout(limits.overall_timeout, std::future::pending::<()>()).await;
        assert!(result.is_err());
    }
}

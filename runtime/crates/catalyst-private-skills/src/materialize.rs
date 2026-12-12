use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::fmt;
use std::fs;
use std::fs::File;
use std::fs::OpenOptions;
use std::io;
use std::path::Component;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;

use fs2::FileExt;
use serde::Deserialize;
use serde::Serialize;
use zeroize::Zeroizing;

use crate::BundleEntry;
use crate::PrivateSkillProvider;
use crate::bundle_reader::DecryptedRuntimePackage;
use crate::session::{OperationLease, SessionCleanup, SessionCleanupError};
use crate::source_manifest::validate_relative_path;

const TEMP_DIRECTORY: &str = "catalyst-private-skills";
const OWNER_MARKER: &str = ".catalyst-private-skill-temp-v1";
const TEMP_CLEANUP_FAILED: &str = "SKILL_TEMP_CLEANUP_FAILED";
const PACKAGE_INVALID: &str = "SKILL_PACKAGE_INVALID";
const PACKAGE_UNAVAILABLE: &str = "SKILL_PACKAGE_UNAVAILABLE";
const MATERIALIZATION_FAILED: &str = "SKILL_MATERIALIZATION_FAILED";

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct MaterializeRequest {
    pub package: String,
}

#[derive(Debug, Serialize)]
pub struct MaterializeResult {
    pub root: PathBuf,
    #[serde(skip_serializing)]
    cleanup_root: PathBuf,
}

impl MaterializeResult {
    pub(crate) fn cleanup_root(&self) -> &Path {
        &self.cleanup_root
    }
}

#[derive(Debug)]
pub struct MaterializeError {
    code: &'static str,
}

impl MaterializeError {
    fn new(code: &'static str) -> Self {
        Self { code }
    }

    #[cfg(test)]
    pub(crate) fn cleanup_failed() -> Self {
        Self::new(TEMP_CLEANUP_FAILED)
    }

    pub fn user_code(&self) -> &'static str {
        self.code
    }
}

impl fmt::Display for MaterializeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.code)
    }
}

impl std::error::Error for MaterializeError {}

pub struct PrivateSkillMaterializer {
    provider: Arc<PrivateSkillProvider>,
    base: PathBuf,
    active: Arc<MaterializedRootRegistry>,
}

struct MaterializedRootRegistry {
    base: PathBuf,
    active: Mutex<BTreeMap<PathBuf, Option<File>>>,
    deleter: Arc<dyn RootDeleter>,
}

trait RootDeleter: Send + Sync {
    fn remove(&self, root: &Path) -> Result<(), MaterializeError>;
}

struct FilesystemRootDeleter;

impl RootDeleter for FilesystemRootDeleter {
    fn remove(&self, root: &Path) -> Result<(), MaterializeError> {
        remove_owned_directory(root)
    }
}

impl MaterializedRootRegistry {
    fn cleanup_all(&self) -> Result<(), MaterializeError> {
        let registered = self
            .active
            .lock()
            .map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?
            .keys()
            .cloned()
            .collect::<BTreeSet<_>>();
        let mut failed = cleanup_stale_except(&self.base, &registered).is_err();
        let active = {
            let mut active = self
                .active
                .lock()
                .map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
            std::mem::take(&mut *active)
        };
        let mut retained = BTreeMap::new();
        for (root, marker) in active {
            drop(marker);
            if self.deleter.remove(&root).is_err() {
                failed = true;
                retained.insert(root.clone(), reopen_owned_marker(&root).ok());
            }
        }
        if !retained.is_empty() {
            let mut active = self
                .active
                .lock()
                .map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
            active.extend(retained);
        }
        if failed {
            Err(MaterializeError::new(TEMP_CLEANUP_FAILED))
        } else {
            Ok(())
        }
    }
}

impl SessionCleanup for MaterializedRootRegistry {
    fn clear(&self) -> Result<(), SessionCleanupError> {
        self.cleanup_all().map_err(|_| SessionCleanupError)
    }
}

impl fmt::Debug for PrivateSkillMaterializer {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PrivateSkillMaterializer")
            .field("base", &"[PRIVATE TEMP ROOT]")
            .finish_non_exhaustive()
    }
}

impl PrivateSkillMaterializer {
    pub fn new(
        provider: Arc<PrivateSkillProvider>,
        temp_root: PathBuf,
    ) -> Result<Self, MaterializeError> {
        let base = initialize_base(&temp_root)?;
        cleanup_stale(&base)?;
        let active = Arc::new(MaterializedRootRegistry {
            base: base.clone(),
            active: Mutex::new(BTreeMap::new()),
            deleter: Arc::new(FilesystemRootDeleter),
        });
        provider
            .register_session_cleanup(active.clone())
            .map_err(|_| MaterializeError::new(PACKAGE_UNAVAILABLE))?;
        Ok(Self {
            provider,
            base,
            active,
        })
    }

    pub async fn materialize(
        &self,
        request: MaterializeRequest,
    ) -> Result<MaterializeResult, MaterializeError> {
        let lease = self
            .provider
            .acquire_operation()
            .map_err(|_| MaterializeError::new(PACKAGE_UNAVAILABLE))?;
        tokio::select! {
            result = self.materialize_under(request, &lease) => result,
            _ = lease.cancelled() => Err(MaterializeError::new(PACKAGE_UNAVAILABLE)),
        }
    }

    async fn materialize_under(
        &self,
        request: MaterializeRequest,
        lease: &OperationLease,
    ) -> Result<MaterializeResult, MaterializeError> {
        if let Some(dir) = self.provider.plaintext_skill_dir(&request.package) {
            return Ok(MaterializeResult {
                root: dir.clone(),
                cleanup_root: dir,
            });
        }
        let entry = self
            .provider
            .bundle()
            .entry_for_runtime_package(&request.package)
            .cloned()
            .ok_or_else(|| MaterializeError::new(PACKAGE_INVALID))?;
        let mut package = self
            .authorized_package(&entry, PACKAGE_UNAVAILABLE, lease)
            .await?;

        let mut writes = BTreeMap::new();
        let selected_paths = package
            .manifest
            .runtime
            .files
            .iter()
            .cloned()
            .collect::<BTreeSet<_>>();
        collect_writes(&entry.skill_id, &selected_paths, &mut package, &mut writes)?;

        let (cleanup_root, marker) = self.create_run_directory()?;
        let root = cleanup_root.join(&entry.skill_id);
        if let Err(error) = ensure_directory(&cleanup_root, &root)
            .and_then(|_| write_materialized_files(&cleanup_root, writes))
        {
            cleanup_failed_run(&cleanup_root, marker);
            return Err(error);
        }
        if lease.is_closing() {
            cleanup_failed_run(&cleanup_root, marker);
            return Err(MaterializeError::new(PACKAGE_UNAVAILABLE));
        }
        match self.active.active.lock() {
            Ok(mut active) => {
                active.insert(cleanup_root.clone(), Some(marker));
            }
            Err(_) => {
                cleanup_failed_run(&cleanup_root, marker);
                return Err(MaterializeError::new(TEMP_CLEANUP_FAILED));
            }
        }
        Ok(MaterializeResult { root, cleanup_root })
    }

    pub fn cleanup_all(&self) -> Result<(), MaterializeError> {
        self.active.cleanup_all()
    }

    pub(crate) fn cleanup_root(&self, root: &Path) -> Result<(), MaterializeError> {
        if self.provider.is_plaintext() {
            return Ok(());
        }
        self.active.cleanup_root(root)
    }

    async fn authorized_package(
        &self,
        entry: &BundleEntry,
        unavailable_code: &'static str,
        lease: &OperationLease,
    ) -> Result<DecryptedRuntimePackage, MaterializeError> {
        let authorization = self
            .provider
            .authorized_decrypted_package(entry, lease)
            .await
            .map_err(|_| MaterializeError::new(unavailable_code))?;
        let package = self
            .provider
            .bundle()
            .runtime_package_from_decrypted(entry, authorization.package())
            .map_err(|_| MaterializeError::new(MATERIALIZATION_FAILED))?;
        Ok(package)
    }

    fn create_run_directory(&self) -> Result<(PathBuf, File), MaterializeError> {
        create_owned_run_directory(&self.base)
    }
}

impl MaterializedRootRegistry {
    fn cleanup_root(&self, root: &Path) -> Result<(), MaterializeError> {
        let marker = self
            .active
            .lock()
            .map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?
            .remove(root)
            .ok_or_else(|| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
        drop(marker);
        if let Err(error) = self.deleter.remove(root) {
            let marker = reopen_owned_marker(root).ok();
            self.active
                .lock()
                .map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?
                .insert(root.to_path_buf(), marker);
            return Err(error);
        }
        Ok(())
    }
}

impl Drop for PrivateSkillMaterializer {
    fn drop(&mut self) {
        if let Err(error) = self.cleanup_all() {
            tracing::warn!(
                operation = "drop_cleanup",
                code = TEMP_CLEANUP_FAILED,
                root = %self.base.display(),
                failure_count = 1_u64,
                error = ?error,
                "private Skill temporary cleanup failed"
            );
        }
    }
}

fn collect_writes(
    skill_id: &str,
    paths: &BTreeSet<String>,
    package: &mut DecryptedRuntimePackage,
    writes: &mut BTreeMap<(String, String), Zeroizing<Vec<u8>>>,
) -> Result<(), MaterializeError> {
    for path in paths {
        validate_relative_path(path).map_err(|_| MaterializeError::new(MATERIALIZATION_FAILED))?;
        let contents = package
            .resources
            .remove(path)
            .ok_or_else(|| MaterializeError::new(MATERIALIZATION_FAILED))?;
        writes.insert((skill_id.to_string(), path.clone()), contents);
    }
    Ok(())
}

fn cleanup_failed_run(root: &Path, marker: File) {
    drop(marker);
    if let Err(error) = fs::remove_dir_all(root) {
        tracing::warn!(
            operation = "failed_run_cleanup",
            code = TEMP_CLEANUP_FAILED,
            root = %root.display(),
            failure_count = 1_u64,
            error = ?error,
            "private Skill temporary cleanup failed"
        );
    }
}

fn reopen_owned_marker(root: &Path) -> Result<File, MaterializeError> {
    let marker = OpenOptions::new()
        .read(true)
        .write(true)
        .open(root.join(OWNER_MARKER))
        .map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
    marker
        .try_lock_exclusive()
        .map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
    Ok(marker)
}

fn create_owned_run_directory(base: &Path) -> Result<(PathBuf, File), MaterializeError> {
    for _ in 0..32 {
        let root = base.join(format!(
            "{}-{:032x}",
            std::process::id(),
            rand::random::<u128>()
        ));
        match fs::create_dir(&root) {
            Ok(()) => {
                set_directory_permissions(&root)?;
                let marker_path = root.join(OWNER_MARKER);
                let marker = OpenOptions::new()
                    .read(true)
                    .write(true)
                    .create_new(true)
                    .open(&marker_path)
                    .map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
                set_file_permissions(&marker_path)?;
                FileExt::lock_exclusive(&marker)
                    .map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
                return Ok((root, marker));
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err(MaterializeError::new(TEMP_CLEANUP_FAILED)),
        }
    }
    Err(MaterializeError::new(TEMP_CLEANUP_FAILED))
}

#[cfg(windows)]
fn process_safe_path(path: PathBuf) -> PathBuf {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::ffi::OsStringExt;

    const VERBATIM_PREFIX: &[u16] = &[b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
    const VERBATIM_UNC_PREFIX: &[u16] = &[
        b'\\' as u16,
        b'\\' as u16,
        b'?' as u16,
        b'\\' as u16,
        b'U' as u16,
        b'N' as u16,
        b'C' as u16,
        b'\\' as u16,
    ];
    let wide = path.as_os_str().encode_wide().collect::<Vec<_>>();
    if wide.starts_with(VERBATIM_UNC_PREFIX) {
        let mut normalized = vec![b'\\' as u16, b'\\' as u16];
        normalized.extend_from_slice(&wide[VERBATIM_UNC_PREFIX.len()..]);
        return PathBuf::from(OsString::from_wide(&normalized));
    }
    if wide.starts_with(VERBATIM_PREFIX)
        && wide.get(VERBATIM_PREFIX.len() + 1) == Some(&(b':' as u16))
    {
        return PathBuf::from(OsString::from_wide(&wide[VERBATIM_PREFIX.len()..]));
    }
    path
}

#[cfg(not(windows))]
fn process_safe_path(path: PathBuf) -> PathBuf {
    path
}

fn canonicalize_process_safe(path: &Path) -> io::Result<PathBuf> {
    path.canonicalize().map(process_safe_path)
}

fn initialize_base(temp_root: &Path) -> Result<PathBuf, MaterializeError> {
    let canonical_temp = canonicalize_process_safe(temp_root)
        .map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
    if !canonical_temp.is_dir() {
        return Err(MaterializeError::new(TEMP_CLEANUP_FAILED));
    }
    let base = canonical_temp.join(TEMP_DIRECTORY);
    match fs::symlink_metadata(&base) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
            return Err(MaterializeError::new(TEMP_CLEANUP_FAILED));
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            fs::create_dir(&base).map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
            set_directory_permissions(&base)?;
        }
        Err(_) => return Err(MaterializeError::new(TEMP_CLEANUP_FAILED)),
    }
    let canonical_base =
        canonicalize_process_safe(&base).map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
    if !canonical_base.starts_with(&canonical_temp) {
        return Err(MaterializeError::new(TEMP_CLEANUP_FAILED));
    }
    Ok(canonical_base)
}

fn cleanup_stale(base: &Path) -> Result<(), MaterializeError> {
    cleanup_stale_except(base, &BTreeSet::new())
}

fn cleanup_stale_except(
    base: &Path,
    registered: &BTreeSet<PathBuf>,
) -> Result<(), MaterializeError> {
    let entries = fs::read_dir(base).map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
    for entry in entries {
        let entry = entry.map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
        if registered.contains(&entry.path()) {
            continue;
        }
        let metadata = fs::symlink_metadata(entry.path())
            .map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            continue;
        }
        let marker_path = entry.path().join(OWNER_MARKER);
        let marker_metadata = match fs::symlink_metadata(&marker_path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => return Err(MaterializeError::new(TEMP_CLEANUP_FAILED)),
        };
        if marker_metadata.file_type().is_symlink() || !marker_metadata.is_file() {
            return Err(MaterializeError::new(TEMP_CLEANUP_FAILED));
        }
        let marker = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&marker_path)
            .map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
        match FileExt::try_lock_exclusive(&marker) {
            Ok(()) => {
                drop(marker);
                remove_owned_directory(&entry.path())?;
            }
            Err(error) if lock_is_contended(&error) => {}
            Err(_) => return Err(MaterializeError::new(TEMP_CLEANUP_FAILED)),
        }
    }
    Ok(())
}

fn lock_is_contended(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::WouldBlock || cfg!(windows) && error.raw_os_error() == Some(33) // ERROR_LOCK_VIOLATION
}

fn remove_owned_directory(root: &Path) -> Result<(), MaterializeError> {
    let metadata =
        fs::symlink_metadata(root).map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(MaterializeError::new(TEMP_CLEANUP_FAILED));
    }
    let marker = fs::symlink_metadata(root.join(OWNER_MARKER))
        .map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
    if marker.file_type().is_symlink() || !marker.is_file() {
        return Err(MaterializeError::new(TEMP_CLEANUP_FAILED));
    }
    for entry in fs::read_dir(root).map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))? {
        let entry = entry.map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
        if entry.file_name() == OWNER_MARKER {
            continue;
        }
        let metadata = fs::symlink_metadata(entry.path())
            .map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
        if metadata.is_dir() && !metadata.file_type().is_symlink() {
            fs::remove_dir_all(entry.path())
                .map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
        } else {
            fs::remove_file(entry.path())
                .map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
        }
    }
    fs::remove_file(root.join(OWNER_MARKER))
        .map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))?;
    if fs::remove_dir(root).is_err() {
        let marker = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(root.join(OWNER_MARKER));
        if let Ok(marker) = marker {
            drop(marker);
            let _ = set_file_permissions(&root.join(OWNER_MARKER));
        }
        return Err(MaterializeError::new(TEMP_CLEANUP_FAILED));
    }
    Ok(())
}

fn write_materialized_files(
    root: &Path,
    writes: BTreeMap<(String, String), Zeroizing<Vec<u8>>>,
) -> Result<(), MaterializeError> {
    for ((skill_id, relative), contents) in writes {
        let package_root = root.join(skill_id);
        ensure_directory(root, &package_root)?;
        let destination = package_root.join(&relative);
        let parent = destination
            .parent()
            .ok_or_else(|| MaterializeError::new(MATERIALIZATION_FAILED))?;
        ensure_directory(root, parent)?;
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&destination)
            .map_err(|_| MaterializeError::new(MATERIALIZATION_FAILED))?;
        std::io::Write::write_all(&mut file, contents.as_slice())
            .map_err(|_| MaterializeError::new(MATERIALIZATION_FAILED))?;
        set_file_permissions(&destination)?;
    }
    Ok(())
}

fn ensure_directory(root: &Path, target: &Path) -> Result<(), MaterializeError> {
    let relative = target
        .strip_prefix(root)
        .map_err(|_| MaterializeError::new(MATERIALIZATION_FAILED))?;
    let mut current = root.to_path_buf();
    for component in relative.components() {
        let Component::Normal(part) = component else {
            return Err(MaterializeError::new(MATERIALIZATION_FAILED));
        };
        current.push(part);
        match fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
                return Err(MaterializeError::new(MATERIALIZATION_FAILED));
            }
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                fs::create_dir(&current)
                    .map_err(|_| MaterializeError::new(MATERIALIZATION_FAILED))?;
                set_directory_permissions(&current)?;
            }
            Err(_) => return Err(MaterializeError::new(MATERIALIZATION_FAILED)),
        }
    }
    Ok(())
}

#[cfg(unix)]
fn set_directory_permissions(path: &Path) -> Result<(), MaterializeError> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
        .map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))
}

#[cfg(not(unix))]
fn set_directory_permissions(_path: &Path) -> Result<(), MaterializeError> {
    Ok(())
}

#[cfg(unix)]
fn set_file_permissions(path: &Path) -> Result<(), MaterializeError> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
        .map_err(|_| MaterializeError::new(TEMP_CLEANUP_FAILED))
}

#[cfg(not(unix))]
fn set_file_permissions(_path: &Path) -> Result<(), MaterializeError> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::PrivateSkillManifest;

    #[cfg(windows)]
    #[test]
    fn process_safe_path_simplifies_a_verbatim_disk_path() {
        assert_eq!(
            process_safe_path(PathBuf::from(r"\\?\C:\workspace\script.mjs")),
            PathBuf::from(r"C:\workspace\script.mjs")
        );
    }

    #[cfg(windows)]
    #[test]
    fn process_safe_path_simplifies_a_verbatim_unc_path() {
        assert_eq!(
            process_safe_path(PathBuf::from(r"\\?\UNC\server\share\script.mjs")),
            PathBuf::from(r"\\server\share\script.mjs")
        );
    }

    #[test]
    fn stale_cleanup_skips_a_root_locked_by_an_active_process() {
        let temp = tempfile::tempdir().unwrap();
        let base = initialize_base(temp.path()).unwrap();
        let (root, marker) = create_owned_run_directory(&base).unwrap();
        fs::write(root.join("private.txt"), b"active").unwrap();

        cleanup_stale(&base).unwrap();
        assert!(root.exists());

        drop(marker);
        cleanup_stale(&base).unwrap();
        assert!(!root.exists());
    }

    struct FailOnceRootDeleter {
        calls: AtomicUsize,
    }

    impl RootDeleter for FailOnceRootDeleter {
        fn remove(&self, root: &Path) -> Result<(), MaterializeError> {
            if self.calls.fetch_add(1, Ordering::SeqCst) == 0 {
                Err(MaterializeError::cleanup_failed())
            } else {
                remove_owned_directory(root)
            }
        }
    }

    #[test]
    fn failed_root_cleanup_stays_registered_until_retry_succeeds() {
        let temp = tempfile::tempdir().unwrap();
        let base = initialize_base(temp.path()).unwrap();
        let (root, marker) = create_owned_run_directory(&base).unwrap();
        let registry = MaterializedRootRegistry {
            base,
            active: Mutex::new(BTreeMap::from([(root.clone(), Some(marker))])),
            deleter: Arc::new(FailOnceRootDeleter {
                calls: AtomicUsize::new(0),
            }),
        };

        assert!(registry.cleanup_root(&root).is_err());
        assert!(root.exists());
        assert!(registry.active.lock().unwrap().contains_key(&root));

        registry.cleanup_root(&root).unwrap();
        assert!(!root.exists());
        assert!(!registry.active.lock().unwrap().contains_key(&root));
    }

    #[test]
    fn cleanup_all_retains_only_failed_roots_for_explicit_retry() {
        let temp = tempfile::tempdir().unwrap();
        let base = initialize_base(temp.path()).unwrap();
        let (root, marker) = create_owned_run_directory(&base).unwrap();
        let registry = MaterializedRootRegistry {
            base,
            active: Mutex::new(BTreeMap::from([(root.clone(), Some(marker))])),
            deleter: Arc::new(FailOnceRootDeleter {
                calls: AtomicUsize::new(0),
            }),
        };

        assert!(registry.cleanup_all().is_err());
        assert!(root.exists());
        assert!(registry.active.lock().unwrap().contains_key(&root));

        registry.cleanup_all().unwrap();
        assert!(!root.exists());
        assert!(registry.active.lock().unwrap().is_empty());
    }

    #[test]
    fn rejects_a_declared_runtime_file_missing_from_the_decrypted_package() {
        let manifest = PrivateSkillManifest::parse_embedded(
            r#"schema_version = 2
skill_id = "render"
version = "1.0.0"
required_capability = "skill.render"

[runtime]
files = ["scripts/render.js", "scripts/missing.js"]
"#,
        )
        .unwrap();
        let mut package = DecryptedRuntimePackage {
            manifest,
            resources: BTreeMap::from([(
                "scripts/render.js".to_string(),
                Zeroizing::new(b"entrypoint".to_vec()),
            )]),
        };
        let paths = BTreeSet::from([
            "scripts/render.js".to_string(),
            "scripts/missing.js".to_string(),
        ]);

        let error =
            collect_writes("render", &paths, &mut package, &mut BTreeMap::new()).unwrap_err();

        assert_eq!(error.user_code(), MATERIALIZATION_FAILED);
    }
}

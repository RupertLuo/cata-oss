use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

use crate::workspace_files::canonical_managed_thread_root;

const THREAD_ROOT_REGISTRY_DIRECTORY: &str = ".thread-workspace-roots";
const THREAD_ROOT_RECORD_VERSION: u32 = 2;

#[derive(Clone, Debug)]
pub struct ConversationWorkspaceStore {
    root: Arc<PathBuf>,
    registry_lock: Arc<Mutex<()>>,
}

impl ConversationWorkspaceStore {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root: Arc::new(root),
            registry_lock: Arc::new(Mutex::new(())),
        }
    }

    pub fn root(&self) -> &Path {
        self.root.as_path()
    }

    pub fn prepare(&self) -> Result<PreparedConversationWorkspace, ConversationWorkspaceError> {
        let canonical_root = prepare_root(self.root())?;
        let mut sequence = next_workspace_sequence(&canonical_root)?;
        for _ in 0..8 {
            let workspace_id = format!("task-{sequence:06}");
            let directory = canonical_root.join(workspace_id);
            match std::fs::create_dir(&directory) {
                Ok(()) => {
                    restrict_directory(&directory)?;
                    let cwd = directory.join("w");
                    std::fs::create_dir(&cwd)?;
                    restrict_directory(&cwd)?;
                    let canonical_cwd = std::fs::canonicalize(&cwd)?;
                    if !canonical_cwd.starts_with(&canonical_root) {
                        let _ = std::fs::remove_dir(&cwd);
                        let _ = std::fs::remove_dir(&directory);
                        return Err(ConversationWorkspaceError::UnsafeAllocation);
                    }
                    return Ok(PreparedConversationWorkspace {
                        root: canonical_root,
                        directory,
                        cwd: canonical_cwd,
                        committed: false,
                    });
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    sequence = sequence
                        .checked_add(1)
                        .ok_or(ConversationWorkspaceError::AllocationExhausted)?;
                    continue;
                }
                Err(error) => return Err(error.into()),
            }
        }
        Err(ConversationWorkspaceError::AllocationExhausted)
    }

    pub fn record_thread_root(
        &self,
        thread_id: &str,
        root: &Path,
        kind: ThreadWorkspaceRootKind,
    ) -> Result<RegisteredThreadWorkspaceRoot, ConversationWorkspaceError> {
        validate_thread_id(thread_id)?;
        let _guard = self.lock_registry()?;
        let canonical_store_root = prepare_root(self.root())?;
        let canonical_root = canonical_thread_root(&canonical_store_root, root, kind)?;
        let registry_directory = canonical_store_root.join(THREAD_ROOT_REGISTRY_DIRECTORY);
        prepare_registry_directory(&registry_directory, &canonical_store_root)?;
        let record_path = thread_root_record_path(&registry_directory, thread_id);
        let registered = RegisteredThreadWorkspaceRoot {
            canonical_root,
            kind,
        };

        match std::fs::symlink_metadata(&record_path) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.is_file() {
                    return Err(ConversationWorkspaceError::InvalidThreadRootRecord);
                }
                let existing =
                    read_thread_root_record(&record_path, thread_id, &canonical_store_root)?;
                if existing == registered {
                    return Ok(existing);
                }
                return Err(ConversationWorkspaceError::ThreadRootConflict);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }

        let stored_root = stored_thread_root(&canonical_store_root, &registered)?;
        let record = ThreadWorkspaceRootRecord {
            version: THREAD_ROOT_RECORD_VERSION,
            thread_id: thread_id.to_owned(),
            canonical_root: stored_root,
            kind,
        };
        write_thread_root_record(&record_path, &registry_directory, &record)?;

        Ok(registered)
    }

    pub fn resolve_thread_root(
        &self,
        thread_id: &str,
    ) -> Result<Option<RegisteredThreadWorkspaceRoot>, ConversationWorkspaceError> {
        validate_thread_id(thread_id)?;
        let _guard = self.lock_registry()?;
        let canonical_store_root = prepare_root(self.root())?;
        let registry_directory = canonical_store_root.join(THREAD_ROOT_REGISTRY_DIRECTORY);
        match std::fs::symlink_metadata(&registry_directory) {
            Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
                return Err(ConversationWorkspaceError::UnsafeRoot);
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        }
        let record_path = thread_root_record_path(&registry_directory, thread_id);
        match std::fs::symlink_metadata(&record_path) {
            Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
                Err(ConversationWorkspaceError::InvalidThreadRootRecord)
            }
            Ok(_) => {
                read_thread_root_record(&record_path, thread_id, &canonical_store_root).map(Some)
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    fn lock_registry(&self) -> Result<MutexGuard<'_, ()>, ConversationWorkspaceError> {
        self.registry_lock
            .lock()
            .map_err(|_| ConversationWorkspaceError::RegistryLockPoisoned)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ThreadWorkspaceRootKind {
    ManagedWorkspace,
    ProjectWorkspace,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RegisteredThreadWorkspaceRoot {
    pub canonical_root: PathBuf,
    pub kind: ThreadWorkspaceRootKind,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ThreadWorkspaceRootRecord {
    version: u32,
    thread_id: String,
    canonical_root: PathBuf,
    kind: ThreadWorkspaceRootKind,
}

#[derive(Debug)]
pub struct PreparedConversationWorkspace {
    root: PathBuf,
    directory: PathBuf,
    cwd: PathBuf,
    committed: bool,
}

impl PreparedConversationWorkspace {
    pub fn cwd(&self) -> &Path {
        &self.cwd
    }

    pub fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for PreparedConversationWorkspace {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        if self.directory.parent() != Some(self.root.as_path())
            || !self
                .directory
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(valid_workspace_id)
        {
            return;
        }
        let Ok(metadata) = std::fs::symlink_metadata(&self.directory) else {
            return;
        };
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return;
        }
        let Ok(canonical_directory) = std::fs::canonicalize(&self.directory) else {
            return;
        };
        if canonical_directory.parent() == Some(self.root.as_path()) {
            let _ = std::fs::remove_dir_all(&canonical_directory);
        }
    }
}

#[derive(Debug, Error)]
pub enum ConversationWorkspaceError {
    #[error("conversation workspace allocation exhausted")]
    AllocationExhausted,
    #[error("conversation workspace filesystem unavailable")]
    Io(#[from] std::io::Error),
    #[error("conversation workspace allocation escaped its root")]
    UnsafeAllocation,
    #[error("conversation workspace root is unsafe")]
    UnsafeRoot,
    #[error("thread id is invalid")]
    InvalidThreadId,
    #[error("thread workspace root record is invalid")]
    InvalidThreadRootRecord,
    #[error("thread workspace root is not authorized")]
    UnauthorizedThreadRoot,
    #[error("thread workspace root is already registered differently")]
    ThreadRootConflict,
    #[error("thread workspace root registry lock is poisoned")]
    RegistryLockPoisoned,
}

fn validate_thread_id(thread_id: &str) -> Result<(), ConversationWorkspaceError> {
    if thread_id.is_empty()
        || thread_id.len() > 256
        || thread_id
            .bytes()
            .any(|byte| matches!(byte, b'/' | b'\\' | b'\0'))
    {
        return Err(ConversationWorkspaceError::InvalidThreadId);
    }
    Ok(())
}

fn prepare_registry_directory(
    registry_directory: &Path,
    canonical_store_root: &Path,
) -> Result<(), ConversationWorkspaceError> {
    match std::fs::symlink_metadata(registry_directory) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(ConversationWorkspaceError::UnsafeRoot);
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir(registry_directory)?;
            restrict_directory(registry_directory)?;
        }
        Err(error) => return Err(error.into()),
    }
    let canonical_registry = std::fs::canonicalize(registry_directory)?;
    if canonical_registry.parent() != Some(canonical_store_root) {
        return Err(ConversationWorkspaceError::UnsafeRoot);
    }
    Ok(())
}

fn thread_root_record_path(registry_directory: &Path, thread_id: &str) -> PathBuf {
    let digest = Sha256::digest(thread_id.as_bytes());
    registry_directory.join(format!("{}.json", hex::encode(digest)))
}

fn read_thread_root_record(
    record_path: &Path,
    expected_thread_id: &str,
    canonical_store_root: &Path,
) -> Result<RegisteredThreadWorkspaceRoot, ConversationWorkspaceError> {
    let bytes = std::fs::read(record_path)?;
    let record: ThreadWorkspaceRootRecord = serde_json::from_slice(&bytes)
        .map_err(|_| ConversationWorkspaceError::InvalidThreadRootRecord)?;
    if !matches!(record.version, 1 | THREAD_ROOT_RECORD_VERSION)
        || record.thread_id != expected_thread_id
    {
        return Err(ConversationWorkspaceError::InvalidThreadRootRecord);
    }
    let canonical_root = match (record.version, record.kind) {
        (THREAD_ROOT_RECORD_VERSION, ThreadWorkspaceRootKind::ManagedWorkspace) => {
            let relative = validate_managed_relative_root(&record.canonical_root)?;
            canonical_thread_root(
                canonical_store_root,
                &canonical_store_root.join(relative),
                record.kind,
            )?
        }
        (_, ThreadWorkspaceRootKind::ProjectWorkspace) => {
            if !record.canonical_root.is_absolute() {
                return Err(ConversationWorkspaceError::InvalidThreadRootRecord);
            }
            let canonical =
                canonical_thread_root(canonical_store_root, &record.canonical_root, record.kind)?;
            if canonical != record.canonical_root {
                return Err(ConversationWorkspaceError::InvalidThreadRootRecord);
            }
            canonical
        }
        (1, ThreadWorkspaceRootKind::ManagedWorkspace) => {
            let relative = legacy_managed_relative_root(&record.canonical_root)?;
            canonical_thread_root(
                canonical_store_root,
                &canonical_store_root.join(relative),
                record.kind,
            )?
        }
        _ => return Err(ConversationWorkspaceError::InvalidThreadRootRecord),
    };
    let registered = RegisteredThreadWorkspaceRoot {
        canonical_root,
        kind: record.kind,
    };
    if record.version == 1 && record.kind == ThreadWorkspaceRootKind::ManagedWorkspace {
        let migrated = ThreadWorkspaceRootRecord {
            version: THREAD_ROOT_RECORD_VERSION,
            thread_id: expected_thread_id.to_owned(),
            canonical_root: stored_thread_root(canonical_store_root, &registered)?,
            kind: record.kind,
        };
        let registry = record_path
            .parent()
            .ok_or(ConversationWorkspaceError::InvalidThreadRootRecord)?;
        write_thread_root_record(record_path, registry, &migrated)?;
    }
    Ok(registered)
}

fn stored_thread_root(
    canonical_store_root: &Path,
    registered: &RegisteredThreadWorkspaceRoot,
) -> Result<PathBuf, ConversationWorkspaceError> {
    Ok(match registered.kind {
        ThreadWorkspaceRootKind::ManagedWorkspace => registered
            .canonical_root
            .strip_prefix(canonical_store_root)
            .map(validate_managed_relative_root)
            .map_err(|_| ConversationWorkspaceError::InvalidThreadRootRecord)??,
        ThreadWorkspaceRootKind::ProjectWorkspace => registered.canonical_root.clone(),
    })
}

fn validate_managed_relative_root(root: &Path) -> Result<PathBuf, ConversationWorkspaceError> {
    if root.is_absolute() {
        return Err(ConversationWorkspaceError::InvalidThreadRootRecord);
    }
    let parts = root.components().collect::<Vec<_>>();
    if parts.len() != 2
        || !parts[0]
            .as_os_str()
            .to_str()
            .is_some_and(valid_workspace_id)
        || parts[1].as_os_str() != "w"
    {
        return Err(ConversationWorkspaceError::InvalidThreadRootRecord);
    }
    Ok(root.to_path_buf())
}

fn legacy_managed_relative_root(root: &Path) -> Result<PathBuf, ConversationWorkspaceError> {
    let parent = root
        .parent()
        .and_then(Path::file_name)
        .and_then(|value| value.to_str())
        .filter(|value| valid_workspace_id(value))
        .ok_or(ConversationWorkspaceError::InvalidThreadRootRecord)?;
    if root.file_name().and_then(|value| value.to_str()) != Some("w") {
        return Err(ConversationWorkspaceError::InvalidThreadRootRecord);
    }
    Ok(PathBuf::from(parent).join("w"))
}

fn write_thread_root_record(
    record_path: &Path,
    registry_directory: &Path,
    record: &ThreadWorkspaceRootRecord,
) -> Result<(), ConversationWorkspaceError> {
    let encoded = serde_json::to_vec(record)
        .map_err(|_| ConversationWorkspaceError::InvalidThreadRootRecord)?;
    let mut temporary = tempfile::NamedTempFile::new_in(registry_directory)?;
    temporary.write_all(&encoded)?;
    temporary.as_file().sync_all()?;
    temporary
        .persist(record_path)
        .map_err(|error| ConversationWorkspaceError::Io(error.error))?;
    Ok(())
}

fn canonical_thread_root(
    canonical_store_root: &Path,
    root: &Path,
    kind: ThreadWorkspaceRootKind,
) -> Result<PathBuf, ConversationWorkspaceError> {
    match kind {
        ThreadWorkspaceRootKind::ManagedWorkspace => {
            canonical_managed_thread_root(canonical_store_root, root)
                .map_err(|_| ConversationWorkspaceError::UnauthorizedThreadRoot)
        }
        ThreadWorkspaceRootKind::ProjectWorkspace => {
            let metadata = std::fs::symlink_metadata(root)?;
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(ConversationWorkspaceError::UnauthorizedThreadRoot);
            }
            std::fs::canonicalize(root).map_err(Into::into)
        }
    }
}

fn prepare_root(root: &Path) -> Result<PathBuf, ConversationWorkspaceError> {
    match std::fs::symlink_metadata(root) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(ConversationWorkspaceError::UnsafeRoot);
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir_all(root)?;
            restrict_directory(root)?;
        }
        Err(error) => return Err(error.into()),
    }
    let canonical = std::fs::canonicalize(root)?;
    let metadata = std::fs::symlink_metadata(root)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(ConversationWorkspaceError::UnsafeRoot);
    }
    Ok(canonical)
}

fn next_workspace_sequence(root: &Path) -> Result<u64, std::io::Error> {
    let mut maximum = 0_u64;
    for entry in std::fs::read_dir(root)? {
        let entry = entry?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Some(sequence) = task_workspace_sequence(&name) else {
            continue;
        };
        maximum = maximum.max(sequence);
    }
    maximum
        .checked_add(1)
        .ok_or_else(|| std::io::Error::other("conversation workspace sequence exhausted"))
}

fn valid_workspace_id(value: &str) -> bool {
    task_workspace_sequence(value).is_some()
        || (value.len() == 16
            && value
                .bytes()
                .all(|byte| b"0123456789abcdefghjkmnpqrstvwxyz".contains(&byte)))
}

fn task_workspace_sequence(value: &str) -> Option<u64> {
    let digits = value.strip_prefix("task-")?;
    (digits.len() >= 6 && digits.bytes().all(|byte| byte.is_ascii_digit()))
        .then(|| digits.parse().ok())
        .flatten()
        .filter(|sequence| *sequence > 0)
}

#[cfg(unix)]
fn restrict_directory(path: &Path) -> Result<(), std::io::Error> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
}

#[cfg(not(unix))]
fn restrict_directory(_path: &Path) -> Result<(), std::io::Error> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn conversation_workspace_allocations_are_unique_and_contained() {
        let temporary = tempfile::tempdir().unwrap();
        let store =
            ConversationWorkspaceStore::new(temporary.path().join("conversation-workspaces-v1"));

        let first = store.prepare().unwrap();
        let second = store.prepare().unwrap();

        assert_ne!(first.cwd(), second.cwd());
        let canonical_root = std::fs::canonicalize(store.root()).unwrap();
        assert!(first.cwd().starts_with(&canonical_root));
        assert!(second.cwd().starts_with(&canonical_root));
        let workspace_id = first
            .cwd()
            .parent()
            .unwrap()
            .file_name()
            .unwrap()
            .to_str()
            .unwrap();
        assert_eq!(workspace_id, "task-000001");
        assert_eq!(
            second
                .cwd()
                .parent()
                .unwrap()
                .file_name()
                .unwrap()
                .to_str()
                .unwrap(),
            "task-000002"
        );
        assert_eq!(first.cwd().file_name().unwrap(), "w");
    }

    #[test]
    fn allocation_continues_after_the_highest_existing_task_directory() {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().join("conversation-workspaces-v1");
        std::fs::create_dir_all(root.join("task-000009")).unwrap();
        std::fs::create_dir_all(root.join("0123456789abcdef")).unwrap();
        let store = ConversationWorkspaceStore::new(root);

        let prepared = store.prepare().unwrap();

        assert_eq!(
            prepared.cwd().parent().unwrap().file_name().unwrap(),
            "task-000010"
        );
    }

    #[test]
    fn uncommitted_empty_workspace_is_removed_but_committed_workspace_is_retained() {
        let temporary = tempfile::tempdir().unwrap();
        let store =
            ConversationWorkspaceStore::new(temporary.path().join("conversation-workspaces-v1"));
        let uncommitted_directory = {
            let prepared = store.prepare().unwrap();
            prepared.cwd().parent().unwrap().to_path_buf()
        };
        assert!(!uncommitted_directory.exists());

        let prepared = store.prepare().unwrap();
        let committed_directory = prepared.cwd().parent().unwrap().to_path_buf();
        prepared.commit();
        assert!(committed_directory.is_dir());
    }

    #[test]
    fn uncommitted_nonempty_workspace_removes_only_its_exact_allocation() {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().join("conversation-workspaces-v1");
        let store = ConversationWorkspaceStore::new(root.clone());
        let retained = store.prepare().unwrap();
        let retained_directory = retained.cwd().parent().unwrap().to_path_buf();
        retained.commit();

        let rolled_back_directory = {
            let prepared = store.prepare().unwrap();
            let directory = prepared.cwd().parent().unwrap().to_path_buf();
            std::fs::create_dir(prepared.cwd().join("ppt-pro-inputs")).unwrap();
            std::fs::write(prepared.cwd().join("ppt-pro-inputs/manifest.json"), b"{}").unwrap();
            directory
        };

        assert!(!rolled_back_directory.exists());
        assert!(retained_directory.is_dir());
        assert!(root.is_dir());
    }

    #[test]
    fn thread_root_registry_resolves_managed_roots_across_store_instances() {
        let temporary = tempfile::tempdir().unwrap();
        let store_root = temporary.path().join("conversation-workspaces-v1");
        let store = ConversationWorkspaceStore::new(store_root.clone());
        let prepared = store.prepare().unwrap();
        let cwd = prepared.cwd().to_path_buf();
        prepared.commit();

        store
            .record_thread_root("thread-1", &cwd, ThreadWorkspaceRootKind::ManagedWorkspace)
            .unwrap();

        let reopened = ConversationWorkspaceStore::new(store_root);
        assert_eq!(
            reopened.resolve_thread_root("thread-1").unwrap(),
            Some(RegisteredThreadWorkspaceRoot {
                canonical_root: cwd,
                kind: ThreadWorkspaceRootKind::ManagedWorkspace,
            })
        );
    }

    #[test]
    fn managed_thread_root_survives_relocating_the_conversation_data_root() {
        let temporary = tempfile::tempdir().unwrap();
        let old_root = temporary.path().join("old/conversation-workspaces-v1");
        let store = ConversationWorkspaceStore::new(old_root.clone());
        let prepared = store.prepare().unwrap();
        let relative =
            PathBuf::from(prepared.cwd().parent().unwrap().file_name().unwrap()).join("w");
        std::fs::write(prepared.cwd().join("history.txt"), b"history").unwrap();
        store
            .record_thread_root(
                "thread-moved",
                prepared.cwd(),
                ThreadWorkspaceRootKind::ManagedWorkspace,
            )
            .unwrap();
        prepared.commit();
        let record_path = thread_root_record_path(
            &old_root.join(THREAD_ROOT_REGISTRY_DIRECTORY),
            "thread-moved",
        );
        let mut legacy: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&record_path).unwrap()).unwrap();
        legacy["version"] = serde_json::json!(1);
        legacy["canonicalRoot"] =
            serde_json::json!(std::fs::canonicalize(old_root.join(&relative)).unwrap());
        std::fs::write(&record_path, serde_json::to_vec(&legacy).unwrap()).unwrap();

        let new_root = temporary.path().join("new/conversation-workspaces-v1");
        std::fs::create_dir_all(new_root.parent().unwrap()).unwrap();
        std::fs::rename(&old_root, &new_root).unwrap();

        let resolved = ConversationWorkspaceStore::new(new_root.clone())
            .resolve_thread_root("thread-moved")
            .unwrap()
            .unwrap();
        assert_eq!(
            resolved.canonical_root,
            std::fs::canonicalize(new_root.join(&relative)).unwrap()
        );
        assert_eq!(
            std::fs::read(resolved.canonical_root.join("history.txt")).unwrap(),
            b"history"
        );
        let migrated: serde_json::Value = serde_json::from_slice(
            &std::fs::read(
                new_root
                    .join(THREAD_ROOT_REGISTRY_DIRECTORY)
                    .join(record_path.file_name().unwrap()),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(migrated["version"], THREAD_ROOT_RECORD_VERSION);
        assert_eq!(
            PathBuf::from(migrated["canonicalRoot"].as_str().unwrap()),
            relative
        );
    }

    #[test]
    fn thread_root_registry_persists_absolute_project_roots() {
        let temporary = tempfile::tempdir().unwrap();
        let store_root = temporary.path().join("conversation-workspaces-v1");
        let project_root = temporary.path().join("project");
        std::fs::create_dir(&project_root).unwrap();
        let project_root = std::fs::canonicalize(project_root).unwrap();
        let store = ConversationWorkspaceStore::new(store_root.clone());

        store
            .record_thread_root(
                "thread-project",
                &project_root,
                ThreadWorkspaceRootKind::ProjectWorkspace,
            )
            .unwrap();

        assert_eq!(
            ConversationWorkspaceStore::new(store_root)
                .resolve_thread_root("thread-project")
                .unwrap()
                .unwrap()
                .canonical_root,
            project_root
        );
    }

    #[test]
    fn thread_root_registry_rejects_invalid_ids_and_managed_roots_outside_the_store() {
        let temporary = tempfile::tempdir().unwrap();
        let store = ConversationWorkspaceStore::new(temporary.path().join("store"));
        let outside = temporary.path().join("outside");
        std::fs::create_dir(&outside).unwrap();

        assert!(
            store
                .record_thread_root(
                    "../thread",
                    &outside,
                    ThreadWorkspaceRootKind::ProjectWorkspace,
                )
                .is_err()
        );
        assert!(
            store
                .record_thread_root(
                    "thread-1",
                    &outside,
                    ThreadWorkspaceRootKind::ManagedWorkspace,
                )
                .is_err()
        );
    }

    #[test]
    fn thread_root_registry_fails_closed_for_corrupt_records_and_missing_roots() {
        let temporary = tempfile::tempdir().unwrap();
        let store_root = temporary.path().join("store");
        let project_root = temporary.path().join("project");
        std::fs::create_dir(&project_root).unwrap();
        let store = ConversationWorkspaceStore::new(store_root.clone());

        store
            .record_thread_root(
                "thread-corrupt",
                &project_root,
                ThreadWorkspaceRootKind::ProjectWorkspace,
            )
            .unwrap();
        let registry = store_root.join(THREAD_ROOT_REGISTRY_DIRECTORY);
        std::fs::write(
            thread_root_record_path(&registry, "thread-corrupt"),
            b"not json",
        )
        .unwrap();
        assert!(matches!(
            store.resolve_thread_root("thread-corrupt"),
            Err(ConversationWorkspaceError::InvalidThreadRootRecord)
        ));

        store
            .record_thread_root(
                "thread-missing",
                &project_root,
                ThreadWorkspaceRootKind::ProjectWorkspace,
            )
            .unwrap();
        std::fs::remove_dir(&project_root).unwrap();
        assert!(store.resolve_thread_root("thread-missing").is_err());
    }

    #[test]
    fn thread_root_registry_rejects_unknown_record_versions() {
        let temporary = tempfile::tempdir().unwrap();
        let store_root = temporary.path().join("store");
        let project_root = temporary.path().join("project");
        std::fs::create_dir(&project_root).unwrap();
        let project_root = std::fs::canonicalize(project_root).unwrap();
        let store = ConversationWorkspaceStore::new(store_root.clone());
        store
            .record_thread_root(
                "thread-version",
                &project_root,
                ThreadWorkspaceRootKind::ProjectWorkspace,
            )
            .unwrap();
        let record_path = thread_root_record_path(
            &store_root.join(THREAD_ROOT_REGISTRY_DIRECTORY),
            "thread-version",
        );
        let mut record: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&record_path).unwrap()).unwrap();
        record["version"] = serde_json::json!(THREAD_ROOT_RECORD_VERSION + 1);
        std::fs::write(&record_path, serde_json::to_vec(&record).unwrap()).unwrap();

        assert!(matches!(
            store.resolve_thread_root("thread-version"),
            Err(ConversationWorkspaceError::InvalidThreadRootRecord)
        ));
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_workspace_root_is_rejected() {
        use std::os::unix::fs::symlink;

        let temporary = tempfile::tempdir().unwrap();
        let real = temporary.path().join("real");
        std::fs::create_dir(&real).unwrap();
        let linked = temporary.path().join("linked");
        symlink(&real, &linked).unwrap();

        let store = ConversationWorkspaceStore::new(linked);
        assert!(matches!(
            store.prepare(),
            Err(ConversationWorkspaceError::UnsafeRoot)
        ));
    }
}

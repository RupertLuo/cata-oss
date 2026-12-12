use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

use sha2::{Digest, Sha256};
use thiserror::Error;

const MAX_INVALIDATION_CHANGES: usize = 10_000;
const MAX_SNAPSHOT_ENTRIES: usize = 100_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ManagedFileEntryKind {
    File,
    Directory,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ManagedFileEntry {
    pub relative_path: String,
    pub name: String,
    pub kind: ManagedFileEntryKind,
    pub size: u64,
    pub modified_at: Option<u64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ManagedFilePage {
    pub entries: Vec<ManagedFileEntry>,
    pub new_entries: Vec<String>,
    pub next_offset: Option<usize>,
    pub revision: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ManagedFileInvalidations {
    pub revision: u64,
    pub changed_paths: Vec<String>,
    pub full_rescan: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct FileFingerprint {
    kind: ManagedFileEntryKind,
    size: u64,
    modified_at: Option<u64>,
}

#[derive(Clone, Debug)]
struct RootSnapshot {
    canonical_root: PathBuf,
    revision: u64,
    entries: HashMap<String, FileFingerprint>,
}

#[derive(Clone, Default)]
pub struct WorkspaceFileService {
    snapshots: Arc<Mutex<HashMap<String, RootSnapshot>>>,
}

impl WorkspaceFileService {
    pub fn list_managed(
        &self,
        _root_key: &str,
        root: &Path,
        directory: &str,
        offset: usize,
        limit: usize,
    ) -> Result<ManagedFilePage, WorkspaceFileError> {
        if limit == 0 || limit > 200 || !valid_relative_path(directory, true) {
            return Err(WorkspaceFileError::InvalidRequest);
        }
        let canonical_root = canonical_real_directory(root)?;
        let canonical_directory = contained_directory(&canonical_root, directory)?;
        let mut entries = Vec::new();
        for item in std::fs::read_dir(&canonical_directory)? {
            let item = item?;
            let name = item
                .file_name()
                .into_string()
                .map_err(|_| WorkspaceFileError::InvalidPath)?;
            if !valid_segment(&name) {
                continue;
            }
            let metadata = std::fs::symlink_metadata(item.path())?;
            if metadata.file_type().is_symlink() {
                return Err(WorkspaceFileError::PathEscape);
            }
            let canonical = std::fs::canonicalize(item.path())?;
            if !canonical.starts_with(&canonical_root) {
                return Err(WorkspaceFileError::PathEscape);
            }
            let kind = if metadata.is_dir() {
                ManagedFileEntryKind::Directory
            } else if metadata.is_file() {
                ManagedFileEntryKind::File
            } else {
                continue;
            };
            let relative_path = if directory.is_empty() {
                name.clone()
            } else {
                format!("{directory}/{name}")
            };
            entries.push(ManagedFileEntry {
                relative_path,
                name,
                kind,
                size: metadata.len(),
                modified_at: modified_at_millis(&metadata),
            });
        }
        entries.sort_by(|left, right| {
            entry_kind_order(left.kind)
                .cmp(&entry_kind_order(right.kind))
                .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
                .then_with(|| left.name.cmp(&right.name))
        });

        let revision = page_revision(&entries);
        let end = offset.saturating_add(limit).min(entries.len());
        let page_entries = if offset >= entries.len() {
            Vec::new()
        } else {
            entries[offset..end].to_vec()
        };
        let next_offset = (end < entries.len()).then_some(end);
        let new_entries = page_entries
            .iter()
            .map(|entry| entry.relative_path.clone())
            .collect();
        Ok(ManagedFilePage {
            entries: page_entries,
            new_entries,
            next_offset,
            revision,
        })
    }

    pub fn read_managed_invalidations(
        &self,
        root_key: &str,
        root: &Path,
    ) -> Result<ManagedFileInvalidations, WorkspaceFileError> {
        if root_key.is_empty() || root_key.len() > 512 {
            return Err(WorkspaceFileError::InvalidRequest);
        }
        let canonical_root = canonical_real_directory(root)?;
        let (entries, overflowed) = snapshot_entries(&canonical_root)?;
        let mut snapshots = self
            .snapshots
            .lock()
            .map_err(|_| WorkspaceFileError::SnapshotUnavailable)?;
        let Some(previous) = snapshots.get(root_key) else {
            snapshots.insert(
                root_key.to_owned(),
                RootSnapshot {
                    canonical_root,
                    revision: 0,
                    entries,
                },
            );
            return Ok(ManagedFileInvalidations {
                revision: 0,
                changed_paths: Vec::new(),
                full_rescan: overflowed,
            });
        };

        let root_changed = previous.canonical_root != canonical_root;
        let mut changed_paths = changed_paths(&previous.entries, &entries);
        let full_rescan =
            overflowed || root_changed || changed_paths.len() > MAX_INVALIDATION_CHANGES;
        if full_rescan {
            changed_paths.clear();
        }
        let changed = full_rescan || !changed_paths.is_empty();
        let revision = previous.revision.saturating_add(u64::from(changed));
        snapshots.insert(
            root_key.to_owned(),
            RootSnapshot {
                canonical_root,
                revision,
                entries,
            },
        );
        Ok(ManagedFileInvalidations {
            revision,
            changed_paths,
            full_rescan,
        })
    }
}

pub fn canonical_managed_thread_root(
    store_root: &Path,
    cwd: &Path,
) -> Result<PathBuf, WorkspaceFileError> {
    let store = canonical_real_directory(store_root)?;
    let root = canonical_real_directory(cwd)?;
    let workspace = root
        .parent()
        .ok_or(WorkspaceFileError::OutsideManagedRoot)?;
    if root.file_name().and_then(|name| name.to_str()) != Some("w")
        || workspace.parent() != Some(store.as_path())
        || !workspace
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(valid_workspace_id)
    {
        return Err(WorkspaceFileError::OutsideManagedRoot);
    }
    Ok(root)
}

#[derive(Debug, Error)]
pub enum WorkspaceFileError {
    #[error("invalid workspace file request")]
    InvalidRequest,
    #[error("workspace path is invalid")]
    InvalidPath,
    #[error("workspace path escaped its authorized root")]
    PathEscape,
    #[error("conversation workspace is outside the managed root")]
    OutsideManagedRoot,
    #[error("workspace invalidation snapshot is unavailable")]
    SnapshotUnavailable,
    #[error("workspace filesystem is unavailable")]
    Io(#[from] std::io::Error),
}

impl WorkspaceFileError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidRequest => "workspace_file_request_invalid",
            Self::InvalidPath => "workspace_path_invalid",
            Self::PathEscape | Self::OutsideManagedRoot => "workspace_path_escape",
            Self::SnapshotUnavailable => "workspace_snapshot_unavailable",
            Self::Io(_) => "workspace_filesystem_unavailable",
        }
    }
}

fn canonical_real_directory(path: &Path) -> Result<PathBuf, WorkspaceFileError> {
    let metadata = std::fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(WorkspaceFileError::PathEscape);
    }
    Ok(std::fs::canonicalize(path)?)
}

fn contained_directory(root: &Path, relative: &str) -> Result<PathBuf, WorkspaceFileError> {
    if !valid_relative_path(relative, true) {
        return Err(WorkspaceFileError::InvalidPath);
    }
    let candidate = relative
        .split('/')
        .filter(|segment| !segment.is_empty())
        .fold(root.to_path_buf(), |path, segment| path.join(segment));
    let canonical = canonical_real_directory(&candidate)?;
    if !canonical.starts_with(root) {
        return Err(WorkspaceFileError::PathEscape);
    }
    Ok(canonical)
}

fn snapshot_entries(
    root: &Path,
) -> Result<(HashMap<String, FileFingerprint>, bool), WorkspaceFileError> {
    let mut entries = HashMap::new();
    let mut pending = vec![(root.to_path_buf(), String::new())];
    while let Some((directory, relative_directory)) = pending.pop() {
        let canonical = canonical_real_directory(&directory)?;
        if !canonical.starts_with(root) {
            return Err(WorkspaceFileError::PathEscape);
        }
        for item in std::fs::read_dir(canonical)? {
            let item = item?;
            let name = item
                .file_name()
                .into_string()
                .map_err(|_| WorkspaceFileError::InvalidPath)?;
            if !valid_segment(&name) {
                continue;
            }
            let metadata = std::fs::symlink_metadata(item.path())?;
            if metadata.file_type().is_symlink() {
                return Err(WorkspaceFileError::PathEscape);
            }
            let item_path = std::fs::canonicalize(item.path())?;
            if !item_path.starts_with(root) {
                return Err(WorkspaceFileError::PathEscape);
            }
            let relative_path = if relative_directory.is_empty() {
                name
            } else {
                format!("{relative_directory}/{name}")
            };
            let kind = if metadata.is_dir() {
                ManagedFileEntryKind::Directory
            } else if metadata.is_file() {
                ManagedFileEntryKind::File
            } else {
                continue;
            };
            entries.insert(
                relative_path.clone(),
                FileFingerprint {
                    kind,
                    size: metadata.len(),
                    modified_at: modified_at_millis(&metadata),
                },
            );
            if entries.len() >= MAX_SNAPSHOT_ENTRIES {
                return Ok((entries, true));
            }
            if kind == ManagedFileEntryKind::Directory {
                pending.push((item_path, relative_path));
            }
        }
    }
    Ok((entries, false))
}

fn changed_paths(
    previous: &HashMap<String, FileFingerprint>,
    current: &HashMap<String, FileFingerprint>,
) -> Vec<String> {
    let paths = previous
        .keys()
        .chain(current.keys())
        .cloned()
        .collect::<HashSet<_>>();
    let mut changed = paths
        .into_iter()
        .filter(|path| previous.get(path) != current.get(path))
        .collect::<Vec<_>>();
    changed.sort();
    changed
}

fn page_revision(entries: &[ManagedFileEntry]) -> String {
    let mut digest = Sha256::new();
    for entry in entries {
        digest.update(entry.relative_path.as_bytes());
        digest.update([entry_kind_order(entry.kind)]);
        digest.update(entry.size.to_le_bytes());
        digest.update(entry.modified_at.unwrap_or_default().to_le_bytes());
    }
    hex::encode(digest.finalize())
}

fn modified_at_millis(metadata: &std::fs::Metadata) -> Option<u64> {
    metadata
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|duration| u64::try_from(duration.as_millis()).ok())
}

fn entry_kind_order(kind: ManagedFileEntryKind) -> u8 {
    match kind {
        ManagedFileEntryKind::Directory => 0,
        ManagedFileEntryKind::File => 1,
    }
}

fn valid_relative_path(value: &str, allow_empty: bool) -> bool {
    if value.is_empty() {
        return allow_empty;
    }
    if value.len() > 4096
        || value.starts_with('/')
        || value.ends_with('/')
        || value.contains(['\\', '\0'])
        || value.as_bytes().get(1) == Some(&b':')
        || Path::new(value)
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return false;
    }
    value.split('/').all(valid_segment)
}

fn valid_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && !segment.starts_with('.')
        && !segment.contains(['/', '\\', '\0'])
}

fn valid_workspace_id(value: &str) -> bool {
    let numbered = value.strip_prefix("task-").is_some_and(|digits| {
        digits.len() >= 6
            && digits.bytes().all(|byte| byte.is_ascii_digit())
            && digits.parse::<u64>().is_ok_and(|sequence| sequence > 0)
    });
    numbered
        || (value.len() == 16
            && value
                .bytes()
                .all(|byte| b"0123456789abcdefghjkmnpqrstvwxyz".contains(&byte)))
}

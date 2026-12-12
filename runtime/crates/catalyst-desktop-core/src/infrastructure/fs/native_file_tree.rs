//! Native filesystem access with the established project path and visibility policy.

use crate::application::file_tree_service::{
    FileEntry, FileEntryKind, FileTreeError, FileTreePage, HiddenFilePolicy,
};
use crate::infrastructure::fs::path_policy::{canonical_root, resolve_existing};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

pub struct NativeFileTree {
    root: PathBuf,
    hidden_policy: HiddenFilePolicy,
}

impl NativeFileTree {
    pub fn new(
        root: impl AsRef<Path>,
        hidden_policy: HiddenFilePolicy,
    ) -> Result<Self, FileTreeError> {
        Ok(Self {
            root: canonical_root(root.as_ref())?,
            hidden_policy,
        })
    }

    pub fn list_directory(
        &self,
        relative_directory: impl AsRef<Path>,
        offset: usize,
        limit: usize,
    ) -> Result<FileTreePage, FileTreeError> {
        if limit == 0 {
            return Err(FileTreeError::InvalidPageSize);
        }
        let relative_directory = relative_directory.as_ref();
        let directory = resolve_existing(&self.root, relative_directory)?;
        let mut entries = Vec::new();
        for result in fs::read_dir(&directory).map_err(|source| FileTreeError::Io {
            path: relative_directory.to_owned(),
            source,
        })? {
            let entry = result.map_err(|source| FileTreeError::Io {
                path: relative_directory.to_owned(),
                source,
            })?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if self.hidden_policy == HiddenFilePolicy::Exclude && name.starts_with('.') {
                continue;
            }
            let metadata =
                fs::symlink_metadata(entry.path()).map_err(|source| FileTreeError::Io {
                    path: relative_directory.join(&name),
                    source,
                })?;
            if symlink_entry(&metadata) {
                continue;
            }
            let kind = if metadata.is_dir() {
                FileEntryKind::Directory
            } else {
                FileEntryKind::File
            };
            entries.push(FileEntry {
                relative_path: relative_directory.join(&name),
                name,
                kind,
                size: metadata.len(),
                modified_at: metadata
                    .modified()
                    .ok()
                    .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                    .map(|duration| duration.as_secs()),
            });
        }
        entries.sort_by(|left, right| {
            kind_rank(left.kind)
                .cmp(&kind_rank(right.kind))
                .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
                .then_with(|| left.name.cmp(&right.name))
        });
        let revision = revision(&entries);
        let end = offset.saturating_add(limit).min(entries.len());
        let page = if offset < entries.len() {
            entries[offset..end].to_vec()
        } else {
            Vec::new()
        };
        Ok(FileTreePage {
            entries: page,
            next_offset: (end < entries.len()).then_some(end),
            revision,
        })
    }

    pub fn delete_file(&self, relative_file: impl AsRef<Path>) -> Result<bool, FileTreeError> {
        let relative_file = relative_file.as_ref();
        let file = match resolve_existing(&self.root, relative_file) {
            Ok(file) => file,
            Err(FileTreeError::Io { source, .. })
                if source.kind() == std::io::ErrorKind::NotFound =>
            {
                return Ok(false);
            }
            Err(error) => return Err(error),
        };
        if !file.is_file() {
            return Err(FileTreeError::NotFile {
                path: relative_file.to_owned(),
            });
        }
        fs::remove_file(&file).map_err(|source| FileTreeError::Io {
            path: relative_file.to_owned(),
            source,
        })?;
        Ok(true)
    }
}

fn kind_rank(kind: FileEntryKind) -> u8 {
    match kind {
        FileEntryKind::Directory => 0,
        FileEntryKind::File => 1,
    }
}

fn symlink_entry(metadata: &fs::Metadata) -> bool {
    metadata.file_type().is_symlink() || platform_reparse_attribute(metadata)
}

#[cfg(windows)]
fn platform_reparse_attribute(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn platform_reparse_attribute(_metadata: &fs::Metadata) -> bool {
    false
}

fn revision(entries: &[FileEntry]) -> String {
    let mut hash = Sha256::new();
    for entry in entries {
        hash.update(entry.relative_path.to_string_lossy().as_bytes());
        hash.update([kind_rank(entry.kind)]);
        hash.update(entry.size.to_le_bytes());
        hash.update(entry.modified_at.unwrap_or_default().to_le_bytes());
    }
    format!("{:x}", hash.finalize())
}

//! File tree request/result types.
//!
//! `FileTreeService` is a compatibility export for the native filesystem adapter.
//! New filesystem composition should use `infrastructure::fs::native_file_tree::NativeFileTree`.

use std::path::PathBuf;
use thiserror::Error;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HiddenFilePolicy {
    Include,
    Exclude,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileEntryKind {
    File,
    Directory,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileEntry {
    pub relative_path: PathBuf,
    pub name: String,
    pub kind: FileEntryKind,
    pub size: u64,
    pub modified_at: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileTreePage {
    pub entries: Vec<FileEntry>,
    pub next_offset: Option<usize>,
    pub revision: String,
}

#[derive(Debug, Error)]
pub enum FileTreeError {
    #[error("project root does not exist: {path}")]
    MissingRoot { path: PathBuf },
    #[error("path escapes project root: {path}")]
    PathEscape { path: PathBuf },
    #[error("file tree I/O failed for {path}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("page size must be greater than zero")]
    InvalidPageSize,
    #[error("path is not a file: {path}")]
    NotFile { path: PathBuf },
}

// Preserve the historical public constructor path without keeping I/O in this module.
pub use crate::infrastructure::fs::native_file_tree::NativeFileTree as FileTreeService;

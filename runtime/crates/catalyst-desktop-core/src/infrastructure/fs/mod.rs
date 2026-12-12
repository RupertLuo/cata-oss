pub mod native_workspace_watcher;
pub mod path_policy;

use crate::application::ports::project_repository::{ProjectFilesystem, ProjectFilesystemError};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, Default)]
pub struct NativeProjectFilesystem;

impl ProjectFilesystem for NativeProjectFilesystem {
    fn canonical_directory(&self, path: &Path) -> Result<PathBuf, ProjectFilesystemError> {
        let metadata = fs::metadata(path).map_err(|source| ProjectFilesystemError::Io {
            path: path.to_owned(),
            source,
        })?;
        if !metadata.is_dir() {
            return Err(ProjectFilesystemError::InvalidDirectory {
                path: path.to_owned(),
            });
        }
        fs::canonicalize(path).map_err(|source| ProjectFilesystemError::Io {
            path: path.to_owned(),
            source,
        })
    }
}
pub mod artifact_store;

pub mod native_file_tree;

pub mod artifact_copy_gateway;

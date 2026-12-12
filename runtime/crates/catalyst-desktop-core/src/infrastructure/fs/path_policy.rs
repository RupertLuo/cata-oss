use std::path::{Component, Path, PathBuf};

use crate::application::file_tree_service::FileTreeError;

pub fn canonical_root(root: &Path) -> Result<PathBuf, FileTreeError> {
    if !root.is_dir() {
        return Err(FileTreeError::MissingRoot {
            path: root.to_owned(),
        });
    }
    std::fs::canonicalize(root).map_err(|source| FileTreeError::Io {
        path: root.to_owned(),
        source,
    })
}

pub fn resolve_existing(root: &Path, relative: &Path) -> Result<PathBuf, FileTreeError> {
    if relative.is_absolute()
        || relative.components().any(|component| {
            matches!(
                component,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return Err(FileTreeError::PathEscape {
            path: relative.to_owned(),
        });
    }
    let candidate = root.join(relative);
    let canonical = std::fs::canonicalize(&candidate).map_err(|source| FileTreeError::Io {
        path: relative.to_owned(),
        source,
    })?;
    if !canonical.starts_with(root) {
        return Err(FileTreeError::PathEscape {
            path: relative.to_owned(),
        });
    }
    Ok(canonical)
}

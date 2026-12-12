use crate::application::workspace::ports::WorkspaceFiles;
use catalyst_desktop_core::application::file_tree_service::{
    FileTreeError, FileTreePage, HiddenFilePolicy,
};
use catalyst_desktop_core::infrastructure::fs::native_file_tree::NativeFileTree;
use std::path::Path;
pub(crate) struct NativeWorkspaceFiles;
impl WorkspaceFiles for NativeWorkspaceFiles {
    fn list_directory(
        &self,
        root: &Path,
        relative: &str,
        offset: usize,
        limit: usize,
    ) -> Result<FileTreePage, FileTreeError> {
        NativeFileTree::new(root, HiddenFilePolicy::Exclude)?
            .list_directory(relative, offset, limit)
    }
    fn delete_file(&self, root: &Path, relative: &str) -> Result<bool, FileTreeError> {
        NativeFileTree::new(root, HiddenFilePolicy::Exclude)?.delete_file(relative)
    }
}

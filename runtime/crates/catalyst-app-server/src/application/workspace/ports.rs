use super::thread_metadata_service::ThreadMetadataRepository;
use catalyst_desktop_core::application::file_tree_service::{FileTreeError, FileTreePage};
use catalyst_desktop_core::application::ports::placement_repository::PlacementRepository;
use catalyst_desktop_core::application::ports::project_repository::ProjectRepository;
use std::collections::BTreeSet;
use std::path::Path;

/// A session preserves the existing serialization boundary across a complete request.
/// Repository methods must not independently release and reacquire that boundary.
pub(crate) trait WorkspaceSessionFactory: Send + Sync {
    fn open(&self) -> Result<Box<dyn WorkspaceSession + '_>, WorkspaceUnavailable>;
}

#[derive(Debug)]
pub(crate) struct WorkspaceUnavailable;

pub(crate) trait WorkspaceSession {
    fn projects(&self) -> Box<dyn ProjectRepository + '_>;
    fn placements(&self) -> Box<dyn PlacementRepository + '_>;
    fn thread_metadata(&self) -> Box<dyn ThreadMetadataRepository + '_>;
    fn observe_new_entries(
        &self,
        project_id: &str,
        relative_directory: &str,
        current_paths: &BTreeSet<String>,
    ) -> Result<Vec<String>, String>;
}

/// Filesystem access is separate from the workspace database session.
pub(crate) trait WorkspaceFiles: Send + Sync {
    fn list_directory(
        &self,
        root: &Path,
        relative: &str,
        offset: usize,
        limit: usize,
    ) -> Result<FileTreePage, FileTreeError>;
    fn delete_file(&self, root: &Path, relative: &str) -> Result<bool, FileTreeError>;
}

#[derive(Clone, Debug, Default)]
pub(crate) struct FileInvalidation {
    pub revision: u64,
    pub changed_paths: Vec<String>,
    pub full_rescan: bool,
}

pub(crate) trait WorkspaceWatchers: Send + Sync {
    fn ensure(&self, project_id: &str, root: &Path) -> Result<(), String>;
    fn read(&self, project_id: &str) -> Result<FileInvalidation, String>;
}

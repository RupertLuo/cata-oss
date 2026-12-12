use std::path::PathBuf;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WorkspaceInvalidation {
    PathsChanged { revision: u64, paths: Vec<PathBuf> },
    FullRescan { revision: u64 },
}

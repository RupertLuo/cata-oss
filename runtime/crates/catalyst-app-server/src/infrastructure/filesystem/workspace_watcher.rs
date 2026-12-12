use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use crate::application::workspace::ports::{FileInvalidation, WorkspaceWatchers};
use catalyst_desktop_core::application::ports::workspace_watcher::WorkspaceInvalidation;
use catalyst_desktop_core::infrastructure::fs::native_workspace_watcher::{
    NativeWorkspaceWatcher, WorkspaceWatcherError,
};

#[derive(Debug)]
pub(crate) enum WorkspaceWatcherRegistryError {
    Unavailable,
    Watcher(WorkspaceWatcherError),
}

impl std::fmt::Display for WorkspaceWatcherRegistryError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unavailable => formatter.write_str("workspace watcher registry is unavailable"),
            Self::Watcher(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for WorkspaceWatcherRegistryError {}

impl From<WorkspaceWatcherError> for WorkspaceWatcherRegistryError {
    fn from(error: WorkspaceWatcherError) -> Self {
        Self::Watcher(error)
    }
}

#[derive(Default)]
pub(crate) struct WorkspaceWatcherRegistry {
    watchers: Mutex<HashMap<String, WorkspaceWatcherState>>,
}

struct WorkspaceWatcherState {
    watcher: NativeWorkspaceWatcher,
    latest: FileInvalidation,
}

impl std::fmt::Debug for WorkspaceWatcherRegistry {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("WorkspaceWatcherRegistry")
            .finish_non_exhaustive()
    }
}

impl WorkspaceWatcherRegistry {
    pub(crate) fn ensure(
        &self,
        project_id: &str,
        root: &Path,
    ) -> Result<(), WorkspaceWatcherRegistryError> {
        let mut watchers = self
            .watchers
            .lock()
            .map_err(|_| WorkspaceWatcherRegistryError::Unavailable)?;
        if !watchers.contains_key(project_id) {
            watchers.insert(
                project_id.to_string(),
                WorkspaceWatcherState {
                    watcher: NativeWorkspaceWatcher::watch(root)?,
                    latest: FileInvalidation {
                        revision: 0,
                        changed_paths: Vec::new(),
                        full_rescan: false,
                    },
                },
            );
        }
        Ok(())
    }

    pub(crate) fn read(
        &self,
        project_id: &str,
    ) -> Result<FileInvalidation, WorkspaceWatcherRegistryError> {
        let mut watchers = self
            .watchers
            .lock()
            .map_err(|_| WorkspaceWatcherRegistryError::Unavailable)?;
        let state = watchers
            .get_mut(project_id)
            .ok_or(WorkspaceWatcherRegistryError::Unavailable)?;
        match state.watcher.recv_timeout(Duration::from_millis(1)) {
            Ok(WorkspaceInvalidation::PathsChanged { revision, paths }) => {
                state.latest = FileInvalidation {
                    revision,
                    changed_paths: paths
                        .into_iter()
                        .map(|path| path.to_string_lossy().replace('\\', "/"))
                        // Hidden entries are excluded from the file listing, so reporting them
                        // here only produces invalidations the consumer must reject.
                        .filter(|path| !path.split('/').any(|segment| segment.starts_with('.')))
                        .collect(),
                    full_rescan: false,
                };
                Ok(state.latest.clone())
            }
            Ok(WorkspaceInvalidation::FullRescan { revision }) => {
                state.latest = FileInvalidation {
                    revision,
                    changed_paths: Vec::new(),
                    full_rescan: true,
                };
                Ok(state.latest.clone())
            }
            Err(WorkspaceWatcherError::Timeout) => Ok(state.latest.clone()),
            Err(error) => Err(error.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::time::Duration;

    use super::WorkspaceWatcherRegistry;

    #[test]
    fn repeated_reads_retain_the_latest_authoritative_invalidation() {
        let directory = tempfile::tempdir().unwrap();
        let registry = WorkspaceWatcherRegistry::default();
        registry.ensure("project-a", directory.path()).unwrap();
        assert_eq!(registry.read("project-a").unwrap().revision, 0);

        fs::write(directory.path().join("changed.txt"), "changed").unwrap();
        let changed = (0..100)
            .find_map(|_| {
                let response = registry.read("project-a").unwrap();
                if response.revision > 0 {
                    Some(response)
                } else {
                    std::thread::sleep(Duration::from_millis(10));
                    None
                }
            })
            .expect("watcher did not observe the file change");
        assert!(
            changed
                .changed_paths
                .iter()
                .any(|path| path == "changed.txt")
        );

        let latest = registry.read("project-a").unwrap();
        assert!(latest.revision >= changed.revision);
        assert!(
            latest
                .changed_paths
                .iter()
                .any(|path| path == "changed.txt")
        );
    }

    #[test]
    fn reads_never_surface_dot_prefixed_paths() {
        let directory = tempfile::tempdir().unwrap();
        let registry = WorkspaceWatcherRegistry::default();
        registry.ensure("project-a", directory.path()).unwrap();

        fs::create_dir(directory.path().join(".hidden")).unwrap();
        fs::write(directory.path().join(".hidden").join("nested.txt"), "x").unwrap();
        fs::write(directory.path().join(".DS_Store"), "x").unwrap();
        fs::write(directory.path().join("visible.txt"), "x").unwrap();

        let mut observed = Vec::new();
        let saw_visible = (0..100)
            .find_map(|_| {
                let response = registry.read("project-a").unwrap();
                observed.extend(response.changed_paths.iter().cloned());
                if observed.iter().any(|path| path == "visible.txt") {
                    Some(())
                } else {
                    std::thread::sleep(Duration::from_millis(10));
                    None
                }
            })
            .is_some();
        assert!(saw_visible, "watcher did not observe the visible file");
        assert!(
            !observed
                .iter()
                .any(|path| path.split('/').any(|segment| segment.starts_with('.'))),
            "dot-prefixed paths leaked to the invalidation consumer: {observed:?}"
        );
    }
}

impl WorkspaceWatchers for WorkspaceWatcherRegistry {
    fn ensure(&self, project_id: &str, root: &Path) -> Result<(), String> {
        self.ensure(project_id, root)
            .map_err(|error| error.to_string())
    }
    fn read(&self, project_id: &str) -> Result<FileInvalidation, String> {
        self.read(project_id).map_err(|error| error.to_string())
    }
}

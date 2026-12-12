//! Owns workspace resources shared by product handlers; controllers do not act as containers.
use crate::application::workspace::workspace_service::WorkspaceService;
use crate::infrastructure::filesystem::{
    workspace_files::NativeWorkspaceFiles, workspace_watcher::WorkspaceWatcherRegistry,
};
use crate::infrastructure::sqlite::{SharedDatabase, workspace_session::SqliteWorkspaceSessions};
use crate::rpc::workspace_controller::WorkspaceController;
use crate::turn_context_extension::NativeThreadActivityRegistry;
use catalyst_desktop_core::infrastructure::fs::NativeProjectFilesystem;
use catalyst_desktop_core::infrastructure::sqlite::{WorkspaceDatabase, WorkspaceDatabaseError};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub(crate) struct WorkspaceResources {
    database: SharedDatabase,
    path: PathBuf,
    activity: Arc<NativeThreadActivityRegistry>,
    controller: WorkspaceController,
}
impl WorkspaceResources {
    pub(crate) fn open(
        path: impl AsRef<Path>,
        activity: Arc<NativeThreadActivityRegistry>,
    ) -> Result<Self, WorkspaceDatabaseError> {
        let path = path.as_ref().to_path_buf();
        let database = Arc::new(Mutex::new(WorkspaceDatabase::open(&path)?));
        let service = WorkspaceService::new(
            Arc::new(SqliteWorkspaceSessions(Arc::clone(&database))),
            Arc::new(NativeProjectFilesystem),
            Arc::new(NativeWorkspaceFiles),
            Arc::new(WorkspaceWatcherRegistry::default()),
            activity.clone(),
        );
        Ok(Self {
            database,
            path,
            activity,
            controller: WorkspaceController::new(service),
        })
    }
    pub(crate) fn database(&self) -> SharedDatabase {
        Arc::clone(&self.database)
    }
    pub(crate) fn path(&self) -> PathBuf {
        self.path.clone()
    }
    pub(crate) fn activity(&self) -> Arc<NativeThreadActivityRegistry> {
        Arc::clone(&self.activity)
    }
    pub(crate) fn into_controller(self) -> WorkspaceController {
        self.controller
    }
}

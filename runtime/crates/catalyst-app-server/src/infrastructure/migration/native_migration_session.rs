use std::path::{Path, PathBuf};
use std::sync::MutexGuard;

use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;
use catalyst_desktop_core::migration::{
    IbToolsSource, LegacyHistoryRecord, LegacyHistoryService, MigrationExecutor, MigrationPlan,
    MigrationReport, build_migration_plan,
};

use crate::application::migration::ports::{
    MigrationError, MigrationSession, MigrationSessionFactory,
};
use crate::infrastructure::sqlite::SharedDatabase;

pub(crate) struct NativeMigrationSessions {
    database: SharedDatabase,
    codex_home: PathBuf,
    source_root: Option<PathBuf>,
}

impl NativeMigrationSessions {
    pub(crate) fn new(
        database: SharedDatabase,
        codex_home: PathBuf,
        source_root: Option<PathBuf>,
    ) -> Self {
        Self {
            database,
            codex_home,
            source_root,
        }
    }
}

impl MigrationSessionFactory for NativeMigrationSessions {
    fn open(&self) -> Result<Box<dyn MigrationSession + '_>, MigrationError> {
        Ok(Box::new(NativeMigrationSession {
            database: self
                .database
                .lock()
                .map_err(|_| MigrationError::Unavailable)?,
            codex_home: &self.codex_home,
            source: self.source_root.as_ref().map(IbToolsSource::new),
        }))
    }
}

struct NativeMigrationSession<'a> {
    database: MutexGuard<'a, WorkspaceDatabase>,
    codex_home: &'a Path,
    source: Option<IbToolsSource>,
}

impl MigrationSession for NativeMigrationSession<'_> {
    fn status(&self) -> Result<MigrationReport, MigrationError> {
        MigrationExecutor::new(self.database.connection(), self.codex_home)
            .status()
            .map_err(|_| MigrationError::Unavailable)
    }

    fn source_available(&self) -> bool {
        self.source
            .as_ref()
            .is_some_and(IbToolsSource::is_available)
    }

    fn plan(&self) -> Result<MigrationPlan, MigrationError> {
        self.source
            .as_ref()
            .map(build_migration_plan)
            .ok_or(MigrationError::SourceUnavailable)
    }

    fn execute(&self, plan: &MigrationPlan) -> Result<MigrationReport, MigrationError> {
        MigrationExecutor::new(self.database.connection(), self.codex_home)
            .execute(plan)
            .map_err(|_| MigrationError::Unavailable)
    }

    fn histories(&self) -> Result<Vec<LegacyHistoryRecord>, MigrationError> {
        LegacyHistoryService::new(self.database.connection())
            .list()
            .map_err(|_| MigrationError::Unavailable)
    }

    fn bind_continuation(
        &self,
        source_session_id: &str,
        native_thread_id: &str,
    ) -> Result<(), MigrationError> {
        LegacyHistoryService::new(self.database.connection())
            .bind_continuation(source_session_id, native_thread_id)
            .map_err(|_| MigrationError::Unavailable)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[test]
    fn request_retains_database_lock_through_source_and_history_operations() {
        let directory = tempfile::tempdir().unwrap();
        let database = Arc::new(Mutex::new(
            WorkspaceDatabase::open(directory.path().join("workspace.sqlite")).unwrap(),
        ));
        let sessions = NativeMigrationSessions::new(
            Arc::clone(&database),
            directory.path().join("codex"),
            Some(directory.path().join("missing-source")),
        );
        let request = sessions.open().unwrap();
        assert!(database.try_lock().is_err());
        request.status().unwrap();
        assert!(!request.source_available());
        assert!(request.histories().unwrap().is_empty());
        assert!(database.try_lock().is_err());
        drop(request);
        assert!(database.try_lock().is_ok());
    }
}

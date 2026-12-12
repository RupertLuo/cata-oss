use crate::application::updates::ports::{UpdateRecoveryApi, UpdateRecoveryReadError};
use crate::application::updates::types::{UpdateRecovery, UpdateRecoveryOutcome};
use catalyst_desktop_core::infrastructure::sqlite::update_journal_repository::{
    SqliteUpdateJournalRepository, TerminalPhase,
};

use crate::infrastructure::sqlite::SharedDatabase as SharedWorkspaceDatabase;

pub(crate) struct WorkspaceUpdateRecoveryReader {
    database: SharedWorkspaceDatabase,
}

impl WorkspaceUpdateRecoveryReader {
    pub(crate) fn new(database: SharedWorkspaceDatabase) -> Self {
        Self { database }
    }
}

impl UpdateRecoveryApi for WorkspaceUpdateRecoveryReader {
    fn latest(&self) -> Result<Option<UpdateRecovery>, UpdateRecoveryReadError> {
        let database = self
            .database
            .lock()
            .map_err(|_| UpdateRecoveryReadError::DatabaseUnavailable)?;
        let repo = SqliteUpdateJournalRepository::new(database.connection());
        let entry = repo
            .latest_terminal()
            .map_err(|_| UpdateRecoveryReadError::RecordUnavailable)?;
        Ok(entry.map(|e| UpdateRecovery {
            release_id: e.release_id,
            version: e.version,
            outcome: match e.phase {
                TerminalPhase::Committed => UpdateRecoveryOutcome::Committed,
                TerminalPhase::RolledBack => UpdateRecoveryOutcome::RolledBack,
            },
            occurred_at: e.occurred_at,
        }))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use crate::application::updates::types::UpdateRecoveryOutcome;
    use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;

    use super::{UpdateRecoveryApi, WorkspaceUpdateRecoveryReader};

    #[test]
    fn reads_the_latest_committed_or_rolled_back_update_from_sqlite() {
        let directory = tempfile::tempdir().unwrap();
        let database = Arc::new(Mutex::new(
            WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap(),
        ));
        database
            .lock()
            .unwrap()
            .connection()
            .execute(
                "INSERT INTO desktop_update_journal(
                release_id, version, phase, database_backup_path,
                previous_installer_sha512, created_at, updated_at
             ) VALUES ('release-1', '1.2.0', 'rolled_back', 'backup', ?1, 1, 42)",
                ["a".repeat(128)],
            )
            .unwrap();
        let reader = WorkspaceUpdateRecoveryReader::new(database);

        let recovery = reader.latest().unwrap().unwrap();

        assert_eq!(recovery.release_id, "release-1");
        assert_eq!(recovery.version, "1.2.0");
        assert_eq!(recovery.outcome, UpdateRecoveryOutcome::RolledBack);
        assert_eq!(recovery.occurred_at, 42);
    }
}

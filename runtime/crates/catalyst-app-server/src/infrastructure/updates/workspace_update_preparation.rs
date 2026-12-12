use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, TryLockError};
use std::time::{SystemTime, UNIX_EPOCH};

use catalyst_desktop_core::application::ports::update_preparation::{
    UpdateBlockers, UpdateJournalEntry, UpdatePreparationPort,
};
use catalyst_desktop_core::application::update_service::UpdatePreparationError;
use catalyst_desktop_core::infrastructure::sqlite::update_journal_repository::SqliteUpdateJournalRepository;

use crate::application::updates::mutation_gate::DesktopMutationGate;
use crate::infrastructure::sqlite::SharedDatabase as SharedWorkspaceDatabase;
use crate::turn_context_extension::NativeThreadActivityRegistry;

static BACKUP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

pub(crate) struct WorkspaceUpdatePreparationPort {
    activity: Arc<NativeThreadActivityRegistry>,
    database: SharedWorkspaceDatabase,
    database_path: PathBuf,
    gate: Arc<DesktopMutationGate>,
}

impl WorkspaceUpdatePreparationPort {
    pub(crate) fn new(
        activity: Arc<NativeThreadActivityRegistry>,
        database: SharedWorkspaceDatabase,
        database_path: PathBuf,
        gate: Arc<DesktopMutationGate>,
    ) -> Self {
        Self {
            activity,
            database,
            database_path,
            gate,
        }
    }
}

impl UpdatePreparationPort for WorkspaceUpdatePreparationPort {
    fn blockers(&self) -> Result<UpdateBlockers, UpdatePreparationError> {
        let database_transaction = match self.database.try_lock() {
            Ok(_) => false,
            Err(TryLockError::WouldBlock) | Err(TryLockError::Poisoned(_)) => true,
        };
        Ok(UpdateBlockers {
            active_turn: self.activity.is_busy(),
            approval: false,
            cancel_finalization: false,
            artifact_mutation: database_transaction,
            migration: database_transaction,
            database_transaction,
        })
    }

    fn block_new_runs(&self) -> Result<(), UpdatePreparationError> {
        self.gate.close();
        Ok(())
    }

    fn close_mutations(&self) -> Result<(), UpdatePreparationError> {
        self.gate.close();
        Ok(())
    }

    fn flush_rollout(&self) -> Result<(), UpdatePreparationError> {
        if self.activity.is_busy() {
            return Err(UpdatePreparationError::StepFailed("flush_rollout"));
        }
        Ok(())
    }

    fn flush_sqlite(&self) -> Result<(), UpdatePreparationError> {
        let database = self
            .database
            .lock()
            .map_err(|_| UpdatePreparationError::StepFailed("flush_sqlite"))?;
        let repo = SqliteUpdateJournalRepository::new(database.connection());
        repo.flush_wal()
            .map_err(|_| UpdatePreparationError::StepFailed("flush_sqlite"))
    }

    fn wait_for_artifacts(&self) -> Result<(), UpdatePreparationError> {
        self.database
            .lock()
            .map(|_| ())
            .map_err(|_| UpdatePreparationError::StepFailed("wait_for_artifacts"))
    }

    fn backup_database(&self, release_id: &str) -> Result<String, UpdatePreparationError> {
        let parent = self
            .database_path
            .parent()
            .ok_or(UpdatePreparationError::StepFailed("backup_database"))?;
        let directory = parent.join("updates").join("backups");
        std::fs::create_dir_all(&directory)
            .map_err(|_| UpdatePreparationError::StepFailed("backup_database"))?;
        let safe_release = release_id
            .chars()
            .filter(|character| {
                character.is_ascii_alphanumeric() || *character == '-' || *character == '_'
            })
            .collect::<String>();
        if safe_release.is_empty() {
            return Err(UpdatePreparationError::StepFailed("backup_database"));
        }
        let backup = directory.join(format!(
            "workspace-{safe_release}-{}-{}-{}.sqlite3",
            unix_time_nanos(),
            std::process::id(),
            BACKUP_SEQUENCE.fetch_add(1, Ordering::Relaxed),
        ));
        let database = self
            .database
            .lock()
            .map_err(|_| UpdatePreparationError::StepFailed("backup_database"))?;
        let repo = SqliteUpdateJournalRepository::new(database.connection());
        repo.vacuum_into(backup.to_string_lossy().as_ref())
            .map_err(|_| UpdatePreparationError::StepFailed("backup_database"))?;
        Ok(backup.to_string_lossy().into_owned())
    }

    fn write_journal(&self, entry: &UpdateJournalEntry) -> Result<(), UpdatePreparationError> {
        let database = self
            .database
            .lock()
            .map_err(|_| UpdatePreparationError::StepFailed("write_journal"))?;
        // Supersede any abandoned pending preparation left behind by an earlier,
        // interrupted update. The desktop update journal must hold at most one
        // `pending` row: the bootstrapper's post-install recovery (`load_pending`)
        // requires it, and a leftover row from a prior release would otherwise block
        // every future update, surfacing as "restart to update" being silently
        // rejected.
        let repo = SqliteUpdateJournalRepository::new(database.connection());
        repo.write_pending_journal(entry)
            .map_err(|_| UpdatePreparationError::StepFailed("write_journal"))
    }

    fn reopen_mutations(&self) {
        self.gate.reopen();
    }
}

fn unix_time_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;

    use super::*;

    #[test]
    fn repeated_database_backups_use_distinct_retry_safe_paths() {
        let directory = tempfile::tempdir().unwrap();
        let database_path = directory.path().join("workspace.sqlite3");
        let database = Arc::new(Mutex::new(WorkspaceDatabase::open(&database_path).unwrap()));
        let port = WorkspaceUpdatePreparationPort::new(
            Arc::new(NativeThreadActivityRegistry::default()),
            database,
            database_path,
            Arc::new(DesktopMutationGate::default()),
        );

        let first = port.backup_database("release-1").unwrap();
        let second = port.backup_database("release-1").unwrap();

        assert_ne!(first, second);
        WorkspaceDatabase::open(first).unwrap();
        WorkspaceDatabase::open(second).unwrap();
    }

    #[test]
    fn write_journal_supersedes_a_stale_pending_row_from_a_prior_update() {
        let directory = tempfile::tempdir().unwrap();
        let database_path = directory.path().join("workspace.sqlite3");
        let database = Arc::new(Mutex::new(WorkspaceDatabase::open(&database_path).unwrap()));

        // A leftover `pending` row from an earlier, interrupted update. Without the
        // supersede, this would coexist with the new row and permanently break the
        // bootstrapper's single-pending-row recovery invariant.
        database
            .lock()
            .unwrap()
            .connection()
            .execute(
                "INSERT INTO desktop_update_journal(
                    release_id, version, phase, database_backup_path,
                    previous_installer_sha512, created_at, updated_at
                 ) VALUES ('desktop-v0.1.7', '0.1.7', 'pending', 'stale-backup', ?1, 1, 1)",
                ["0".repeat(128)],
            )
            .unwrap();

        let port = WorkspaceUpdatePreparationPort::new(
            Arc::new(NativeThreadActivityRegistry::default()),
            database.clone(),
            database_path,
            Arc::new(DesktopMutationGate::default()),
        );

        port.write_journal(&UpdateJournalEntry {
            release_id: "desktop-v0.1.9".to_string(),
            version: "0.1.9".to_string(),
            database_backup_path: "fresh-backup".to_string(),
            previous_installer_sha512: "a".repeat(128),
        })
        .unwrap();

        let database = database.lock().unwrap();
        let pending: Vec<String> = database
            .connection()
            .prepare(
                "SELECT release_id FROM desktop_update_journal
                 WHERE phase = 'pending' ORDER BY release_id",
            )
            .unwrap()
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(pending, vec!["desktop-v0.1.9".to_string()]);
    }
}

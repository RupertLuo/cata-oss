use rusqlite::{Connection, OptionalExtension, params};

use crate::application::ports::update_preparation::UpdateJournalEntry;

pub struct SqliteUpdateJournalRepository<'a> {
    connection: &'a Connection,
}

/// The latest terminal (committed or rolled_back) update journal entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalUpdateEntry {
    pub release_id: String,
    pub version: String,
    pub phase: TerminalPhase,
    pub occurred_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TerminalPhase {
    Committed,
    RolledBack,
}

impl<'a> SqliteUpdateJournalRepository<'a> {
    pub fn new(connection: &'a Connection) -> Self {
        Self { connection }
    }

    /// Force WAL checkpoint (flush to main database file).
    pub fn flush_wal(&self) -> rusqlite::Result<()> {
        self.connection
            .execute_batch("PRAGMA wal_checkpoint(FULL);")?;
        Ok(())
    }

    /// Create a cold backup of the entire database via VACUUM INTO.
    pub fn vacuum_into(&self, path: &str) -> rusqlite::Result<()> {
        self.connection.execute("VACUUM INTO ?1", params![path])?;
        Ok(())
    }

    /// Remove stale pending entries for other releases, then upsert the given
    /// entry as pending. Together these maintain "at most one pending entry".
    pub fn write_pending_journal(&self, entry: &UpdateJournalEntry) -> rusqlite::Result<()> {
        self.connection.execute(
            "DELETE FROM desktop_update_journal \
             WHERE phase = 'pending' AND release_id <> ?1",
            params![entry.release_id],
        )?;
        self.connection.execute(
            "INSERT INTO desktop_update_journal(\
                 release_id, version, phase, database_backup_path, \
                 previous_installer_sha512, created_at, updated_at\
             ) VALUES (?1, ?2, 'pending', ?3, ?4, unixepoch(), unixepoch()) \
             ON CONFLICT(release_id) DO UPDATE SET \
                 database_backup_path = excluded.database_backup_path, \
                 previous_installer_sha512 = excluded.previous_installer_sha512, \
                 updated_at = unixepoch() \
             WHERE desktop_update_journal.phase = 'pending'",
            params![
                entry.release_id,
                entry.version,
                entry.database_backup_path,
                entry.previous_installer_sha512,
            ],
        )?;
        Ok(())
    }

    /// Return the latest terminal (committed/rolled_back) journal entry, if any.
    pub fn latest_terminal(&self) -> rusqlite::Result<Option<TerminalUpdateEntry>> {
        self.connection
            .query_row(
                "SELECT release_id, version, phase, updated_at \
                 FROM desktop_update_journal \
                 WHERE phase IN ('committed', 'rolled_back') \
                 ORDER BY updated_at DESC, release_id DESC \
                 LIMIT 1",
                [],
                |row| {
                    let phase_str: String = row.get(2)?;
                    let phase = match phase_str.as_str() {
                        "committed" => TerminalPhase::Committed,
                        _ => TerminalPhase::RolledBack,
                    };
                    Ok(TerminalUpdateEntry {
                        release_id: row.get(0)?,
                        version: row.get(1)?,
                        phase,
                        occurred_at: row.get(3)?,
                    })
                },
            )
            .optional()
    }
}

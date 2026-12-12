use rusqlite::{Connection, OptionalExtension, params};

use crate::domain::quickstarts::{
    QuickStartDefinition, QuickStartHistoryStatus, QuickStartHistorySummary, QuickStartRunSnapshot,
};

pub struct SqliteQuickStartRunRepository<'a> {
    connection: &'a Connection,
}

impl<'a> SqliteQuickStartRunRepository<'a> {
    pub fn new(connection: &'a Connection) -> Self {
        Self { connection }
    }

    pub fn save(&self, snapshot: &QuickStartRunSnapshot) -> Result<(), QuickStartRunStoreError> {
        snapshot
            .definition
            .validate()
            .map_err(|_| QuickStartRunStoreError::InvalidSnapshot)?;
        let definition_json = serde_json::to_string(&snapshot.definition)
            .map_err(|_| QuickStartRunStoreError::InvalidSnapshot)?;
        let inserted = self.connection.execute(
            "INSERT OR IGNORE INTO quickstart_runs(\
                client_request_id, quickstart_id, config_version, definition_json, created_at\
             ) VALUES (?1, ?2, ?3, ?4, unixepoch())",
            params![
                snapshot.run_id,
                snapshot.definition.id.as_str(),
                snapshot.definition.version,
                definition_json,
            ],
        )?;
        if inserted == 1 {
            return Ok(());
        }
        match self.read(&snapshot.run_id)? {
            Some(existing) if existing == *snapshot => Ok(()),
            _ => Err(QuickStartRunStoreError::IdempotencyConflict),
        }
    }

    pub fn read(
        &self,
        client_request_id: &str,
    ) -> Result<Option<QuickStartRunSnapshot>, QuickStartRunStoreError> {
        let stored = self
            .connection
            .query_row(
                "SELECT definition_json FROM quickstart_runs \
                 WHERE client_request_id = ?1",
                [client_request_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        let Some(definition_json) = stored else {
            return Ok(None);
        };
        let definition: QuickStartDefinition = serde_json::from_str(&definition_json)
            .map_err(|_| QuickStartRunStoreError::InvalidSnapshot)?;
        definition
            .validate()
            .map_err(|_| QuickStartRunStoreError::InvalidSnapshot)?;
        Ok(Some(QuickStartRunSnapshot::new(
            client_request_id,
            definition,
        )))
    }

    pub fn mark_accepted(
        &self,
        run_id: &str,
        thread_id: &str,
        turn_id: &str,
        title: &str,
        at: i64,
    ) -> Result<(), QuickStartRunStoreError> {
        let updated = self.connection.execute(
            "UPDATE quickstart_runs SET thread_id = ?2, turn_id = ?3, title = ?4, \
             status = 'accepted', updated_at = ?5 WHERE client_request_id = ?1",
            params![run_id, thread_id, turn_id, title, at],
        )?;
        if updated == 1 {
            Ok(())
        } else {
            Err(QuickStartRunStoreError::InvalidSnapshot)
        }
    }

    pub fn mark_failed(
        &self,
        run_id: &str,
        title: &str,
        at: i64,
    ) -> Result<(), QuickStartRunStoreError> {
        let updated = self.connection.execute(
            "UPDATE quickstart_runs SET thread_id = NULL, turn_id = NULL, title = ?2, \
             status = 'failed', updated_at = ?3 WHERE client_request_id = ?1",
            params![run_id, title, at],
        )?;
        if updated == 1 {
            Ok(())
        } else {
            Err(QuickStartRunStoreError::InvalidSnapshot)
        }
    }

    pub fn list_history(
        &self,
        limit: u32,
    ) -> Result<Vec<QuickStartHistorySummary>, QuickStartRunStoreError> {
        let mut statement = self.connection.prepare(
            "SELECT thread_id, turn_id, quickstart_id, title, status, updated_at \
             FROM quickstart_runs \
             WHERE status IN ('accepted', 'failed') AND title IS NOT NULL AND updated_at IS NOT NULL \
             ORDER BY updated_at DESC, client_request_id DESC LIMIT ?1",
        )?;
        let rows = statement
            .query_map([limit], |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows.into_iter()
            .map(
                |(thread_id, turn_id, quickstart_id, title, status, updated_at)| {
                    let status = match status.as_str() {
                        "accepted" => QuickStartHistoryStatus::Accepted,
                        "failed" => QuickStartHistoryStatus::Failed,
                        _ => return Err(QuickStartRunStoreError::InvalidSnapshot),
                    };
                    Ok(QuickStartHistorySummary {
                        thread_id,
                        turn_id,
                        quickstart_id,
                        title,
                        status,
                        updated_at,
                    })
                },
            )
            .collect()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum QuickStartRunStoreError {
    #[error("QuickStart run snapshot is invalid")]
    InvalidSnapshot,
    #[error("QuickStart request id was reused with different inputs")]
    IdempotencyConflict,
    #[error("QuickStart run storage failed")]
    Sqlite(#[from] rusqlite::Error),
}

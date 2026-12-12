use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

use super::journal::now;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct LegacyHistoryRecord {
    pub source_session_id: String,
    pub title: String,
    pub messages: Vec<Value>,
    pub native_thread_id: Option<String>,
    pub context_reselection_required: bool,
}

pub struct LegacyHistoryService<'a> {
    connection: &'a Connection,
}

impl<'a> LegacyHistoryService<'a> {
    pub fn new(connection: &'a Connection) -> Self {
        Self { connection }
    }

    pub fn list(&self) -> Result<Vec<LegacyHistoryRecord>, LegacyHistoryError> {
        let mut statement = self.connection.prepare(
            "SELECT history.source_session_id, history.title, history.messages_json,
             history.native_thread_id,
             EXISTS(SELECT 1 FROM migration_reminders reminder
                    WHERE reminder.source_session_id = history.source_session_id
                      AND reminder.kind = 'context_reselection'
                      AND reminder.acknowledged_at IS NULL)
             FROM legacy_conversation_history history
             ORDER BY history.created_at DESC, history.source_session_id",
        )?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, bool>(4)?,
            ))
        })?;
        rows.map(|row| {
            let (source_session_id, title, messages_json, native_thread_id, reminder) = row?;
            Ok(LegacyHistoryRecord {
                source_session_id,
                title,
                messages: serde_json::from_str(&messages_json)
                    .map_err(|_| LegacyHistoryError::InvalidHistory)?,
                native_thread_id,
                context_reselection_required: reminder,
            })
        })
        .collect()
    }

    pub fn bind_continuation(
        &self,
        source_session_id: &str,
        native_thread_id: &str,
    ) -> Result<(), LegacyHistoryError> {
        if source_session_id.trim().is_empty() || native_thread_id.trim().is_empty() {
            return Err(LegacyHistoryError::InvalidIdentity);
        }
        let transaction = self.connection.unchecked_transaction()?;
        let source = transaction
            .query_row(
                "SELECT source_project_id, source_task_id, native_thread_id
                 FROM legacy_conversation_history WHERE source_session_id = ?1",
                [source_session_id],
                |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .optional()?
            .ok_or(LegacyHistoryError::NotFound)?;
        if source
            .2
            .as_deref()
            .is_some_and(|current| current != native_thread_id)
        {
            return Err(LegacyHistoryError::AlreadyContinued);
        }
        transaction.execute(
            "UPDATE legacy_conversation_history SET native_thread_id = ?2 WHERE source_session_id = ?1",
            params![source_session_id, native_thread_id],
        )?;
        let project_id = imported_target(&transaction, "project", source.0.as_deref())?;
        let task_id = imported_target(&transaction, "task", source.1.as_deref())?;
        transaction.execute(
            "INSERT INTO thread_placements(thread_id, project_id, task_id, revision, updated_at)
             VALUES (?1, ?2, ?3, 0, ?4)
             ON CONFLICT(thread_id) DO UPDATE SET project_id = excluded.project_id,
             task_id = excluded.task_id, revision = thread_placements.revision + 1,
             updated_at = excluded.updated_at",
            params![native_thread_id, project_id, task_id, now()],
        )?;
        transaction.execute(
            "UPDATE migration_reminders SET acknowledged_at = ?2
             WHERE source_session_id = ?1 AND kind = 'context_reselection' AND acknowledged_at IS NULL",
            params![source_session_id, now()],
        )?;
        transaction.commit()?;
        Ok(())
    }
}

fn imported_target(
    connection: &Connection,
    kind: &str,
    source_id: Option<&str>,
) -> Result<Option<String>, rusqlite::Error> {
    let Some(source_id) = source_id else {
        return Ok(None);
    };
    connection
        .query_row(
            "SELECT target_id FROM migration_items WHERE import_key = ?1 AND status = 'imported'",
            [format!("{kind}:{source_id}")],
            |row| row.get(0),
        )
        .optional()
}

#[derive(Debug, Error)]
pub enum LegacyHistoryError {
    #[error("legacy history storage failed")]
    Storage(#[from] rusqlite::Error),
    #[error("legacy history payload is invalid")]
    InvalidHistory,
    #[error("legacy history identity is invalid")]
    InvalidIdentity,
    #[error("legacy history was not found")]
    NotFound,
    #[error("legacy history already continues in another thread")]
    AlreadyContinued,
}

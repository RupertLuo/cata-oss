use std::collections::BTreeSet;

use rusqlite::{Connection, OptionalExtension, params};

use crate::application::ports::plugin_grant_repository::{
    AcceptedPluginGrantRun, PluginGrantRepository, PluginGrantRepositoryError,
    PluginGrantRunSnapshot, ThreadPluginGrantSnapshot,
};
use crate::domain::placements::ThreadId;
use crate::domain::plugins::{ExternalCapabilityGrant, GrantScope};

pub struct SqlitePluginGrantRepository<'a> {
    connection: &'a Connection,
}

impl<'a> SqlitePluginGrantRepository<'a> {
    pub fn new(connection: &'a Connection) -> Self {
        Self { connection }
    }
}

impl PluginGrantRepository for SqlitePluginGrantRepository<'_> {
    fn read(
        &self,
        thread_id: &ThreadId,
    ) -> Result<ThreadPluginGrantSnapshot, PluginGrantRepositoryError> {
        let revision = self
            .connection
            .query_row(
                "SELECT revision FROM thread_plugin_grant_state WHERE thread_id = ?1",
                [thread_id.as_str()],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(storage)?
            .unwrap_or(0);
        Ok(ThreadPluginGrantSnapshot {
            thread_id: thread_id.clone(),
            revision,
            grants: read_grants(
                self.connection,
                "thread_plugin_grants",
                "thread_id",
                thread_id.as_str(),
            )?,
        })
    }

    fn replace_thread_defaults(
        &self,
        thread_id: &ThreadId,
        expected_revision: i64,
        grants: &[ExternalCapabilityGrant],
        updated_at: i64,
    ) -> Result<ThreadPluginGrantSnapshot, PluginGrantRepositoryError> {
        if grants
            .iter()
            .any(|grant| grant.scope != GrantScope::ThreadDefault)
        {
            return Err(PluginGrantRepositoryError::TurnOnlyGrantNotPersistable);
        }
        let grants = canonicalize_grants(grants);
        let transaction = self.connection.unchecked_transaction().map_err(storage)?;
        let current = transaction
            .query_row(
                "SELECT revision FROM thread_plugin_grant_state WHERE thread_id = ?1",
                [thread_id.as_str()],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(storage)?
            .unwrap_or(0);
        if current != expected_revision {
            return Err(PluginGrantRepositoryError::StaleRevision {
                current_revision: current,
            });
        }
        let revision = current + 1;
        transaction.execute(
            "INSERT INTO thread_plugin_grant_state(thread_id, revision, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(thread_id) DO UPDATE SET revision = excluded.revision, updated_at = excluded.updated_at",
            params![thread_id.as_str(), revision, updated_at],
        ).map_err(storage)?;
        transaction
            .execute(
                "DELETE FROM thread_plugin_grants WHERE thread_id = ?1",
                [thread_id.as_str()],
            )
            .map_err(storage)?;
        for (ordinal, grant) in grants.iter().enumerate() {
            insert_grant(
                &transaction,
                "thread_plugin_grants",
                "thread_id",
                thread_id.as_str(),
                ordinal,
                grant,
            )?;
        }
        transaction.commit().map_err(storage)?;
        self.read(thread_id)
    }

    fn record_accepted(
        &self,
        run: &AcceptedPluginGrantRun,
    ) -> Result<(), PluginGrantRepositoryError> {
        let grants = canonicalize_grants(&run.grants);
        let transaction = self.connection.unchecked_transaction().map_err(storage)?;
        let existing = transaction
            .query_row(
                "SELECT thread_id FROM turn_plugin_grant_runs WHERE turn_id = ?1",
                [&run.turn_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(storage)?;
        if let Some(existing) = existing {
            if existing != run.thread_id.as_str() {
                return Err(PluginGrantRepositoryError::ConflictingTurn);
            }
            let existing_grants = read_turn_grants(&transaction, &run.turn_id)?;
            if existing_grants != grants {
                return Err(PluginGrantRepositoryError::ConflictingTurn);
            }
            return Ok(());
        }
        transaction.execute(
            "INSERT INTO turn_plugin_grant_runs(turn_id, thread_id, accepted_at) VALUES (?1, ?2, ?3)",
            params![run.turn_id, run.thread_id.as_str(), run.accepted_at],
        ).map_err(storage)?;
        for (ordinal, grant) in grants.iter().enumerate() {
            transaction
                .execute(
                    "INSERT INTO turn_plugin_grants(
                    turn_id, ordinal, plugin_id, plugin_version, capability_root_id, grant_scope
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        run.turn_id,
                        ordinal as i64,
                        grant.plugin_id,
                        grant.version,
                        grant.capability_root_id,
                        scope(grant.scope),
                    ],
                )
                .map_err(storage)?;
        }
        transaction.commit().map_err(storage)
    }

    fn run(
        &self,
        turn_id: &str,
    ) -> Result<Option<PluginGrantRunSnapshot>, PluginGrantRepositoryError> {
        let header = self
            .connection
            .query_row(
                "SELECT thread_id, accepted_at FROM turn_plugin_grant_runs WHERE turn_id = ?1",
                [turn_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
            )
            .optional()
            .map_err(storage)?;
        let Some((thread_id, accepted_at)) = header else {
            return Ok(None);
        };
        Ok(Some(PluginGrantRunSnapshot {
            turn_id: turn_id.to_string(),
            thread_id: ThreadId::new(thread_id),
            grants: read_turn_grants(self.connection, turn_id)?,
            accepted_at,
        }))
    }
}

fn read_grants(
    connection: &Connection,
    table: &str,
    owner_column: &str,
    owner: &str,
) -> Result<Vec<ExternalCapabilityGrant>, PluginGrantRepositoryError> {
    let sql = format!(
        "SELECT plugin_id, plugin_version, capability_root_id
         FROM {table} WHERE {owner_column} = ?1 ORDER BY ordinal"
    );
    let mut statement = connection.prepare(&sql).map_err(storage)?;
    let grants = statement
        .query_map([owner], |row| {
            grant_from_row(row, GrantScope::ThreadDefault)
        })
        .map_err(storage)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(storage)?;
    Ok(canonicalize_grants(&grants))
}

fn read_turn_grants(
    connection: &Connection,
    turn_id: &str,
) -> Result<Vec<ExternalCapabilityGrant>, PluginGrantRepositoryError> {
    let mut statement = connection
        .prepare(
            "SELECT plugin_id, plugin_version, capability_root_id, grant_scope
         FROM turn_plugin_grants WHERE turn_id = ?1 ORDER BY ordinal",
        )
        .map_err(storage)?;
    let grants = statement
        .query_map([turn_id], |row| {
            let scope = parse_scope(&row.get::<_, String>(3)?)?;
            ExternalCapabilityGrant::new(
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                scope,
            )
            .map_err(invalid)
        })
        .map_err(storage)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(storage)?;
    Ok(canonicalize_grants(&grants))
}

fn canonicalize_grants(grants: &[ExternalCapabilityGrant]) -> Vec<ExternalCapabilityGrant> {
    grants
        .iter()
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

fn insert_grant(
    transaction: &rusqlite::Transaction<'_>,
    table: &str,
    owner_column: &str,
    owner: &str,
    ordinal: usize,
    grant: &ExternalCapabilityGrant,
) -> Result<(), PluginGrantRepositoryError> {
    let sql = format!(
        "INSERT INTO {table}(
            {owner_column}, ordinal, plugin_id, plugin_version, capability_root_id
         ) VALUES (?1, ?2, ?3, ?4, ?5)"
    );
    transaction
        .execute(
            &sql,
            params![
                owner,
                ordinal as i64,
                grant.plugin_id,
                grant.version,
                grant.capability_root_id,
            ],
        )
        .map(|_| ())
        .map_err(storage)
}

fn grant_from_row(
    row: &rusqlite::Row<'_>,
    scope: GrantScope,
) -> rusqlite::Result<ExternalCapabilityGrant> {
    ExternalCapabilityGrant::new(
        row.get::<_, String>(0)?,
        row.get::<_, String>(1)?,
        row.get::<_, String>(2)?,
        scope,
    )
    .map_err(invalid)
}

fn scope(value: GrantScope) -> &'static str {
    match value {
        GrantScope::TurnOnly => "turnOnly",
        GrantScope::ThreadDefault => "threadDefault",
    }
}

fn parse_scope(value: &str) -> rusqlite::Result<GrantScope> {
    match value {
        "turnOnly" => Ok(GrantScope::TurnOnly),
        "threadDefault" => Ok(GrantScope::ThreadDefault),
        other => Err(invalid(other.to_string())),
    }
}

fn invalid(value: impl std::fmt::Display + Send + Sync + 'static) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        0,
        rusqlite::types::Type::Text,
        Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            value.to_string(),
        )),
    )
}

fn storage(_error: rusqlite::Error) -> PluginGrantRepositoryError {
    PluginGrantRepositoryError::Storage
}

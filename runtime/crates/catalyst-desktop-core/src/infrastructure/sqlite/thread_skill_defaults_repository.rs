use std::collections::BTreeSet;

use rusqlite::{Connection, OptionalExtension, params};

use crate::application::ports::thread_skill_defaults_repository::{
    ThreadSkillDefaultsRepository, ThreadSkillDefaultsRepositoryError, ThreadSkillDefaultsSnapshot,
};
use crate::domain::placements::ThreadId;
use crate::domain::skills::AtomicSkillRef;

pub struct SqliteThreadSkillDefaultsRepository<'a> {
    connection: &'a Connection,
}

impl<'a> SqliteThreadSkillDefaultsRepository<'a> {
    pub fn new(connection: &'a Connection) -> Self {
        Self { connection }
    }
}

impl ThreadSkillDefaultsRepository for SqliteThreadSkillDefaultsRepository<'_> {
    fn read(
        &self,
        thread_id: &ThreadId,
    ) -> Result<ThreadSkillDefaultsSnapshot, ThreadSkillDefaultsRepositoryError> {
        let revision = self
            .connection
            .query_row(
                "SELECT revision FROM thread_explicit_skill_state WHERE thread_id = ?1",
                [thread_id.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(storage)?
            .unwrap_or(0);
        let mut statement = self
            .connection
            .prepare(
                "SELECT skill_id, skill_version, ciphertext_sha256
             FROM thread_explicit_skills WHERE thread_id = ?1 ORDER BY ordinal",
            )
            .map_err(storage)?;
        let skills = statement
            .query_map([thread_id.as_str()], |row| {
                AtomicSkillRef::new(
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                )
                .map_err(invalid)
            })
            .map_err(storage)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(storage)?;
        Ok(ThreadSkillDefaultsSnapshot {
            thread_id: thread_id.clone(),
            revision,
            skills,
        })
    }

    fn replace(
        &self,
        thread_id: &ThreadId,
        expected_revision: i64,
        skills: &[AtomicSkillRef],
        updated_at: i64,
    ) -> Result<ThreadSkillDefaultsSnapshot, ThreadSkillDefaultsRepositoryError> {
        let mut seen = BTreeSet::new();
        let skills = skills
            .iter()
            .filter(|skill| seen.insert((*skill).clone()))
            .cloned()
            .collect::<Vec<_>>();
        let transaction = self.connection.unchecked_transaction().map_err(storage)?;
        let current = transaction
            .query_row(
                "SELECT revision FROM thread_explicit_skill_state WHERE thread_id = ?1",
                [thread_id.as_str()],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(storage)?
            .unwrap_or(0);
        if current != expected_revision {
            return Err(ThreadSkillDefaultsRepositoryError::StaleRevision {
                current_revision: current,
            });
        }
        let revision = current + 1;
        transaction
            .execute(
                "INSERT INTO thread_explicit_skill_state(thread_id, revision, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(thread_id) DO UPDATE SET
                revision = excluded.revision,
                updated_at = excluded.updated_at",
                params![thread_id.as_str(), revision, updated_at],
            )
            .map_err(storage)?;
        transaction
            .execute(
                "DELETE FROM thread_explicit_skills WHERE thread_id = ?1",
                [thread_id.as_str()],
            )
            .map_err(storage)?;
        for (ordinal, skill) in skills.iter().enumerate() {
            transaction
                .execute(
                    "INSERT INTO thread_explicit_skills(
                    thread_id, ordinal, skill_id, skill_version, ciphertext_sha256, source
                 ) VALUES (?1, ?2, ?3, ?4, ?5, 'user')",
                    params![
                        thread_id.as_str(),
                        ordinal as i64,
                        skill.skill_id,
                        skill.version,
                        skill.ciphertext_sha256,
                    ],
                )
                .map_err(storage)?;
        }
        transaction.commit().map_err(storage)?;
        self.read(thread_id)
    }
}

fn storage(_error: rusqlite::Error) -> ThreadSkillDefaultsRepositoryError {
    ThreadSkillDefaultsRepositoryError::Storage
}

fn invalid(error: impl std::fmt::Display + Send + Sync + 'static) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        0,
        rusqlite::types::Type::Text,
        Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            error.to_string(),
        )),
    )
}

use rusqlite::{Connection, OptionalExtension, Transaction, params};

use crate::application::ports::turn_presentation_repository::TurnPresentationRepository;
use crate::domain::placements::ThreadId;
use crate::domain::turn_presentations::{
    TurnPresentation, TurnPresentationDraft, TurnPresentationError, TurnPresentationProfile,
    TurnPresentationSelectedSkill, TurnPresentationSkillSource, TurnPresentationVisibleSkill,
};

pub struct SqliteTurnPresentationRepository<'a> {
    connection: &'a Connection,
}

impl<'a> SqliteTurnPresentationRepository<'a> {
    pub fn new(connection: &'a Connection) -> Self {
        Self { connection }
    }
}

impl TurnPresentationRepository for SqliteTurnPresentationRepository<'_> {
    fn list(&self, thread_id: &ThreadId) -> Result<Vec<TurnPresentation>, TurnPresentationError> {
        let mut statement = self
            .connection
            .prepare(
                "SELECT turn_id FROM turn_presentations WHERE thread_id = ?1 \
                 ORDER BY accepted_at, turn_id",
            )
            .map_err(storage)?;
        let turn_ids = statement
            .query_map([thread_id.as_str()], |row| row.get::<_, String>(0))
            .map_err(storage)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(storage)?;
        turn_ids
            .into_iter()
            .map(|turn_id| self.read(&turn_id)?.ok_or(TurnPresentationError::Storage))
            .collect()
    }

    fn read(&self, turn_id: &str) -> Result<Option<TurnPresentation>, TurnPresentationError> {
        let row = self
            .connection
            .query_row(
                "SELECT thread_id, profile_kind, profile_id, profile_version, \
                    profile_display_name, accepted_at \
                 FROM turn_presentations WHERE turn_id = ?1",
                [turn_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, Option<String>>(4)?,
                        row.get::<_, i64>(5)?,
                    ))
                },
            )
            .optional()
            .map_err(storage)?;
        let Some((thread_id, kind, id, version, display_name, accepted_at)) = row else {
            return Ok(None);
        };
        let profile = decode_profile(&kind, id, version, display_name)?;
        let mut visible_statement = self
            .connection
            .prepare(
                "SELECT skill_id, skill_version, skill_display_name \
                 FROM turn_presentation_visible_skills WHERE turn_id = ?1 ORDER BY ordinal",
            )
            .map_err(storage)?;
        let visible_skills = visible_statement
            .query_map([turn_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(storage)?
            .map(|row| {
                let (id, version, display_name) = row.map_err(storage)?;
                TurnPresentationVisibleSkill::new(id, version, display_name)
            })
            .collect::<Result<Vec<_>, _>>()?;
        let mut selected_statement = self
            .connection
            .prepare(
                "SELECT skill_id, skill_version, skill_display_name, source \
                 FROM turn_presentation_skills WHERE turn_id = ?1 ORDER BY ordinal",
            )
            .map_err(storage)?;
        let skill_rows = selected_statement
            .query_map([turn_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(storage)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(storage)?;
        let selected_skills = skill_rows
            .into_iter()
            .map(|(id, version, display_name, source)| {
                let source = TurnPresentationSkillSource::from_str(&source)
                    .ok_or(TurnPresentationError::Storage)?;
                TurnPresentationSelectedSkill::new(id, version, display_name, source)
            })
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Some(TurnPresentation {
            turn_id: turn_id.to_string(),
            thread_id: ThreadId::new(thread_id),
            profile,
            visible_skills,
            selected_skills,
            accepted_at,
        }))
    }
}

pub(crate) fn insert(
    transaction: &Transaction<'_>,
    turn_id: &str,
    thread_id: &ThreadId,
    draft: &TurnPresentationDraft,
    accepted_at: i64,
) -> Result<TurnPresentationDraft, TurnPresentationError> {
    let draft = draft.normalized()?;
    let (kind, id, version, display_name) = profile_columns(&draft.profile);
    transaction
        .execute(
            "INSERT INTO turn_presentations( \
                turn_id, thread_id, profile_kind, profile_id, profile_version, \
                profile_display_name, accepted_at \
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                turn_id,
                thread_id.as_str(),
                kind,
                id,
                version,
                display_name,
                accepted_at,
            ],
        )
        .map_err(storage)?;
    for (ordinal, skill) in draft.visible_skills.iter().enumerate() {
        transaction
            .execute(
                "INSERT INTO turn_presentation_visible_skills( \
                    turn_id, ordinal, skill_id, skill_version, skill_display_name \
                 ) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    turn_id,
                    ordinal as i64,
                    skill.id,
                    skill.version,
                    skill.display_name,
                ],
            )
            .map_err(storage)?;
    }
    for (ordinal, skill) in draft.selected_skills.iter().enumerate() {
        transaction
            .execute(
                "INSERT INTO turn_presentation_skills( \
                    turn_id, ordinal, skill_id, skill_version, skill_display_name, source \
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    turn_id,
                    ordinal as i64,
                    skill.id,
                    skill.version,
                    skill.display_name,
                    skill.source.as_str(),
                ],
            )
            .map_err(storage)?;
    }
    Ok(draft)
}

fn profile_columns(
    profile: &TurnPresentationProfile,
) -> (&'static str, Option<&str>, Option<&str>, Option<&str>) {
    match profile {
        TurnPresentationProfile::Default => ("default", None, None, None),
    }
}

fn decode_profile(
    kind: &str,
    id: Option<String>,
    version: Option<String>,
    display_name: Option<String>,
) -> Result<TurnPresentationProfile, TurnPresentationError> {
    match (kind, id, version, display_name) {
        ("default", None, None, None) => Ok(TurnPresentationProfile::Default),
        _ => Err(TurnPresentationError::Storage),
    }
}

fn storage(_error: rusqlite::Error) -> TurnPresentationError {
    TurnPresentationError::Storage
}

#[cfg(test)]
mod tests {
    use crate::application::ports::turn_presentation_repository::TurnPresentationRepository;
    use crate::domain::placements::ThreadId;
    use crate::infrastructure::sqlite::WorkspaceDatabase;

    use super::SqliteTurnPresentationRepository;

    #[test]
    fn list_breaks_equal_timestamp_ties_by_turn_id() {
        let database = WorkspaceDatabase::open(":memory:").unwrap();
        database
            .connection()
            .execute_batch(
                "INSERT INTO turn_presentations(
                    turn_id, thread_id, profile_kind, profile_id, profile_version,
                    profile_display_name, accepted_at
                 ) VALUES
                    ('turn-b', 'thread-1', 'default', NULL, NULL, NULL, 1),
                    ('turn-a', 'thread-1', 'default', NULL, NULL, NULL, 1);",
            )
            .unwrap();

        let presentations = SqliteTurnPresentationRepository::new(database.connection())
            .list(&ThreadId::new("thread-1"))
            .unwrap();

        assert_eq!(
            presentations
                .into_iter()
                .map(|presentation| presentation.turn_id)
                .collect::<Vec<_>>(),
            ["turn-a", "turn-b"]
        );
    }
}

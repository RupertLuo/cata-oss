use rusqlite::{Connection, OptionalExtension, Transaction, params};

use crate::application::ports::turn_gateway::NativeTurnAccepted;
use crate::application::ports::turn_presentation_repository::TurnPresentationRepository;
use crate::application::turn_preflight::{
    AcceptedTurn, RunMetadataStore, TurnInputSnapshot, TurnPreflightError, TurnRunSnapshot,
};
use crate::domain::turn_presentations::TurnPresentationDraft;
use crate::infrastructure::sqlite::turn_presentation_repository::{
    SqliteTurnPresentationRepository, insert as insert_presentation,
};

pub struct SqliteRunMetadataStore<'a> {
    connection: &'a Connection,
}

impl<'a> SqliteRunMetadataStore<'a> {
    pub fn new(connection: &'a Connection) -> Self {
        Self { connection }
    }
}

impl RunMetadataStore for SqliteRunMetadataStore<'_> {
    fn accepted(
        &self,
        client_request_id: &str,
    ) -> Result<Option<AcceptedTurn>, TurnPreflightError> {
        let accepted = self
            .connection
            .query_row(
                "SELECT thread_id, turn_id, attachments_json, status \
                 FROM turn_preflight_runs \
                 WHERE client_request_id = ?1",
                [client_request_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                    ))
                },
            )
            .optional()
            .map_err(metadata)?;
        let Some((thread_id, turn_id, attachments_json, status)) = accepted else {
            return Ok(None);
        };
        // A pending row can outlive native acceptance. Neither a lost reply nor
        // a failed local commit proves that resubmitting the input is safe.
        if status == "pending" {
            return Err(TurnPreflightError::NativeTurnUnavailable);
        }
        if status != "accepted" {
            return Err(TurnPreflightError::MetadataUnavailable);
        }
        let turn_id = turn_id.ok_or(TurnPreflightError::MetadataUnavailable)?;
        let presentation = read_presentation(self.connection, &turn_id)?;
        let attachments = decode(&attachments_json)?;
        Ok(Some(AcceptedTurn {
            client_request_id: client_request_id.to_string(),
            thread_id: crate::domain::placements::ThreadId::new(thread_id.clone()),
            turn_id: turn_id.clone(),
            presentation,
            input: TurnInputSnapshot {
                client_request_id: client_request_id.to_string(),
                thread_id: crate::domain::placements::ThreadId::new(thread_id),
                turn_id,
                attachments,
            },
        }))
    }

    fn begin(&self, snapshot: &TurnRunSnapshot) -> Result<(), TurnPreflightError> {
        let transaction = self.connection.unchecked_transaction().map_err(metadata)?;
        let (profile_kind, profile_id, profile_version) = DEFAULT_PROFILE_PARTS;
        let attachments_json = encode(&snapshot.attachments)?;
        let inserted = transaction
            .execute(
                "INSERT OR IGNORE INTO turn_preflight_runs( \
                    client_request_id, thread_id, placement_revision, \
                    requested_at, status, request_digest, active_profile_kind, \
                    active_profile_id, active_profile_version, policy_revision, \
                    attachments_json \
                 ) VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    snapshot.client_request_id,
                    snapshot.thread_id.as_str(),
                    snapshot.placement_revision,
                    snapshot.requested_at,
                    snapshot.request_digest,
                    profile_kind,
                    profile_id,
                    profile_version,
                    snapshot.policy_revision,
                    attachments_json,
                ],
            )
            .map_err(metadata)?;
        if inserted == 1 {
            insert_snapshot_refs(&transaction, snapshot)?;
        } else {
            verify_snapshot(&transaction, snapshot)?;
            // Also fence callers that raced between accepted() and begin().
            return Err(TurnPreflightError::NativeTurnUnavailable);
        }
        transaction.commit().map_err(metadata)
    }

    fn accept(
        &self,
        snapshot: &TurnRunSnapshot,
        accepted: &NativeTurnAccepted,
        accepted_at: i64,
    ) -> Result<AcceptedTurn, TurnPreflightError> {
        let transaction = self.connection.unchecked_transaction().map_err(metadata)?;
        verify_snapshot(&transaction, snapshot)?;
        let existing = transaction
            .query_row(
                "SELECT turn_id FROM turn_preflight_runs \
                 WHERE client_request_id = ?1 AND status = 'accepted'",
                [&snapshot.client_request_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(metadata)?;
        if let Some(turn_id) = existing {
            let presentation = read_presentation(&transaction, &turn_id)?;
            transaction.commit().map_err(metadata)?;
            return Ok(accepted_turn(snapshot, turn_id, presentation));
        }

        transaction
            .execute(
                "UPDATE turn_preflight_runs SET status = 'accepted', turn_id = ?2, accepted_at = ?3 \
                 WHERE client_request_id = ?1 AND status = 'pending'",
                params![snapshot.client_request_id, accepted.turn_id, accepted_at],
            )
            .map_err(metadata)?;
        transaction
            .execute(
                "INSERT INTO turn_skill_runs(turn_id, thread_id, accepted_at) VALUES (?1, ?2, ?3)",
                params![accepted.turn_id, snapshot.thread_id.as_str(), accepted_at],
            )
            .map_err(metadata)?;
        for (ordinal, skill) in snapshot.atomic_skills.iter().enumerate() {
            transaction
                .execute(
                    "INSERT INTO turn_skill_run_atomics( \
                        turn_id, ordinal, skill_id, skill_version, ciphertext_sha256 \
                     ) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![
                        accepted.turn_id,
                        ordinal as i64,
                        skill.skill_id,
                        skill.version,
                        skill.ciphertext_sha256,
                    ],
                )
                .map_err(metadata)?;
        }
        let presentation = insert_presentation(
            &transaction,
            &accepted.turn_id,
            &snapshot.thread_id,
            &snapshot.presentation,
            accepted_at,
        )
        .map_err(|_| TurnPreflightError::MetadataUnavailable)?;
        transaction.commit().map_err(metadata)?;
        Ok(accepted_turn(
            snapshot,
            accepted.turn_id.clone(),
            presentation,
        ))
    }
}

fn insert_snapshot_refs(
    transaction: &Transaction<'_>,
    snapshot: &TurnRunSnapshot,
) -> Result<(), TurnPreflightError> {
    for (ordinal, skill) in snapshot.atomic_skills.iter().enumerate() {
        transaction
            .execute(
                "INSERT INTO turn_preflight_run_atomics( \
                    client_request_id, ordinal, skill_id, skill_version, ciphertext_sha256 \
                 ) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    snapshot.client_request_id,
                    ordinal as i64,
                    skill.skill_id,
                    skill.version,
                    skill.ciphertext_sha256,
                ],
            )
            .map_err(metadata)?;
    }
    Ok(())
}

fn verify_snapshot(
    transaction: &Transaction<'_>,
    snapshot: &TurnRunSnapshot,
) -> Result<(), TurnPreflightError> {
    let (profile_kind, profile_id, profile_version) = DEFAULT_PROFILE_PARTS;
    let attachments_json = encode(&snapshot.attachments)?;
    let matches = transaction
        .query_row(
            "SELECT thread_id = ?2 AND placement_revision = ?3 AND \
                    request_digest = ?4 AND \
                    active_profile_kind = ?5 AND active_profile_id IS ?6 AND \
                    active_profile_version IS ?7 AND policy_revision = ?8 AND \
                    attachments_json = ?9 \
             FROM turn_preflight_runs WHERE client_request_id = ?1",
            params![
                snapshot.client_request_id,
                snapshot.thread_id.as_str(),
                snapshot.placement_revision,
                snapshot.request_digest,
                profile_kind,
                profile_id,
                profile_version,
                snapshot.policy_revision,
                attachments_json,
            ],
            |row| row.get::<_, bool>(0),
        )
        .optional()
        .map_err(metadata)?
        .unwrap_or(false);
    if matches {
        Ok(())
    } else {
        Err(TurnPreflightError::MetadataUnavailable)
    }
}

const DEFAULT_PROFILE_PARTS: (&str, Option<&str>, Option<&str>) = ("default", None, None);

fn read_presentation(
    connection: &Connection,
    turn_id: &str,
) -> Result<TurnPresentationDraft, TurnPreflightError> {
    let repository = SqliteTurnPresentationRepository::new(connection);
    let presentation = repository
        .read(turn_id)
        .map_err(|_| TurnPreflightError::MetadataUnavailable)?
        .ok_or(TurnPreflightError::MetadataUnavailable)?;
    Ok(TurnPresentationDraft {
        profile: presentation.profile,
        visible_skills: presentation.visible_skills,
        selected_skills: presentation.selected_skills,
    })
}

fn accepted_turn(
    snapshot: &TurnRunSnapshot,
    turn_id: String,
    presentation: TurnPresentationDraft,
) -> AcceptedTurn {
    AcceptedTurn {
        client_request_id: snapshot.client_request_id.clone(),
        thread_id: snapshot.thread_id.clone(),
        turn_id: turn_id.clone(),
        presentation,
        input: TurnInputSnapshot {
            client_request_id: snapshot.client_request_id.clone(),
            thread_id: snapshot.thread_id.clone(),
            turn_id,
            attachments: snapshot.attachments.clone(),
        },
    }
}

fn encode<T: serde::Serialize>(value: &T) -> Result<String, TurnPreflightError> {
    serde_json::to_string(value).map_err(|_| TurnPreflightError::MetadataUnavailable)
}

fn decode<T: serde::de::DeserializeOwned>(value: &str) -> Result<T, TurnPreflightError> {
    serde_json::from_str(value).map_err(|_| TurnPreflightError::MetadataUnavailable)
}

fn metadata(_error: rusqlite::Error) -> TurnPreflightError {
    TurnPreflightError::MetadataUnavailable
}

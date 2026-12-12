use rusqlite::{Connection, OptionalExtension};

use crate::application::ports::turn_input_repository::{
    TurnInputRepository, TurnInputRepositoryError,
};
use crate::application::turn_preflight::{TurnInputAttachment, TurnInputSnapshot};
use crate::domain::placements::ThreadId;

pub struct SqliteTurnInputRepository<'a> {
    connection: &'a Connection,
}

impl<'a> SqliteTurnInputRepository<'a> {
    pub fn new(connection: &'a Connection) -> Self {
        Self { connection }
    }
}

impl TurnInputRepository for SqliteTurnInputRepository<'_> {
    fn list(
        &self,
        turn_ids: &[String],
    ) -> Result<Vec<TurnInputSnapshot>, TurnInputRepositoryError> {
        let mut inputs = Vec::with_capacity(turn_ids.len());
        for requested_turn_id in turn_ids {
            let row = self
                .connection
                .query_row(
                    "SELECT client_request_id, thread_id, turn_id, attachments_json \
                     FROM turn_preflight_runs WHERE turn_id = ?1 AND status = 'accepted'",
                    [requested_turn_id],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, String>(3)?,
                        ))
                    },
                )
                .optional()
                .map_err(|_| TurnInputRepositoryError::Storage)?;
            let Some((client_request_id, thread_id, turn_id, attachments_json)) = row else {
                continue;
            };
            let attachments: Vec<TurnInputAttachment> = serde_json::from_str(&attachments_json)
                .map_err(|_| TurnInputRepositoryError::Storage)?;
            inputs.push(TurnInputSnapshot {
                client_request_id,
                thread_id: ThreadId::new(thread_id),
                turn_id,
                attachments,
            });
        }
        Ok(inputs)
    }
}

#[cfg(test)]
mod tests {
    use crate::application::ports::turn_input_repository::TurnInputRepository;
    use crate::infrastructure::sqlite::WorkspaceDatabase;

    use super::SqliteTurnInputRepository;

    #[test]
    fn list_preserves_requested_order_and_skips_unknown_turns() {
        let database = WorkspaceDatabase::open(":memory:").unwrap();
        database.connection().execute_batch(
            "INSERT INTO turn_preflight_runs(
                client_request_id, thread_id, turn_id, placement_revision,
                requested_at, status, request_digest,
                active_profile_kind, policy_revision, attachments_json,
                accepted_at
             ) VALUES
                ('request-a', 'thread-parent', 'turn-a', 1, 1, 'accepted', 'request', 'default', 1, '[]', 1),
                ('request-b', 'thread-child', 'turn-b', 1, 2, 'accepted', 'request', 'default', 1, '[]', 2);"
        ).unwrap();

        let inputs = SqliteTurnInputRepository::new(database.connection())
            .list(&["turn-b".into(), "missing".into(), "turn-a".into()])
            .unwrap();

        assert_eq!(
            inputs
                .iter()
                .map(|input| input.turn_id.as_str())
                .collect::<Vec<_>>(),
            ["turn-b", "turn-a"]
        );
        assert_eq!(inputs[1].thread_id.as_str(), "thread-parent");
    }
}

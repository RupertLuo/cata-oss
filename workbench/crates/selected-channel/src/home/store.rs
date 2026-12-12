use std::path::Path;

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};

use super::{HomeConversationRegistration, HomeError, PendingHomeTurn, schema};

const DATABASE_FILE: &str = "home-v1.sqlite3";
const SCHEMA_VERSION: i64 = 1;
const MAXIMUM_ID_BYTES: usize = 512;
pub const HOME_TURN_RESERVATION_TTL_MS: i64 = 24 * 60 * 60 * 1_000;

pub struct HomeStore {
    connection: Connection,
}

impl HomeStore {
    pub fn open(root: &Path) -> Result<Self, HomeError> {
        std::fs::create_dir_all(root)?;
        // SQLite creates the -wal/-shm siblings through raw Win32 paths, which
        // fail beyond MAX_PATH under deep development data roots; canonicalize
        // yields the verbatim (\\?\) form on Windows, which lifts that cap.
        #[cfg(windows)]
        let root = &std::fs::canonicalize(root)?;
        let db_path = root.join(DATABASE_FILE);

        // Detection preserves source data; recovery requires explicit host confirmation.
        if db_path.exists() {
            // Unknown extensions in a future schema are incompatibility, not corruption.
            if let Ok(version) = migration_support::envelope::read_schema_version_for_open(&db_path)
            {
                if version > SCHEMA_VERSION {
                    return Err(HomeError::SchemaTooNew(version));
                }
            }
            if !matches!(
                migration_support::envelope::check_integrity(root, &db_path),
                migration_support::envelope::IntegrityCheckResult::Ok
            ) {
                return Err(migration_support::MigrationError::IntegrityCheckFailed.into());
            }
        }

        let mut connection = Connection::open(&db_path)?;
        connection.busy_timeout(std::time::Duration::from_secs(5))?;

        // A verified backup is required before changing an existing schema.
        let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if version > SCHEMA_VERSION {
            return Err(HomeError::SchemaTooNew(version));
        }
        let existing_schema = migration_support::envelope::has_user_schema(&connection)?;
        let snapshots_need_migration = turn_snapshots_need_migration(&connection)?;
        if existing_schema && (version < SCHEMA_VERSION || snapshots_need_migration) {
            migration_support::envelope::require_backup(root, &db_path)?;
        }

        connection.execute_batch(schema::SCHEMA)?;
        migrate_turn_snapshots(&mut connection)?;

        // Stamp user_version for databases that never had one.
        if version == 0 {
            connection.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        }

        // Post-migration manifest update (advisory).
        migration_support::envelope::try_update_manifest(
            root,
            "home",
            SCHEMA_VERSION,
            migration_support::manifest::DatabaseState::Ready,
        );

        Ok(Self { connection })
    }

    pub fn register_conversation(
        &mut self,
        account_id: &str,
        thread_id: &str,
        now_ms: i64,
    ) -> Result<HomeConversationRegistration, HomeError> {
        validate_id(account_id)?;
        validate_id(thread_id)?;
        validate_time(now_ms)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute(
            "INSERT INTO home_conversations(account_id,thread_id,created_at_ms,updated_at_ms)
             VALUES(?1,?2,?3,?3)",
            params![account_id, thread_id, now_ms],
        )?;
        transaction.commit()?;
        Ok(HomeConversationRegistration {
            thread_id: thread_id.to_owned(),
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
        })
    }

    pub fn list_conversations(
        &self,
        account_id: &str,
    ) -> Result<Vec<HomeConversationRegistration>, HomeError> {
        validate_id(account_id)?;
        let mut statement = self.connection.prepare(
            "SELECT thread_id,created_at_ms,updated_at_ms FROM home_conversations
             WHERE account_id=?1
             ORDER BY updated_at_ms DESC,created_at_ms DESC,thread_id ASC",
        )?;
        Ok(statement
            .query_map([account_id], registration_from_row)?
            .collect::<Result<Vec<_>, _>>()?)
    }

    pub fn register_side_conversation(
        &mut self,
        account_id: &str,
        parent_thread_id: &str,
        thread_id: &str,
        now_ms: i64,
    ) -> Result<HomeConversationRegistration, HomeError> {
        for value in [account_id, parent_thread_id, thread_id] {
            validate_id(value)?;
        }
        validate_time(now_ms)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let parent_owned: bool = transaction.query_row(
            "SELECT EXISTS(
               SELECT 1 FROM home_conversations WHERE account_id=?1 AND thread_id=?2
             )",
            params![account_id, parent_thread_id],
            |row| row.get(0),
        )?;
        if !parent_owned {
            return Err(HomeError::InvalidInput);
        }
        transaction.execute(
            "INSERT INTO home_side_conversations(
               account_id,parent_thread_id,thread_id,created_at_ms,updated_at_ms
             ) VALUES(?1,?2,?3,?4,?4)",
            params![account_id, parent_thread_id, thread_id, now_ms],
        )?;
        transaction.commit()?;
        Ok(HomeConversationRegistration {
            thread_id: thread_id.to_owned(),
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
        })
    }

    pub fn side_conversations_for_parent(
        &self,
        account_id: &str,
        parent_thread_id: &str,
    ) -> Result<Vec<HomeConversationRegistration>, HomeError> {
        validate_id(account_id)?;
        validate_id(parent_thread_id)?;
        let mut statement = self.connection.prepare(
            "SELECT thread_id,created_at_ms,updated_at_ms FROM home_side_conversations
             WHERE account_id=?1 AND parent_thread_id=?2
             ORDER BY updated_at_ms DESC,created_at_ms DESC,thread_id ASC",
        )?;
        Ok(statement
            .query_map(params![account_id, parent_thread_id], registration_from_row)?
            .collect::<Result<Vec<_>, _>>()?)
    }

    pub fn owns_thread(&self, account_id: &str, thread_id: &str) -> Result<bool, HomeError> {
        validate_id(account_id)?;
        validate_id(thread_id)?;
        Ok(self.connection.query_row(
            "SELECT EXISTS(
               SELECT 1 FROM home_conversations WHERE account_id=?1 AND thread_id=?2
               UNION ALL
               SELECT 1 FROM home_side_conversations WHERE account_id=?1 AND thread_id=?2
             )",
            params![account_id, thread_id],
            |row| row.get(0),
        )?)
    }

    pub fn select_conversation(
        &mut self,
        account_id: &str,
        thread_id: Option<&str>,
        now_ms: i64,
    ) -> Result<(), HomeError> {
        validate_id(account_id)?;
        validate_time(now_ms)?;
        if let Some(thread_id) = thread_id {
            validate_id(thread_id)?;
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(thread_id) = thread_id {
            let owned: bool = transaction.query_row(
                "SELECT EXISTS(
                   SELECT 1 FROM home_conversations WHERE account_id=?1 AND thread_id=?2
                 )",
                params![account_id, thread_id],
                |row| row.get(0),
            )?;
            if !owned {
                return Err(HomeError::InvalidInput);
            }
        }
        transaction.execute(
            "INSERT INTO home_preferences(account_id,selected_thread_id,updated_at_ms)
             VALUES(?1,?2,?3)
             ON CONFLICT(account_id) DO UPDATE SET
               selected_thread_id=excluded.selected_thread_id,
               updated_at_ms=excluded.updated_at_ms",
            params![account_id, thread_id, now_ms],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn selected_conversation(&self, account_id: &str) -> Result<Option<String>, HomeError> {
        validate_id(account_id)?;
        Ok(self
            .connection
            .query_row(
                "SELECT selected_thread_id FROM home_preferences WHERE account_id=?1",
                [account_id],
                |row| row.get(0),
            )
            .optional()?
            .flatten())
    }

    pub fn reserve_turn(
        &mut self,
        account_id: &str,
        account_epoch: u64,
        client_request_id: &str,
        runtime_client_request_id: &str,
        snapshot_digest: &str,
        now_ms: i64,
    ) -> Result<(), HomeError> {
        for value in [
            account_id,
            client_request_id,
            runtime_client_request_id,
            snapshot_digest,
        ] {
            validate_id(value)?;
        }
        let account_epoch = validate_epoch(account_epoch)?;
        validate_time(now_ms)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = transaction
            .query_row(
                "SELECT thread_id,turn_id,created_at_ms FROM home_turn_snapshots
                 WHERE account_id=?1 AND account_epoch=?2 AND client_request_id=?3",
                params![account_id, account_epoch, client_request_id],
                |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                },
            )
            .optional()?;
        if let Some((thread_id, turn_id, created_at_ms)) = existing {
            let expired = thread_id.is_none()
                && turn_id.is_none()
                && now_ms
                    .checked_sub(created_at_ms)
                    .is_some_and(|age| age >= HOME_TURN_RESERVATION_TTL_MS);
            if !expired {
                return Err(HomeError::RequestExists);
            }
            transaction.execute(
                "UPDATE home_turn_snapshots SET
                   runtime_client_request_id=?4,snapshot_digest=?5,created_at_ms=?6
                 WHERE account_id=?1 AND account_epoch=?2 AND client_request_id=?3
                   AND thread_id IS NULL AND turn_id IS NULL AND created_at_ms=?7",
                params![
                    account_id,
                    account_epoch,
                    client_request_id,
                    runtime_client_request_id,
                    snapshot_digest,
                    now_ms,
                    created_at_ms
                ],
            )?;
            transaction.commit()?;
            return Ok(());
        }
        transaction.execute(
            "INSERT INTO home_turn_snapshots(
               account_id,account_epoch,client_request_id,runtime_client_request_id,
               snapshot_digest,created_at_ms
             ) VALUES(?1,?2,?3,?4,?5,?6)",
            params![
                account_id,
                account_epoch,
                client_request_id,
                runtime_client_request_id,
                snapshot_digest,
                now_ms
            ],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn associate_turn(
        &mut self,
        account_id: &str,
        account_epoch: u64,
        client_request_id: &str,
        thread_id: &str,
    ) -> Result<(), HomeError> {
        for value in [account_id, client_request_id, thread_id] {
            validate_id(value)?;
        }
        let account_epoch = validate_epoch(account_epoch)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let owned: bool = transaction.query_row(
            "SELECT EXISTS(
               SELECT 1 FROM home_conversations WHERE account_id=?1 AND thread_id=?2
               UNION ALL
               SELECT 1 FROM home_side_conversations WHERE account_id=?1 AND thread_id=?2
             )",
            params![account_id, thread_id],
            |row| row.get(0),
        )?;
        if !owned {
            return Err(HomeError::InvalidInput);
        }
        let changed = transaction.execute(
            "UPDATE home_turn_snapshots SET thread_id=?4
             WHERE account_id=?1 AND account_epoch=?2 AND client_request_id=?3
               AND thread_id IS NULL",
            params![account_id, account_epoch, client_request_id, thread_id],
        )?;
        if changed == 0 {
            return Err(HomeError::InvalidInput);
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn commit_turn(
        &mut self,
        account_id: &str,
        account_epoch: u64,
        client_request_id: &str,
        turn_id: &str,
        now_ms: i64,
    ) -> Result<(), HomeError> {
        validate_id(account_id)?;
        validate_id(client_request_id)?;
        let account_epoch = validate_epoch(account_epoch)?;
        validate_id(turn_id)?;
        validate_time(now_ms)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = transaction.execute(
            "UPDATE home_turn_snapshots SET turn_id=?1,committed_at_ms=?2
              WHERE account_id=?3 AND account_epoch=?4 AND client_request_id=?5
                AND thread_id IS NOT NULL",
            params![
                turn_id,
                now_ms,
                account_id,
                account_epoch,
                client_request_id
            ],
        )?;
        if changed == 0 {
            return Err(HomeError::InvalidInput);
        }
        transaction.execute(
            "UPDATE home_conversations SET updated_at_ms=?1
             WHERE (account_id,thread_id)=(
                SELECT account_id,thread_id FROM home_turn_snapshots
                WHERE account_id=?2 AND account_epoch=?3 AND client_request_id=?4
              )",
            params![now_ms, account_id, account_epoch, client_request_id],
        )?;
        transaction.execute(
            "UPDATE home_side_conversations SET updated_at_ms=?1
             WHERE (account_id,thread_id)=(
                SELECT account_id,thread_id FROM home_turn_snapshots
                WHERE account_id=?2 AND account_epoch=?3 AND client_request_id=?4
              )",
            params![now_ms, account_id, account_epoch, client_request_id],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn abort_turn(
        &mut self,
        account_id: &str,
        account_epoch: u64,
        client_request_id: &str,
    ) -> Result<(), HomeError> {
        validate_id(account_id)?;
        validate_id(client_request_id)?;
        let account_epoch = validate_epoch(account_epoch)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute(
            "DELETE FROM home_turn_snapshots
              WHERE account_id=?1 AND account_epoch=?2 AND client_request_id=?3
                AND turn_id IS NULL",
            params![account_id, account_epoch, client_request_id],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn pending_turns(&self) -> Result<Vec<PendingHomeTurn>, HomeError> {
        let mut statement = self.connection.prepare(
            "SELECT client_request_id,runtime_client_request_id,account_id,account_epoch,
                    thread_id,snapshot_digest
              FROM home_turn_snapshots
              WHERE turn_id IS NULL AND thread_id IS NOT NULL
              ORDER BY created_at_ms,account_id,account_epoch,client_request_id",
        )?;
        Ok(statement
            .query_map([], |row| {
                let stored_epoch = row.get::<_, i64>(3)?;
                let account_epoch = u64::try_from(stored_epoch).map_err(|error| {
                    rusqlite::Error::FromSqlConversionFailure(
                        2,
                        rusqlite::types::Type::Integer,
                        Box::new(error),
                    )
                })?;
                Ok(PendingHomeTurn {
                    client_request_id: row.get(0)?,
                    runtime_client_request_id: row.get(1)?,
                    account_id: row.get(2)?,
                    account_epoch,
                    thread_id: row.get(4)?,
                    snapshot_digest: row.get(5)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?)
    }

    pub fn snapshot_for_turn(
        &self,
        account_id: &str,
        thread_id: &str,
        turn_id: &str,
    ) -> Result<Option<String>, HomeError> {
        for value in [account_id, thread_id, turn_id] {
            validate_id(value)?;
        }
        Ok(self
            .connection
            .query_row(
                "SELECT snapshot_digest FROM home_turn_snapshots
                 WHERE account_id=?1 AND thread_id=?2 AND turn_id=?3",
                params![account_id, thread_id, turn_id],
                |row| row.get(0),
            )
            .optional()?)
    }

    pub fn referenced_snapshot_digests(&self) -> Result<Vec<String>, HomeError> {
        let mut statement = self.connection.prepare(
            "SELECT DISTINCT snapshot_digest FROM home_turn_snapshots ORDER BY snapshot_digest",
        )?;
        Ok(statement
            .query_map([], |row| row.get(0))?
            .collect::<Result<Vec<_>, _>>()?)
    }

    pub fn remove_conversation(
        &mut self,
        account_id: &str,
        thread_id: &str,
    ) -> Result<(), HomeError> {
        validate_id(account_id)?;
        validate_id(thread_id)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute(
            "DELETE FROM home_turn_snapshots
             WHERE account_id=?1 AND (
               thread_id=?2 OR thread_id IN (
                 SELECT thread_id FROM home_side_conversations
                 WHERE account_id=?1 AND parent_thread_id=?2
               )
             )",
            params![account_id, thread_id],
        )?;
        transaction.execute(
            "DELETE FROM home_side_conversations
             WHERE account_id=?1 AND parent_thread_id=?2",
            params![account_id, thread_id],
        )?;
        transaction.execute(
            "UPDATE home_preferences SET selected_thread_id=NULL
             WHERE account_id=?1 AND selected_thread_id=?2",
            params![account_id, thread_id],
        )?;
        transaction.execute(
            "DELETE FROM home_conversations WHERE account_id=?1 AND thread_id=?2",
            params![account_id, thread_id],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn remove_side_conversation(
        &mut self,
        account_id: &str,
        thread_id: &str,
    ) -> Result<(), HomeError> {
        validate_id(account_id)?;
        validate_id(thread_id)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute(
            "DELETE FROM home_turn_snapshots WHERE account_id=?1 AND thread_id=?2",
            params![account_id, thread_id],
        )?;
        transaction.execute(
            "DELETE FROM home_side_conversations WHERE account_id=?1 AND thread_id=?2",
            params![account_id, thread_id],
        )?;
        transaction.commit()?;
        Ok(())
    }
}

fn registration_from_row(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<HomeConversationRegistration> {
    Ok(HomeConversationRegistration {
        thread_id: row.get(0)?,
        created_at_ms: row.get(1)?,
        updated_at_ms: row.get(2)?,
    })
}

fn validate_id(value: &str) -> Result<(), HomeError> {
    if value.is_empty() || value.len() > MAXIMUM_ID_BYTES || value.contains('\0') {
        Err(HomeError::InvalidInput)
    } else {
        Ok(())
    }
}

fn validate_time(value: i64) -> Result<(), HomeError> {
    if value < 0 {
        Err(HomeError::InvalidInput)
    } else {
        Ok(())
    }
}

fn validate_epoch(value: u64) -> Result<i64, HomeError> {
    i64::try_from(value).map_err(|_| HomeError::InvalidInput)
}

fn turn_snapshots_need_migration(connection: &Connection) -> Result<bool, HomeError> {
    let mut statement = connection.prepare("PRAGMA table_info(home_turn_snapshots)")?;
    let columns = statement
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(!columns.iter().any(|column| column == "account_epoch")
        || !columns
            .iter()
            .any(|column| column == "runtime_client_request_id"))
}

fn migrate_turn_snapshots(connection: &mut Connection) -> Result<(), HomeError> {
    let columns = {
        let mut statement = connection.prepare("PRAGMA table_info(home_turn_snapshots)")?;
        statement
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<Result<Vec<_>, _>>()?
    };
    let has_account_epoch = columns.iter().any(|column| column == "account_epoch");
    let has_runtime_client_request_id = columns
        .iter()
        .any(|column| column == "runtime_client_request_id");
    if has_account_epoch && has_runtime_client_request_id {
        return Ok(());
    }

    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    transaction
        .execute_batch("ALTER TABLE home_turn_snapshots RENAME TO home_turn_snapshots_legacy;")?;
    transaction.execute_batch(schema::CREATE_HOME_TURN_SNAPSHOTS)?;
    if has_account_epoch {
        transaction.execute(
            "INSERT INTO home_turn_snapshots(
               account_id,account_epoch,client_request_id,runtime_client_request_id,
               thread_id,turn_id,snapshot_digest,created_at_ms,committed_at_ms
             )
             SELECT account_id,account_epoch,client_request_id,client_request_id,
                    thread_id,turn_id,snapshot_digest,created_at_ms,committed_at_ms
             FROM home_turn_snapshots_legacy",
            [],
        )?;
    } else {
        transaction.execute(
            "INSERT INTO home_turn_snapshots(
               account_id,account_epoch,client_request_id,runtime_client_request_id,
               thread_id,turn_id,snapshot_digest,created_at_ms,committed_at_ms
             )
             SELECT account_id,0,client_request_id,client_request_id,
                    thread_id,turn_id,snapshot_digest,created_at_ms,committed_at_ms
             FROM home_turn_snapshots_legacy",
            [],
        )?;
    }
    transaction.execute_batch("DROP TABLE home_turn_snapshots_legacy;")?;
    transaction.commit()?;
    Ok(())
}

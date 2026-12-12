use rusqlite::{Connection, OptionalExtension, params};

pub struct SqliteThreadMetadataRepository<'a> {
    connection: &'a Connection,
}

impl<'a> SqliteThreadMetadataRepository<'a> {
    pub fn new(connection: &'a Connection) -> Self {
        Self { connection }
    }

    /// Returns the pin status for each given thread_id. Missing rows default
    /// to `pinned = false`.
    pub fn list_pin_status(&self, thread_ids: &[String]) -> rusqlite::Result<Vec<(String, bool)>> {
        let mut statement = self
            .connection
            .prepare("SELECT pinned FROM thread_display_metadata WHERE thread_id = ?1")?;
        let mut results = Vec::with_capacity(thread_ids.len());
        for thread_id in thread_ids {
            let pinned = statement
                .query_row([thread_id], |row| row.get::<_, bool>(0))
                .optional()?
                .unwrap_or(false);
            results.push((thread_id.clone(), pinned));
        }
        Ok(results)
    }

    /// Upsert the pin status for a single thread.
    pub fn upsert_pin(&self, thread_id: &str, pinned: bool) -> rusqlite::Result<()> {
        self.connection.execute(
            "INSERT INTO thread_display_metadata(thread_id, pinned, updated_at) \
             VALUES (?1, ?2, unixepoch()) \
             ON CONFLICT(thread_id) DO UPDATE SET pinned = excluded.pinned, updated_at = unixepoch()",
            params![thread_id, pinned],
        )?;
        Ok(())
    }
}

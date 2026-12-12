use std::collections::BTreeSet;

use rusqlite::{Connection, OptionalExtension, params};

pub struct SqliteObservationRepository<'a> {
    connection: &'a Connection,
}

impl<'a> SqliteObservationRepository<'a> {
    pub fn new(connection: &'a Connection) -> Self {
        Self { connection }
    }

    /// Records the current set of file entries for a project directory and
    /// returns the paths that are new since the last observation.
    pub fn observe_new_entries(
        &self,
        project_id: &str,
        relative_directory: &str,
        current_paths: &BTreeSet<String>,
    ) -> rusqlite::Result<Vec<String>> {
        let previous_json: Option<String> = self
            .connection
            .query_row(
                "SELECT entries_json FROM project_file_observations \
                 WHERE project_id = ?1 AND relative_directory = ?2",
                params![project_id, relative_directory],
                |row| row.get(0),
            )
            .optional()?;

        let new_entries = previous_json
            .as_deref()
            .map(serde_json::from_str::<BTreeSet<String>>)
            .transpose()
            .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?
            .map(|previous| current_paths.difference(&previous).cloned().collect())
            .unwrap_or_default();

        let current_json = serde_json::to_string(current_paths)
            .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
        self.connection.execute(
            "INSERT INTO project_file_observations(project_id, relative_directory, entries_json, observed_at) \
             VALUES (?1, ?2, ?3, unixepoch()) \
             ON CONFLICT(project_id, relative_directory) DO UPDATE SET \
             entries_json = excluded.entries_json, observed_at = excluded.observed_at",
            params![project_id, relative_directory, current_json],
        )?;

        Ok(new_entries)
    }
}

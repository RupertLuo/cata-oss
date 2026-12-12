//! Thread display metadata access borrowed from the current workspace session.

use catalyst_desktop_core::infrastructure::sqlite::thread_metadata_repository::SqliteThreadMetadataRepository;
use rusqlite::Connection;

use crate::application::workspace::thread_metadata_service::{
    ThreadMetadataError, ThreadMetadataRepository,
};

pub(crate) struct BorrowedThreadMetadataRepository<'a> {
    repository: SqliteThreadMetadataRepository<'a>,
}

impl<'a> BorrowedThreadMetadataRepository<'a> {
    pub(crate) fn new(connection: &'a Connection) -> Self {
        Self {
            repository: SqliteThreadMetadataRepository::new(connection),
        }
    }
}

impl ThreadMetadataRepository for BorrowedThreadMetadataRepository<'_> {
    fn list_pin_status(
        &self,
        thread_ids: &[String],
    ) -> Result<Vec<(String, bool)>, ThreadMetadataError> {
        self.repository
            .list_pin_status(thread_ids)
            .map_err(|_| ThreadMetadataError::Unavailable)
    }

    fn upsert_pin(&self, thread_id: &str, pinned: bool) -> Result<(), ThreadMetadataError> {
        self.repository
            .upsert_pin(thread_id, pinned)
            .map_err(|_| ThreadMetadataError::Unavailable)
    }
}

use catalyst_desktop_core::domain::quickstarts::{QuickStartHistorySummary, QuickStartRunSnapshot};

/// Each operation completes its storage scope before returning; submission may await afterwards.
pub(crate) trait QuickStartRunRepository: Send + Sync {
    fn save(&self, snapshot: &QuickStartRunSnapshot) -> Result<(), QuickStartStorageError>;
    fn mark_accepted(
        &self,
        run_id: &str,
        thread_id: &str,
        turn_id: &str,
        title: &str,
        at: i64,
    ) -> Result<(), QuickStartStorageError>;
    fn mark_failed(&self, run_id: &str, title: &str, at: i64)
    -> Result<(), QuickStartStorageError>;
    fn list_history(
        &self,
        limit: u32,
    ) -> Result<Vec<QuickStartHistorySummary>, QuickStartStorageError>;
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum QuickStartStorageError {
    #[error("workspace database lock poisoned")]
    Lock,
    #[error("QuickStart run storage failed")]
    Storage(#[source] Box<dyn std::error::Error + Send + Sync>),
}

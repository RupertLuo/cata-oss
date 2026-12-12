use catalyst_desktop_core::migration::{LegacyHistoryRecord, MigrationPlan, MigrationReport};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum MigrationError {
    Unavailable,
    SourceUnavailable,
}

/// Opening a session retains the existing serialization boundary until it is dropped.
pub(crate) trait MigrationSessionFactory: Send + Sync {
    fn open(&self) -> Result<Box<dyn MigrationSession + '_>, MigrationError>;
}

pub(crate) trait MigrationSession {
    fn status(&self) -> Result<MigrationReport, MigrationError>;
    fn source_available(&self) -> bool;
    fn plan(&self) -> Result<MigrationPlan, MigrationError>;
    fn execute(&self, plan: &MigrationPlan) -> Result<MigrationReport, MigrationError>;
    fn histories(&self) -> Result<Vec<LegacyHistoryRecord>, MigrationError>;
    fn bind_continuation(
        &self,
        source_session_id: &str,
        native_thread_id: &str,
    ) -> Result<(), MigrationError>;
}

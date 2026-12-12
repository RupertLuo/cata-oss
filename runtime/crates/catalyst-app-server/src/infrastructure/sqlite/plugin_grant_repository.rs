use super::SharedDatabase;
use catalyst_desktop_core::application::ports::plugin_grant_repository::{
    AcceptedPluginGrantRun, PluginGrantRepository, PluginGrantRepositoryError,
    PluginGrantRunSnapshot, ThreadPluginGrantSnapshot,
};
use catalyst_desktop_core::domain::placements::ThreadId;
use catalyst_desktop_core::domain::plugins::ExternalCapabilityGrant;
use catalyst_desktop_core::infrastructure::sqlite::plugin_grant_repository::SqlitePluginGrantRepository;

pub(crate) struct SharedPluginGrantRepository(SharedDatabase);
impl SharedPluginGrantRepository {
    pub(crate) fn new(database: SharedDatabase) -> Self {
        Self(database)
    }
}
impl PluginGrantRepository for SharedPluginGrantRepository {
    fn read(
        &self,
        thread: &ThreadId,
    ) -> Result<ThreadPluginGrantSnapshot, PluginGrantRepositoryError> {
        let db = self
            .0
            .lock()
            .map_err(|_| PluginGrantRepositoryError::Storage)?;
        SqlitePluginGrantRepository::new(db.connection()).read(thread)
    }
    fn replace_thread_defaults(
        &self,
        thread: &ThreadId,
        revision: i64,
        grants: &[ExternalCapabilityGrant],
        at: i64,
    ) -> Result<ThreadPluginGrantSnapshot, PluginGrantRepositoryError> {
        let db = self
            .0
            .lock()
            .map_err(|_| PluginGrantRepositoryError::Storage)?;
        SqlitePluginGrantRepository::new(db.connection())
            .replace_thread_defaults(thread, revision, grants, at)
    }
    fn record_accepted(
        &self,
        run: &AcceptedPluginGrantRun,
    ) -> Result<(), PluginGrantRepositoryError> {
        let db = self
            .0
            .lock()
            .map_err(|_| PluginGrantRepositoryError::Storage)?;
        SqlitePluginGrantRepository::new(db.connection()).record_accepted(run)
    }
    fn run(
        &self,
        turn: &str,
    ) -> Result<Option<PluginGrantRunSnapshot>, PluginGrantRepositoryError> {
        let db = self
            .0
            .lock()
            .map_err(|_| PluginGrantRepositoryError::Storage)?;
        SqlitePluginGrantRepository::new(db.connection()).run(turn)
    }
}

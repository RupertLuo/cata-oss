use crate::domain::placements::ThreadId;
use crate::domain::plugins::ExternalCapabilityGrant;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ThreadPluginGrantSnapshot {
    pub thread_id: ThreadId,
    pub revision: i64,
    pub grants: Vec<ExternalCapabilityGrant>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AcceptedPluginGrantRun {
    pub turn_id: String,
    pub thread_id: ThreadId,
    pub grants: Vec<ExternalCapabilityGrant>,
    pub accepted_at: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PluginGrantRunSnapshot {
    pub turn_id: String,
    pub thread_id: ThreadId,
    pub grants: Vec<ExternalCapabilityGrant>,
    pub accepted_at: i64,
}

pub trait PluginGrantRepository {
    fn read(
        &self,
        thread_id: &ThreadId,
    ) -> Result<ThreadPluginGrantSnapshot, PluginGrantRepositoryError>;

    fn replace_thread_defaults(
        &self,
        thread_id: &ThreadId,
        expected_revision: i64,
        grants: &[ExternalCapabilityGrant],
        updated_at: i64,
    ) -> Result<ThreadPluginGrantSnapshot, PluginGrantRepositoryError>;

    fn record_accepted(
        &self,
        run: &AcceptedPluginGrantRun,
    ) -> Result<(), PluginGrantRepositoryError>;

    fn run(
        &self,
        turn_id: &str,
    ) -> Result<Option<PluginGrantRunSnapshot>, PluginGrantRepositoryError>;
}

#[derive(Clone, Debug, Eq, PartialEq, thiserror::Error)]
pub enum PluginGrantRepositoryError {
    #[error("Plugin grant storage is unavailable")]
    Storage,
    #[error("Plugin grant revision is stale; current revision is {current_revision}")]
    StaleRevision { current_revision: i64 },
    #[error("turn-only Plugin grants cannot be persisted as thread defaults")]
    TurnOnlyGrantNotPersistable,
    #[error("turn id is already associated with a different Plugin grant snapshot")]
    ConflictingTurn,
}

use crate::application::update_service::UpdatePreparationError;

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct UpdateBlockers {
    pub active_turn: bool,
    pub approval: bool,
    pub cancel_finalization: bool,
    pub artifact_mutation: bool,
    pub migration: bool,
    pub database_transaction: bool,
}

impl UpdateBlockers {
    pub fn is_busy(&self) -> bool {
        self.active_turn
            || self.approval
            || self.cancel_finalization
            || self.artifact_mutation
            || self.migration
            || self.database_transaction
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UpdateJournalEntry {
    pub release_id: String,
    pub version: String,
    pub database_backup_path: String,
    pub previous_installer_sha512: String,
}

pub trait UpdatePreparationPort: Send + Sync {
    fn blockers(&self) -> Result<UpdateBlockers, UpdatePreparationError>;
    fn block_new_runs(&self) -> Result<(), UpdatePreparationError>;
    fn close_mutations(&self) -> Result<(), UpdatePreparationError>;
    fn flush_rollout(&self) -> Result<(), UpdatePreparationError>;
    fn flush_sqlite(&self) -> Result<(), UpdatePreparationError>;
    fn wait_for_artifacts(&self) -> Result<(), UpdatePreparationError>;
    fn backup_database(&self, release_id: &str) -> Result<String, UpdatePreparationError>;
    fn write_journal(&self, entry: &UpdateJournalEntry) -> Result<(), UpdatePreparationError>;
    fn reopen_mutations(&self);
}

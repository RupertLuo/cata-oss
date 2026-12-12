use super::SharedDatabase;
use catalyst_desktop_core::application::ports::turn_gateway::NativeTurnAccepted;
use catalyst_desktop_core::application::turn_preflight::{
    AcceptedTurn, RunMetadataStore, TurnPreflightError, TurnRunSnapshot,
};
use catalyst_desktop_core::infrastructure::sqlite::run_metadata_store::SqliteRunMetadataStore;

pub(crate) struct SharedRunMetadataStore(SharedDatabase);

impl SharedRunMetadataStore {
    pub(crate) fn new(database: SharedDatabase) -> Self {
        Self(database)
    }
}

impl RunMetadataStore for SharedRunMetadataStore {
    fn accepted(
        &self,
        client_request_id: &str,
    ) -> Result<Option<AcceptedTurn>, TurnPreflightError> {
        let database = self
            .0
            .lock()
            .map_err(|_| TurnPreflightError::MetadataUnavailable)?;
        SqliteRunMetadataStore::new(database.connection()).accepted(client_request_id)
    }

    fn begin(&self, snapshot: &TurnRunSnapshot) -> Result<(), TurnPreflightError> {
        let database = self
            .0
            .lock()
            .map_err(|_| TurnPreflightError::MetadataUnavailable)?;
        SqliteRunMetadataStore::new(database.connection()).begin(snapshot)
    }

    fn accept(
        &self,
        snapshot: &TurnRunSnapshot,
        accepted: &NativeTurnAccepted,
        accepted_at: i64,
    ) -> Result<AcceptedTurn, TurnPreflightError> {
        let database = self
            .0
            .lock()
            .map_err(|_| TurnPreflightError::MetadataUnavailable)?;
        SqliteRunMetadataStore::new(database.connection()).accept(snapshot, accepted, accepted_at)
    }
}

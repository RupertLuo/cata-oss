mod model;
mod schema;
mod snapshot;
mod store;

pub use model::*;
pub use snapshot::*;
pub use store::*;

#[derive(Debug, thiserror::Error)]
pub enum HomeError {
    #[error("home schema is newer than supported: {0}")]
    SchemaTooNew(i64),
    #[error("pre-migration backup failed")]
    Migration(#[from] migration_support::MigrationError),
    #[error("selected channel home storage failed")]
    Storage(#[from] rusqlite::Error),
    #[error("selected channel home filesystem failed")]
    Filesystem(#[from] std::io::Error),
    #[error("selected channel home serialization failed")]
    Serialization(#[from] serde_json::Error),
    #[error("selected channel home input is invalid")]
    InvalidInput,
    #[error("selected channel home request already exists")]
    RequestExists,
}

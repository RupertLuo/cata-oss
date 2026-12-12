//! Online Catalyst product authorization client.

mod auth_gateway;
mod device;
mod error;
mod key_access;
mod session_store;

pub use auth_gateway::CatalystAuthClient;
pub use auth_gateway::VerifiedAccountStatus;
pub use auth_gateway::VerifiedSession;
pub use error::ClientError;
pub use session_store::NativeSessionV2;
pub use session_store::ProductSession;
pub use session_store::ProductSessionStore;

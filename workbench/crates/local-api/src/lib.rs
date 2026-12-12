#![forbid(unsafe_code)]

mod api_state;
mod artifact_capability_routes;
mod auth;
mod commands;
mod conversation_routes;
mod data_health_routes;
mod desktop_browser;
mod error_contract;
mod events;
mod idempotency;
mod integration_routes;
mod local_profiles;
pub mod meeting;
mod meeting_transcription;
mod meeting_transcription_routes;
#[cfg(feature = "mock-product-account")]
mod mock_product_account;
mod model;
pub mod ppt_pro;
mod provider_routes;
mod router;
mod server;
mod settings;
mod settings_routes;
mod stdio_transport;
mod todo_routes;
mod todos;
mod workspace_routes;

pub use api_state::ApiState;
pub use auth::*;
pub use commands::*;
pub use desktop_browser::*;
pub use error_contract::*;
pub use events::*;
pub use idempotency::*;
pub use local_profiles::*;
pub use meeting::*;
pub use meeting_transcription::*;
#[cfg(feature = "mock-product-account")]
pub use mock_product_account::*;
pub use model::*;
pub use router::*;
pub use server::*;
pub use settings::*;
pub use stdio_transport::*;
pub use todos::*;

pub const API_VERSION: &str = "v1";

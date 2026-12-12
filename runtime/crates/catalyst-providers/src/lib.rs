//! Catalyst provider implementations and shared registration logic.
//!
//! This crate contains the active Catalyst provider integrations, the shared model/provider
//! policy composition (`bootstrap`), the direct Responses API transport (`direct_responses`), model-list
//! credential validation (`model_list_validator`), and the HTTP client utilities (`http_client`).

// Pre-existing: CatalystError variants are intentionally large (carry diagnostics).
#![allow(clippy::result_large_err)]

// Re-export dependencies used by internal tests via `crate::` paths.
pub use catalyst_anthropic_adapter as anthropic;
pub use catalyst_credentials::redaction;
pub use catalyst_provider_core::error;
pub use catalyst_provider_core::ids;
pub use catalyst_provider_core::provider_registry;

pub mod bootstrap;
pub mod catalog;
pub mod deepseek;
pub mod direct_responses;
pub mod http_client;
pub mod model_list_validator;
pub mod openai;
pub mod providers;
pub mod qwen;

//! Product catalog boundary: native projection and request policy have separate owners.
mod codex_catalog_adapter;
mod request_policy;

// Preserve the established public module API while keeping implementation responsibilities explicit.
pub use codex_catalog_adapter::{build_model_catalog, catalyst_model_provider};
pub use request_policy::build_model_runtime_policies;
pub const CATALYST_PROVIDER_ID: &str = "catalyst";

#[cfg(test)]
mod tests;

//! Shared Catalyst Runtime composition and host-independent services.
//! TUI and App Server adapt these services to their own entry points.

/// Anthropic protocol adapter — re-exported from standalone `catalyst-anthropic-adapter` crate.
pub use catalyst_anthropic_adapter as anthropic;
/// Adapter infrastructure — re-exported from `catalyst-provider-core`.
pub use catalyst_provider_core::adapter;
/// Browser tool — re-exported from standalone `catalyst-tool-browser` crate.
pub use catalyst_tool_browser as browser;
pub mod bootstrap;
pub mod catalyst_home;
pub mod config_overrides;
pub mod control;
pub mod credential_coordination;
/// Credential management — re-exported from `catalyst-credentials`.
pub use catalyst_credentials::credential_resolver;
pub use catalyst_credentials::credential_store;
pub use catalyst_credentials::credential_validation;
pub use catalyst_credentials::managed_credentials;
/// Error types — re-exported from `catalyst-provider-core`.
pub use catalyst_provider_core::error;
/// ID types — re-exported from `catalyst-provider-core`.
pub use catalyst_provider_core::ids;
pub use catalyst_providers::catalog;
/// Provider implementations — re-exported from `catalyst-providers`.
pub use catalyst_providers::deepseek;
pub use catalyst_providers::direct_responses;
pub use catalyst_providers::http_client;
pub use catalyst_tool_image_gen as image_generation;
pub use catalyst_tool_market_data as market_data;
pub mod model_catalog;
pub mod model_tasks;
pub use catalyst_providers::model_list_validator;
pub use catalyst_providers::openai;
pub mod private_skill_session;
pub mod private_skills;
pub mod prompts;
/// Provider registry — re-exported from `catalyst-provider-core`.
pub use catalyst_provider_core::provider_registry;
pub use catalyst_providers::providers;
pub mod public_skills;
pub use catalyst_credentials::redaction;
pub use catalyst_providers::qwen;
pub mod runtime;
pub mod schedule_parsing;
/// Search tool — re-exported from standalone `catalyst-tool-search` crate.
pub use catalyst_tool_search as search;
pub mod title_generation;
pub mod transport;

#[cfg(any(test, feature = "test-support"))]
mod test_runtime_path;
#[cfg(any(test, feature = "test-support"))]
// Test fixtures intentionally mirror the production transport API so they can be substituted
// without an adapter that would hide integration mismatches.
#[allow(clippy::result_large_err)]
pub mod test_support;

//! Catalyst TUI entry adapters. Shared Runtime services live in `catalyst-runtime`.
//! Re-exports keep existing Rust callers compatible during migration.

pub mod auth_tui;
mod tui_credential_status;
pub mod tui_model_runtime;

pub use catalyst_runtime::{
    adapter, anthropic, browser, catalog, catalyst_home, config_overrides, control,
    credential_resolver, credential_store, credential_validation, deepseek, direct_responses,
    error, http_client, ids, image_generation, managed_credentials, market_data, model_catalog,
    model_list_validator, openai, private_skill_session, private_skills, prompts,
    provider_registry, providers, public_skills, qwen, redaction, runtime, schedule_parsing,
    search, title_generation, transport,
};

#[cfg(any(test, feature = "test-support"))]
pub use catalyst_runtime::test_support;

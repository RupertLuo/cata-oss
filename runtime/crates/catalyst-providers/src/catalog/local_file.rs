//! Local provider catalog loading with built-in DeepSeek default fallback.

use super::CATALOG_PATH_ENV;
use super::invalid_catalog;
use super::parser::parse_provider_catalog_toml;
use catalyst_provider_core::error::CatalystResult;
use catalyst_provider_core::provider_registry::ProviderCatalog;
use std::path::Path;

const EMBEDDED_DEFAULT_CATALOG: &str = include_str!("../../../../example.toml");

/// Load the local provider catalog from `CATALYST_PROVIDER_CATALOG_FILE` when set,
/// or fall back to the built-in DeepSeek catalog.
pub fn load_provider_catalog(base_instructions: &str) -> CatalystResult<ProviderCatalog> {
    let Some(path) = std::env::var_os(CATALOG_PATH_ENV) else {
        return parse_provider_catalog_toml(EMBEDDED_DEFAULT_CATALOG, base_instructions);
    };
    let path = path.to_str().ok_or_else(invalid_catalog)?;
    let path = Path::new(path);
    if !path.is_absolute() {
        return Err(invalid_catalog());
    }
    let contents = std::fs::read_to_string(path).map_err(|_| invalid_catalog())?;
    parse_provider_catalog_toml(&contents, base_instructions)
}

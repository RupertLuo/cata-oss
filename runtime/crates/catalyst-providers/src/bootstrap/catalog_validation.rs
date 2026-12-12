//! Runtime requirements for catalog routes and concrete policy implementations.

use crate::bootstrap::direct_responses::direct_responses_policies;
use crate::catalog::COMPACT_MODEL_ROLE;
use crate::catalog::SCHEDULE_TEXT_MODEL_ROLE;
use crate::catalog::SCHEDULE_VISION_MODEL_ROLE;
use crate::catalog::TITLE_MODEL_ROLE;
use crate::catalog::invalid_catalog;
use catalyst_provider_core::error::CatalystResult;
use catalyst_provider_core::provider_registry::ProviderCatalog;
use catalyst_provider_core::provider_registry::ProviderTransport;

/// Validate that the runtime has a concrete implementation for every active catalog route.
pub fn validate_runtime_catalog(catalog: &ProviderCatalog) -> CatalystResult<()> {
    let registry = catalog.registry()?;
    for role in [
        COMPACT_MODEL_ROLE,
        TITLE_MODEL_ROLE,
        SCHEDULE_TEXT_MODEL_ROLE,
        SCHEDULE_VISION_MODEL_ROLE,
    ] {
        let model_id = catalog.model_role(role).ok_or_else(invalid_catalog)?;
        registry.route(model_id).map_err(|_| invalid_catalog())?;
    }
    let vision_model = registry
        .route(
            catalog
                .model_role(SCHEDULE_VISION_MODEL_ROLE)
                .ok_or_else(invalid_catalog)?,
        )
        .map_err(|_| invalid_catalog())?;
    if !vision_model.model.capabilities.supports_images {
        return Err(invalid_catalog());
    }

    for model in registry.active_models() {
        let provider = registry
            .provider(&model.provider_id)
            .ok_or_else(invalid_catalog)?;
        if matches!(provider.transport, ProviderTransport::Adapter { .. }) {
            return Err(invalid_catalog());
        }
    }
    // Force policy composition at the same boundary as runtime validation, so a bad policy
    // registration cannot leave a validated registry with an unusable transport.
    direct_responses_policies(catalog).map(|_| ())
}

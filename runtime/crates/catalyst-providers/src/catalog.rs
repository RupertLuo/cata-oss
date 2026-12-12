//! Catalog entry points and stable model-role identifiers.

pub mod local_file;
pub mod parser;
mod schema;

pub use crate::bootstrap::catalog_validation::validate_runtime_catalog;
pub use local_file::load_provider_catalog;
pub use parser::parse_provider_catalog_toml;

use catalyst_provider_core::error::CatalystError;
use catalyst_provider_core::error::REGISTRY_INVALID;

pub const CATALOG_PATH_ENV: &str = "CATALYST_PROVIDER_CATALOG_FILE";
pub const COMPACT_MODEL_ROLE: &str = "compact";
pub const SCHEDULE_TEXT_MODEL_ROLE: &str = "schedule_text";
pub const SCHEDULE_VISION_MODEL_ROLE: &str = "schedule_vision";
pub const TITLE_MODEL_ROLE: &str = "title";

pub(crate) fn invalid_catalog() -> CatalystError {
    CatalystError::new(
        REGISTRY_INVALID,
        "The local provider catalog is invalid.",
        Some("Fix the catalog and restart Catalyst.".to_string()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use catalyst_provider_core::ids::ProductModelId;
    use catalyst_provider_core::ids::ProviderId;

    const CONFIG: &str = r#"
version = 2

[model_roles]
compact = "arbitrary/alpha"
title = "arbitrary/alpha"
schedule_text = "arbitrary/alpha"
schedule_vision = "arbitrary/beta"

[[providers]]
id = "arbitrary"
display_name = "Arbitrary"
base_url = "https://provider.example.test/v1/"
credential_env = "ARBITRARY_API_KEY"
transport = "responses"

[[providers.models]]
id = "arbitrary/alpha"
display_name = "Alpha"
upstream_model_id = "vendor-alpha"
is_default = true

[providers.models.capabilities]
context_window = 128000
max_output_tokens = 16384
supports_parallel_tool_calls = true
reasoning_efforts = ["medium"]

[[providers.models]]
id = "arbitrary/beta"
display_name = "Beta"
upstream_model_id = "vendor-beta"

[providers.models.capabilities]
context_window = 128000
max_output_tokens = 16384
supports_images = true
reasoning_efforts = ["low", "medium"]
"#;

    #[test]
    fn parses_arbitrary_responses_provider_and_models() {
        let catalog = parse_provider_catalog_toml(CONFIG, "instructions").unwrap();
        let registry = catalog.registry().unwrap();
        let route = registry
            .route(&ProductModelId::new("arbitrary/beta").unwrap())
            .unwrap();
        assert_eq!(route.model.upstream_model_id, "vendor-beta");
        assert_eq!(
            catalog
                .model_role(TITLE_MODEL_ROLE)
                .map(ProductModelId::as_str),
            Some("arbitrary/alpha")
        );
        assert_eq!(
            catalog.endpoint(&ProviderId::new("arbitrary").unwrap()),
            Some("https://provider.example.test/v1")
        );
    }

    #[test]
    fn rejects_strict_catalog_errors() {
        for invalid in [
            CONFIG.replace("version = 2", "version = 3"),
            CONFIG.replace("id = \"arbitrary\"", "unknown = true\nid = \"arbitrary\""),
            CONFIG.replace("id = \"arbitrary/alpha\"", "id = \"other/alpha\""),
            CONFIG.replace(
                "base_url = \"https://provider.example.test/v1/\"",
                "base_url = \"not-url\"",
            ),
            CONFIG.replace("is_default = true", "is_default = false"),
            CONFIG.replace(
                "schedule_vision = \"arbitrary/beta\"",
                "schedule_vision = \"arbitrary/missing\"",
            ),
        ] {
            assert_eq!(
                parse_provider_catalog_toml(&invalid, "instructions")
                    .unwrap_err()
                    .code(),
                REGISTRY_INVALID
            );
        }
    }

    #[test]
    fn rejects_duplicate_provider_and_model_policy_ids() {
        let duplicate_provider = format!("{}\n{}", CONFIG, CONFIG);
        assert_eq!(
            parse_provider_catalog_toml(&duplicate_provider, "instructions")
                .unwrap_err()
                .code(),
            REGISTRY_INVALID
        );
        let duplicate_model = CONFIG.replace("id = \"arbitrary/beta\"", "id = \"arbitrary/alpha\"");
        assert_eq!(
            parse_provider_catalog_toml(&duplicate_model, "instructions")
                .unwrap_err()
                .code(),
            REGISTRY_INVALID
        );
    }

    #[test]
    fn accepts_an_arbitrary_responses_provider_with_tavily() {
        let config = format!(
            "{CONFIG}\n\n[[providers]]\nid = \"tavily\"\ndisplay_name = \"Tavily\"\ncredential_env = \"CATALYST_TAVILY_API_KEY\"\ntransport = \"adapter\"\nadapter_id = \"tavily-search\"\nkind = \"search_service\"\nmodels = []\n"
        );
        let catalog = parse_provider_catalog_toml(&config, "instructions").unwrap();
        validate_runtime_catalog(&catalog).unwrap();
    }

    #[test]
    fn schedule_vision_role_requires_an_image_capable_model() {
        let config = format!(
            "{}\n\n[[providers]]\nid = \"tavily\"\ndisplay_name = \"Tavily\"\ncredential_env = \"CATALYST_TAVILY_API_KEY\"\ntransport = \"adapter\"\nadapter_id = \"tavily-search\"\nkind = \"search_service\"\nmodels = []\n",
            CONFIG.replace("supports_images = true", "supports_images = false")
        );
        let catalog = parse_provider_catalog_toml(&config, "instructions").unwrap();
        assert_eq!(
            validate_runtime_catalog(&catalog).unwrap_err().code(),
            REGISTRY_INVALID
        );
    }

    #[test]
    fn checked_in_example_catalog_remains_valid() {
        let catalog =
            parse_provider_catalog_toml(include_str!("../../../example.toml"), "instructions")
                .unwrap();
        validate_runtime_catalog(&catalog).unwrap();
    }

    #[test]
    fn checked_in_catalog_preserves_the_published_provider_and_model_ids() {
        let catalog =
            parse_provider_catalog_toml(include_str!("../../../example.toml"), "instructions")
                .unwrap();
        let registry = catalog.registry().unwrap();
        let providers = registry
            .providers()
            .map(|provider| provider.id.as_str())
            .collect::<std::collections::BTreeSet<_>>();
        assert_eq!(
            providers,
            std::collections::BTreeSet::from(["deepseek"])
        );
        let models = registry
            .active_models()
            .map(|model| model.id.as_str())
            .collect::<std::collections::BTreeSet<_>>();
        assert_eq!(
            models,
            std::collections::BTreeSet::from([
                "deepseek/deepseek-flash",
                "deepseek/deepseek-v4-flash",
                "deepseek/deepseek-v4-flash-vision-exp",
                "deepseek/deepseek-v4-pro",
            ])
        );
    }

    #[test]
    fn published_flash_ids_keep_saved_tasks_routable_to_the_current_upstream() {
        let catalog =
            parse_provider_catalog_toml(include_str!("../../../example.toml"), "instructions")
                .unwrap();
        let registry = catalog.registry().unwrap();
        let canonical = registry.default_model().unwrap();
        assert_eq!(canonical.id.as_str(), "deepseek/deepseek-flash");
        for id in [
            "deepseek/deepseek-v4-flash",
            "deepseek/deepseek-v4-flash-vision-exp",
        ] {
            let id = catalyst_provider_core::ids::ProductModelId::new(id).unwrap();
            let route = registry.route(&id).unwrap();
            assert_eq!(route.model.id, id);
            assert_eq!(route.model.upstream_model_id, canonical.upstream_model_id);
            assert_eq!(route.model.capabilities, canonical.capabilities);
            assert!(!route.model.is_default);
            // Workbench preflight checks membership before dispatching a saved ID.
            assert!(registry.active_models().any(|model| model.id == id));
        }
    }

    #[test]
    fn rejects_an_unknown_active_adapter() {
        let config = CONFIG.replace("is_default = true", "is_default = false");
        let config = format!(
            "{config}\n\n[[providers]]\nid = \"custom-adapter\"\ndisplay_name = \"Custom Adapter\"\ncredential_env = \"CUSTOM_ADAPTER_KEY\"\ntransport = \"adapter\"\nadapter_id = \"custom-adapter\"\n\n[[providers.models]]\nid = \"custom-adapter/model\"\ndisplay_name = \"Model\"\nupstream_model_id = \"model\"\nis_default = true\n\n[providers.models.capabilities]\ncontext_window = 128000\nmax_output_tokens = 16384\nreasoning_efforts = [\"medium\"]\n\n[[providers]]\nid = \"tavily\"\ndisplay_name = \"Tavily\"\ncredential_env = \"CATALYST_TAVILY_API_KEY\"\ntransport = \"adapter\"\nadapter_id = \"tavily-search\"\nkind = \"search_service\"\nmodels = []\n"
        );
        let catalog = parse_provider_catalog_toml(&config, "instructions").unwrap();
        assert_eq!(
            validate_runtime_catalog(&catalog).unwrap_err().code(),
            REGISTRY_INVALID
        );
    }
}

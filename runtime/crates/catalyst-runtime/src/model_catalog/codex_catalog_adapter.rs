//! Project product models and provider settings into the native Codex catalog contract.
use super::request_policy::{STREAM_MAX_RETRIES, tool_output_truncation_limit};
use crate::error::{CatalystError, CatalystResult, REGISTRY_INVALID};
use crate::provider_registry::{ModelSpec, ProviderRegistry};
use codex_model_provider_info::ModelProviderInfo;
use codex_protocol::openai_models::{ModelInfo, ModelsResponse};
use serde_json::json;

pub fn build_model_catalog(registry: &ProviderRegistry) -> CatalystResult<Option<ModelsResponse>> {
    let mut models = registry.active_models().collect::<Vec<_>>();
    if models.is_empty() {
        return Ok(None);
    }
    models.sort_by(|left, right| {
        right
            .is_default
            .cmp(&left.is_default)
            .then_with(|| left.id.cmp(&right.id))
    });
    let models = models
        .into_iter()
        .enumerate()
        .map(|(priority, model)| model_info(registry, model, priority))
        .collect::<CatalystResult<Vec<_>>>()?;
    Ok(Some(ModelsResponse { models }))
}

pub fn catalyst_model_provider() -> ModelProviderInfo {
    ModelProviderInfo {
        name: "Catalyst".to_string(),
        base_url: Some("https://catalyst.local.invalid/v1".to_string()),
        env_key: None,
        requires_openai_auth: false,
        stream_max_retries: Some(STREAM_MAX_RETRIES),
        ..ModelProviderInfo::default()
    }
}

fn model_info(
    registry: &ProviderRegistry,
    model: &ModelSpec,
    priority: usize,
) -> CatalystResult<ModelInfo> {
    let provider = registry
        .provider(&model.provider_id)
        .expect("registry validation guarantees a model provider");
    let priority = i32::try_from(priority).map_err(|_| invalid_catalog_model(model))?;
    let reasoning = model
        .capabilities
        .reasoning_efforts
        .iter()
        .map(|effort| {
            json!({
                "effort": effort,
                "description": effort.to_string(),
            })
        })
        .collect::<Vec<_>>();
    let input_modalities = if model.capabilities.supports_images {
        vec!["text", "image"]
    } else {
        vec!["text"]
    };
    let is_deepseek_vision =
        model.provider_id.as_str() == "deepseek" && model.capabilities.supports_images;
    serde_json::from_value(json!({
        "slug": model.id.as_str(),
        "display_name": model.display_name.as_str(),
        "description": format!("{} · {}", provider.display_name, model.description),
        "default_reasoning_level": model.capabilities.reasoning_efforts.first(),
        "supported_reasoning_levels": reasoning,
        "shell_type": "shell_command",
        "visibility": "list",
        "supported_in_api": true,
        "priority": priority,
        "upgrade": null,
        "model_messages": {
            "instructions_template": model.capabilities.base_instructions.as_str(),
        },
        "supports_reasoning_summary_parameter": model.capabilities.supports_reasoning_summaries,
        "support_verbosity": false,
        "default_verbosity": null,
        // Catalyst's Windows runtime exposes the native freeform editor so models do not need to
        // transport source text through PowerShell command strings. Keep the other platforms on
        // their existing catalog contract.
        "apply_patch_tool_type": if cfg!(windows) { Some("freeform") } else { None },
        "truncation_policy": {
            "mode": "tokens",
            "limit": tool_output_truncation_limit(model.capabilities.context_window),
        },
        "supports_image_detail_original": is_deepseek_vision,
        "supports_search_tool": model.capabilities.supports_search_tool,
        "context_window": model.capabilities.context_window,
        "experimental_supported_tools": [],
        "input_modalities": input_modalities,
    }))
    .map_err(|_| invalid_catalog_model(model))
}

fn invalid_catalog_model(model: &ModelSpec) -> CatalystError {
    CatalystError::new(
        REGISTRY_INVALID,
        format!("Catalog metadata for model {} is invalid.", model.id),
        Some("Fix the local provider catalog.".to_string()),
    )
}

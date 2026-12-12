use super::request_policy::{STREAM_MAX_RETRIES, tool_output_truncation_limit};
use super::*;
use crate::ids::AdapterId;
use crate::ids::ProductModelId;
use crate::ids::ProviderId;
use crate::provider_registry::AdapterRegistration;
use crate::provider_registry::ModelCapabilities;
use crate::provider_registry::ModelSpec;
use crate::provider_registry::ProviderRegistry;
use crate::provider_registry::ProviderSpec;
use crate::provider_registry::ProviderTransport;
use codex_protocol::openai_models::ApplyPatchToolType;
use codex_protocol::openai_models::InputModality;
use codex_protocol::openai_models::ReasoningEffort;

fn fake_model(id: &str, is_default: bool, supports_search_tool: bool) -> ModelSpec {
    ModelSpec {
        id: ProductModelId::new(id).unwrap(),
        display_name: id.to_string(),
        description: "test description".to_string(),
        provider_id: ProviderId::new("fake").unwrap(),
        upstream_model_id: id.to_string(),
        is_default,
        capabilities: ModelCapabilities {
            context_window: 64_000,
            max_output_tokens: 8_192,
            supports_images: id.ends_with("zeta"),
            supports_parallel_tool_calls: true,
            supports_search_tool,
            supports_reasoning_summaries: false,
            reasoning_efforts: vec![ReasoningEffort::Low, ReasoningEffort::High],
            base_instructions: "test instructions".to_string(),
        },
    }
}

fn registry_with_models(models: Vec<ModelSpec>, production_ready: bool) -> ProviderRegistry {
    ProviderRegistry::new(
        vec![ProviderSpec {
            id: ProviderId::new("fake").unwrap(),
            display_name: "Fake Provider".to_string(),
            credential_env: "FAKE_API_KEY".to_string(),
            transport: ProviderTransport::Adapter {
                adapter_id: AdapterId::new("fake-adapter").unwrap(),
            },
            kind: crate::provider_registry::ProviderKind::ModelProvider,
            validation_policy: crate::provider_registry::CredentialValidationPolicy::Eager,
        }],
        models,
        vec![AdapterRegistration {
            id: AdapterId::new("fake-adapter").unwrap(),
            production_ready,
        }],
        vec![],
    )
    .unwrap()
}

fn example_registry() -> ProviderRegistry {
    crate::catalog::parse_provider_catalog_toml(include_str!("../../../../example.toml"), "")
        .unwrap()
        .registry()
        .unwrap()
}

#[test]
fn catalog_preserves_instructions_for_the_native_model_consumer() {
    let registry = registry_with_models(vec![fake_model("fake/default", true, false)], true);
    let catalog = build_model_catalog(&registry).unwrap().unwrap();
    assert_eq!(
        catalog.models[0].get_model_instructions(None),
        "test instructions"
    );

    let wire = serde_json::to_value(&catalog).unwrap();
    assert_eq!(
        wire["models"][0]["model_messages"]["instructions_template"],
        "test instructions"
    );
    let decoded: codex_protocol::openai_models::ModelsResponse =
        serde_json::from_value(wire).unwrap();
    assert_eq!(
        decoded.models[0].get_model_instructions(None),
        "test instructions"
    );
}

#[test]
fn catalog_is_default_first_then_product_id() {
    let registry = registry_with_models(
        vec![
            fake_model("fake/zeta", false, false),
            fake_model("fake/default", true, true),
            fake_model("fake/alpha", false, false),
        ],
        true,
    );
    let catalog = build_model_catalog(&registry).unwrap().unwrap();
    let slugs = catalog
        .models
        .iter()
        .map(|model| model.slug.as_str())
        .collect::<Vec<_>>();
    assert_eq!(slugs, vec!["fake/default", "fake/alpha", "fake/zeta"]);
    assert!(
        catalog.models[0]
            .description
            .as_deref()
            .unwrap()
            .starts_with("Fake Provider · ")
    );
    assert_eq!(catalog.models[0].priority, 0);
    assert!(catalog.models[0].supports_search_tool);
    assert!(!catalog.models[1].supports_search_tool);
    assert!(!catalog.models[2].supports_search_tool);
    assert_eq!(
        catalog.models[2].input_modalities,
        vec![InputModality::Text, InputModality::Image]
    );
}

#[test]
fn windows_catalog_exposes_native_apply_patch() {
    let registry = registry_with_models(vec![fake_model("fake/default", true, false)], true);
    let catalog = build_model_catalog(&registry).unwrap().unwrap();

    if cfg!(windows) {
        assert_eq!(
            catalog.models[0].apply_patch_tool_type,
            Some(ApplyPatchToolType::Freeform)
        );
    } else {
        assert_eq!(catalog.models[0].apply_patch_tool_type, None);
    }
}

#[test]
fn qwen_runtime_policy_enables_incremental_and_disables_parallel_tools() {
    let registry = example_registry();
    let policies = build_model_runtime_policies(&registry);

    assert!(
        policies
            .iter()
            .filter(|(model, _)| model.starts_with("qwen/"))
            .all(|(_, policy)| policy.supports_http_incremental_requests
                && policy.relocates_tool_output_images
                && policy.supports_parallel_tool_calls == Some(false)
                && policy.max_request_body_bytes
                    == Some(crate::qwen::QWEN_MAX_REQUEST_BODY_BYTES as u64))
    );
}

#[test]
fn deepseek_catalog_publishes_native_responses_limits() {
    let registry = example_registry();
    let catalog = build_model_catalog(&registry).unwrap().unwrap();
    let deepseek = catalog
        .models
        .iter()
        .filter(|model| model.slug.starts_with("deepseek/"))
        .collect::<Vec<_>>();
    assert_eq!(
        deepseek
            .iter()
            .map(|model| (model.slug.as_str(), model.supports_image_detail_original))
            .collect::<Vec<_>>(),
        vec![
            ("deepseek/deepseek-flash", true),
            ("deepseek/deepseek-v4-flash", true),
            ("deepseek/deepseek-v4-flash-vision-exp", true),
            ("deepseek/deepseek-v4-pro", false),
        ]
    );
    assert!(
        deepseek
            .iter()
            .all(|model| model.context_window == Some(272_000))
    );
    let policies = build_model_runtime_policies(&registry);
    assert!(deepseek.iter().all(|model| {
        let policy = policies.get(&model.slug).unwrap();
        policy.max_request_body_bytes == Some(crate::deepseek::MAX_REQUEST_BODY_BYTES as u64)
            && !policy.supports_http_incremental_requests
            && policy.supports_parallel_tool_calls.is_none()
    }));
}

#[test]
fn reasoning_summary_support_reaches_the_catalog_per_model() {
    // Core reads this field to decide whether to send `reasoning.summary`; it used to be
    // hardcoded to false here, which silently suppressed reasoning streaming for every model.
    let mut summarising = fake_model("fake/summarising", true, false);
    summarising.capabilities.supports_reasoning_summaries = true;
    let registry = registry_with_models(
        vec![summarising, fake_model("fake/silent", false, false)],
        true,
    );
    let catalog = build_model_catalog(&registry).unwrap().unwrap();
    assert_eq!(catalog.models[0].slug, "fake/summarising");
    assert!(catalog.models[0].supports_reasoning_summary_parameter);
    assert!(!catalog.models[1].supports_reasoning_summary_parameter);
}

#[test]
fn no_ready_adapter_means_no_catalog() {
    let registry = registry_with_models(vec![fake_model("fake/default", true, false)], false);
    assert!(build_model_catalog(&registry).unwrap().is_none());
}

#[test]
fn the_reconnect_window_outlasts_a_multi_second_connection_burst() {
    let provider = catalyst_model_provider();
    let attempts = provider.stream_max_retries();
    assert_eq!(attempts, STREAM_MAX_RETRIES);
    // Core sleeps 200ms * 2^(n-1) before attempt n, so the window is 200ms * (2^N - 1). The
    // stock 5 attempts cover ~6s, which is shorter than the connection bursts these routes
    // produce — every attempt lands inside one failure and the turn dies empty.
    let window_ms: u64 = (1..=attempts).map(|n| 200 * 2u64.pow(n as u32 - 1)).sum();
    assert!(
        (20_000..40_000).contains(&window_ms),
        "reconnect window is {window_ms}ms"
    );
}

/// A single tool output must never be allowed to fill the context window.
/// This limit used to be `context_window` itself, and since the consumer
/// multiplies it by 1.2 an 840 KB `market_data` response passed through
/// untouched and wedged the session.
#[test]
fn one_tool_output_can_never_approach_the_context_window() {
    for context_window in [64_000, 128_000, 258_400, 1_000_000] {
        let limit = tool_output_truncation_limit(context_window);
        assert!(
            limit > 0 && limit <= context_window / 4,
            "limit {limit} is not a safe fraction of window {context_window}"
        );
        // The consumer applies `policy * 1.2` before truncating.
        let applied = (limit as f64 * 1.2).ceil() as i64;
        assert!(
            applied < context_window / 2,
            "applied budget {applied} is too close to window {context_window}"
        );
    }
}

/// The backstop only exists to catch tools that do not cap themselves, so it
/// must not bite on the ones that do: `exec_command` self-limits to 10k
/// tokens (~40 KB) and a `catalyst_web` page to 100 KB.
#[test]
fn the_backstop_leaves_well_behaved_tool_output_alone() {
    // Budgets are spent in bytes at ~4 bytes/token, and the consumer applies
    // `policy * 1.2` before truncating.
    const APPROX_BYTES_PER_TOKEN: i64 = 4;
    let byte_budget = |window| {
        (tool_output_truncation_limit(window) as f64 * 1.2).ceil() as i64 * APPROX_BYTES_PER_TOKEN
    };

    // Every context window Catalyst actually ships, smallest first.
    for window in [
        262_144, 262_144, 272_000, 272_000, 272_000, 1_048_576, 1_048_576,
    ] {
        let budget = byte_budget(window);
        assert!(
            budget > 40_000,
            "window {window} would truncate a full exec_command output ({budget} bytes)"
        );
        assert!(
            budget > 100_000,
            "window {window} would truncate a single web page ({budget} bytes)"
        );
    }

    // Below the shipping range the floor still clears `exec_command`, which
    // is the only tool that reliably emits large well-formed output. A
    // 100 KB web page is ~25k tokens and genuinely does not belong in a
    // window that small, so there the backstop is meant to bite.
    assert!(byte_budget(64_000) > 40_000);
}

#[test]
fn catalyst_provider_never_requests_openai_auth() {
    let provider = catalyst_model_provider();
    assert_eq!(provider.name, "Catalyst");
    assert!(!provider.requires_openai_auth);
    assert!(provider.env_key.is_none());
    assert_eq!(
        provider.base_url.as_deref(),
        Some("https://catalyst.local.invalid/v1")
    );
}

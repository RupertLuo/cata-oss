// Responsibility (core): stable secret-free provider resource serialization, credential Debug
// redaction and rejection of unknown credential fields. Actual HTTP result mapping is owned by
// provider_routes, so a repeated self-comparison of a hand-built response adds no proof here.
// Fixture owner: this file; independent typed resources, requests and JSON, with no stored secrets.
// Trigger: provider/credential resource schema, Debug implementation or deserialization changes.
// Minimum: cargo test --locked -p catalyst-local-api --test provider_contract <case> -- --exact
// Use the full function name and 320 collection rules; shared resource changes cover this small target.
// Does not prove HTTP authorization/replay, credential persistence or provider authentication.

use catalyst_local_api::{
    ApiCommand, CredentialEntryResource, CredentialGroupResource, CredentialListResource,
    CredentialStatusResource, CredentialStoreRequest, ModelProviderResource, ModelResource,
    ProviderCatalogResource, SearchServiceResource,
};
use serde_json::json;

#[test]
fn provider_resources_have_stable_secret_free_shapes() {
    let providers = ProviderCatalogResource {
        default_model: "deepseek/deepseek-v4-pro".to_string(),
        model_providers: vec![ModelProviderResource {
            id: "deepseek".to_string(),
            display_name: "DeepSeek".to_string(),
            selectable: true,
            credential_status: CredentialStatusResource::Verified,
            models: vec![ModelResource {
                id: "deepseek/deepseek-v4-pro".to_string(),
                display_name: "DeepSeek V4 Pro".to_string(),
                supported_reasoning_efforts: vec!["high".to_string()],
                default_reasoning_effort: Some("high".to_string()),
                reserved: false,
            }],
        }],
        search_services: vec![SearchServiceResource {
            id: "tavily".to_string(),
            display_name: "Tavily".to_string(),
            credential_status: CredentialStatusResource::Missing,
        }],
    };
    assert_eq!(
        serde_json::to_value(providers).unwrap()["defaultModel"],
        "deepseek/deepseek-v4-pro"
    );

    let credentials = CredentialListResource {
        data: vec![CredentialEntryResource {
            provider_id: "deepseek".to_string(),
            display_name: "DeepSeek".to_string(),
            group: CredentialGroupResource::ModelProviders,
            environment_variable: "CATALYST_DEEPSEEK_API_KEY".to_string(),
            status: CredentialStatusResource::Verified,
            base_url: None,
            default_base_url: Some("https://api.deepseek.com".to_string()),
        }],
    };
    let encoded = serde_json::to_string(&credentials).unwrap();
    assert!(!encoded.contains("value"));
    assert!(!encoded.contains("prefix"));
}

#[test]
fn credential_store_request_and_command_debug_always_redact_the_value() {
    let request: CredentialStoreRequest = serde_json::from_value(json!({
        "value": "credential-sentinel"
    }))
    .unwrap();
    assert!(!format!("{request:?}").contains("credential-sentinel"));
    let command = ApiCommand::CredentialStore {
        provider_id: "deepseek".to_string(),
        request,
    };
    assert!(!format!("{command:?}").contains("credential-sentinel"));
}

#[test]
fn credential_store_body_rejects_unknown_fields() {
    assert!(
        serde_json::from_value::<CredentialStoreRequest>(json!({
            "value": "secret",
            "permissions": "unexpected"
        }))
        .is_err()
    );
}

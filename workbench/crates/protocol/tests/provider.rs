use catalyst_protocol::{
    CredentialGroup, CredentialListResponse, CredentialMutationResponse, CredentialProviderParams,
    CredentialStatus, CredentialStoreParams, ProviderListResponse,
};
use serde_json::json;

#[test]
fn provider_and_credential_catalogs_decode_only_public_metadata() {
    let providers: ProviderListResponse = serde_json::from_value(json!({
        "defaultModel": "deepseek/deepseek-v4-pro",
        "modelProviders": [{
            "id": "deepseek",
            "displayName": "DeepSeek",
            "selectable": true,
            "credentialStatus": "verified",
            "models": [{"id": "deepseek/deepseek-v4-pro", "displayName": "DeepSeek V4 Pro"}]
        }],
        "searchServices": [{
            "id": "tavily",
            "displayName": "Tavily",
            "credentialStatus": "environmentOverride"
        }]
    }))
    .unwrap();
    assert_eq!(providers.default_model, "deepseek/deepseek-v4-pro");
    assert_eq!(
        providers.model_providers[0].credential_status,
        CredentialStatus::Verified
    );
    assert_eq!(
        providers.search_services[0].credential_status,
        CredentialStatus::EnvironmentOverride
    );

    let credentials: CredentialListResponse = serde_json::from_value(json!({
        "credentials": [{
            "providerId": "deepseek",
            "displayName": "DeepSeek",
            "group": "modelProviders",
            "environmentVariable": "CATALYST_DEEPSEEK_API_KEY",
            "status": "managed"
        }]
    }))
    .unwrap();
    assert_eq!(
        credentials.credentials[0].group,
        CredentialGroup::ModelProviders
    );
    assert_eq!(credentials.credentials[0].status, CredentialStatus::Managed);
}

#[test]
fn provider_and_credential_responses_reject_unknown_fields_at_every_fixed_level() {
    let provider_cases = [
        json!({
            "defaultModel": "deepseek/model",
            "modelProviders": [],
            "searchServices": [],
            "future": true
        }),
        json!({
            "defaultModel": "deepseek/model",
            "modelProviders": [{
                "id": "deepseek", "displayName": "DeepSeek", "selectable": true,
                "credentialStatus": "verified", "models": [], "future": true
            }],
            "searchServices": []
        }),
        json!({
            "defaultModel": "deepseek/model",
            "modelProviders": [{
                "id": "deepseek", "displayName": "DeepSeek", "selectable": true,
                "credentialStatus": "verified",
                "models": [{"id": "deepseek/model", "displayName": "Model", "future": true}]
            }],
            "searchServices": []
        }),
        json!({
            "defaultModel": "deepseek/model", "modelProviders": [],
            "searchServices": [{
                "id": "tavily", "displayName": "Tavily",
                "credentialStatus": "verified", "future": true
            }]
        }),
    ];
    for value in provider_cases {
        assert!(serde_json::from_value::<ProviderListResponse>(value).is_err());
    }

    for value in [
        json!({"credentials": [], "future": true}),
        json!({"credentials": [{
            "providerId": "deepseek", "displayName": "DeepSeek",
            "group": "modelProviders", "environmentVariable": "CATALYST_DEEPSEEK_API_KEY",
            "status": "verified", "value": "must-not-be-accepted"
        }]}),
        json!({"credentials": [{
            "providerId": "deepseek", "displayName": "DeepSeek",
            "group": "modelProviders", "environmentVariable": "CATALYST_DEEPSEEK_API_KEY",
            "status": "verified", "prefix": "sk"
        }]}),
    ] {
        assert!(serde_json::from_value::<CredentialListResponse>(value).is_err());
    }

    assert!(
        serde_json::from_value::<CredentialMutationResponse>(json!({
            "status": "savedUnverified", "warning": "safe", "future": true
        }))
        .is_err()
    );
    assert!(
        serde_json::from_value::<catalyst_protocol::CredentialDeleteResponse>(json!({
            "deleted": true, "future": true
        }))
        .is_err()
    );
}

#[test]
fn credential_mutation_params_have_exact_wire_shapes_and_redacted_debug() {
    let provider = CredentialProviderParams::new("deepseek");
    assert_eq!(
        serde_json::to_value(&provider).unwrap(),
        json!({"providerId": "deepseek"})
    );

    let store = CredentialStoreParams::new("deepseek", "credential-sentinel");
    assert_eq!(
        serde_json::to_value(&store).unwrap(),
        json!({"providerId": "deepseek", "value": "credential-sentinel"})
    );
    assert!(!format!("{store:?}").contains("credential-sentinel"));
}

#[test]
fn credential_mutation_response_keeps_only_sanitized_status() {
    let verified: CredentialMutationResponse =
        serde_json::from_value(json!({"status": "verified"})).unwrap();
    assert_eq!(verified, CredentialMutationResponse::Verified);
    let warning: CredentialMutationResponse = serde_json::from_value(json!({
        "status": "savedUnverified",
        "warning": "Credential saved; validation is temporarily unavailable."
    }))
    .unwrap();
    assert!(matches!(
        warning,
        CredentialMutationResponse::SavedUnverified { .. }
    ));
    let response = CredentialMutationResponse::SavedUnverified {
        warning: "credential-sentinel".to_string(),
    };
    assert!(!format!("{response:?}").contains("credential-sentinel"));
}

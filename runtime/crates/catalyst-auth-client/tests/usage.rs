use std::sync::Arc;

use catalyst_auth_client::{CatalystAuthClient, ProductSessionStore};
use catalyst_auth_protocol::{ClientPlatform, ModelUsageEvent};
use chrono::Utc;
use codex_keyring_store::tests::MockKeyringStore;
use secrecy::SecretString;

#[path = "../test-support/node_fixture.rs"]
mod node_fixture;
use node_fixture::NodeFixture;

#[tokio::test]
async fn authenticated_client_submits_a_strict_usage_batch_without_identity_fields() {
    let node = NodeFixture::start();
    let client = CatalystAuthClient::new(
        node.base_url(),
        NodeFixture::client(),
        ProductSessionStore::new(Arc::new(MockKeyringStore::default())),
    )
    .unwrap();
    client
        .login(
            "old@example.com",
            SecretString::from("old-password"),
            "USAGE-DEVICE",
        )
        .await
        .unwrap();
    let event_id = "018f3f3e-7b2d-7d31-8fa1-f4a9cfb7e331".to_string();
    let response = client
        .submit_usage_events(vec![ModelUsageEvent {
            schema_version: 3,
            event_id: event_id.clone(),
            occurred_at: Utc::now().to_rfc3339(),
            installation_id: "018f3f3e-7b2d-7d31-8fa1-f4a9cfb7e332".into(),
            client_platform: ClientPlatform::WindowsX64,
            desktop_version: "1.8.0".into(),
            provider_id: "deepseek".into(),
            requested_model_id: "deepseek-chat".into(),
            effective_model_id: "deepseek-reasoner".into(),
            input_tokens: 100,
            cached_input_tokens: 40,
            uncached_input_tokens: 60,
            output_tokens: 30,
            reasoning_output_tokens: 10,
            call_count: Some(2),
            max_call_input_tokens: Some(90),
            max_active_context_tokens: Some(110),
            cache_reset_count: Some(0),
            max_call_gap_ms: Some(42),
            cache_detail_available: Some(true),
            reasoning_detail_available: Some(true),
        }])
        .await
        .unwrap();
    assert_eq!(response.accepted, [event_id]);
    assert!(response.duplicate.is_empty());
    assert!(response.rejected.is_empty());
}

use std::sync::{Arc, Mutex};

use catalyst_app_server::{
    CatalystRpcHandler, UsageRpcHandler, UsageSubmissionApi, UsageSubmissionFuture,
};
use catalyst_app_server_protocol::{CATALYST_METHODS, USAGE_EVENTS_SUBMIT_METHOD};
use catalyst_auth_client::ClientError;
use catalyst_auth_protocol::{
    AuthErrorCode, ModelUsageEvent, UsageEventRejection, UsageEventsBatchResponse,
};
use codex_app_server::{AppServerRpcContext, AppServerRpcTransportContext};
use serde_json::{Value, json};

#[derive(Debug)]
struct FakeUsageApi {
    result: Mutex<Option<Result<UsageEventsBatchResponse, ClientError>>>,
    submissions: Mutex<Vec<Vec<ModelUsageEvent>>>,
}

impl FakeUsageApi {
    fn returning(result: Result<UsageEventsBatchResponse, ClientError>) -> Arc<Self> {
        Arc::new(Self {
            result: Mutex::new(Some(result)),
            submissions: Mutex::new(Vec::new()),
        })
    }
}

impl UsageSubmissionApi for FakeUsageApi {
    fn submit_usage_events(&self, events: Vec<ModelUsageEvent>) -> UsageSubmissionFuture<'_> {
        self.submissions.lock().unwrap().push(events);
        Box::pin(async move { self.result.lock().unwrap().take().unwrap() })
    }
}

fn event(index: usize) -> Value {
    json!({
        "schemaVersion": 1,
        "eventId": format!("00000000-0000-4000-8000-{index:012x}"),
        "occurredAt": chrono::Utc::now().to_rfc3339(),
        "installationId": "11111111-1111-4111-8111-111111111111",
        "clientPlatform": "windows-x64",
        "desktopVersion": "0.1.4",
        "providerId": "deepseek",
        "requestedModelId": "deepseek-chat",
        "effectiveModelId": "deepseek-chat",
        "inputTokens": 120,
        "cachedInputTokens": 20,
        "uncachedInputTokens": 100,
        "outputTokens": 40,
        "reasoningOutputTokens": 5
    })
}

fn event_v3(index: usize) -> Value {
    let mut value = event(index);
    let object = value.as_object_mut().unwrap();
    object.insert("schemaVersion".into(), json!(3));
    object.insert("callCount".into(), json!(2));
    object.insert("maxCallInputTokens".into(), json!(100));
    object.insert("maxActiveContextTokens".into(), json!(140));
    object.insert("cacheResetCount".into(), json!(0));
    object.insert("maxCallGapMs".into(), json!(42));
    object.insert("cacheDetailAvailable".into(), json!(true));
    object.insert("reasoningDetailAvailable".into(), json!(false));
    value
}

fn context() -> AppServerRpcContext {
    AppServerRpcContext::new(AppServerRpcTransportContext::Stdio)
}

async fn submit(
    api: Arc<FakeUsageApi>,
    params: Value,
) -> Result<Value, codex_app_server_protocol::JSONRPCErrorError> {
    let api: Arc<dyn UsageSubmissionApi> = api;
    UsageRpcHandler::new(api)
        .handle(&context(), USAGE_EVENTS_SUBMIT_METHOD, Some(params))
        .await
}

fn error_code(error: &codex_app_server_protocol::JSONRPCErrorError) -> &str {
    error.data.as_ref().unwrap()["code"].as_str().unwrap()
}

#[test]
fn usage_submit_method_is_fixed_in_the_protocol_manifest() {
    assert_eq!(USAGE_EVENTS_SUBMIT_METHOD, "catalyst/usage/events/submit");
    assert!(CATALYST_METHODS.contains(&USAGE_EVENTS_SUBMIT_METHOD));
}

// RPC owns camelCase decoding, complete typed mapping and local rejection before
// remote I/O. Auth's usage_contract owns the snake_case wire and count matrix.
#[tokio::test]
async fn valid_batches_are_forwarded_as_typed_events() {
    let receipt = UsageEventsBatchResponse {
        accepted: vec!["00000000-0000-4000-8000-000000000001".into()],
        duplicate: vec!["00000000-0000-4000-8000-000000000002".into()],
        rejected: vec![UsageEventRejection {
            event_id: "00000000-0000-4000-8000-000000000003".into(),
            code: "event_too_old".into(),
        }],
    };
    let api = FakeUsageApi::returning(Ok(receipt.clone()));
    let events = vec![event_v3(1), event(2), event(3)];
    let expected: Vec<ModelUsageEvent> = events
        .iter()
        .map(|value| ModelUsageEvent {
            schema_version: value["schemaVersion"].as_u64().unwrap() as u16,
            event_id: value["eventId"].as_str().unwrap().into(),
            occurred_at: value["occurredAt"].as_str().unwrap().into(),
            installation_id: "11111111-1111-4111-8111-111111111111".into(),
            client_platform: catalyst_auth_protocol::ClientPlatform::WindowsX64,
            desktop_version: "0.1.4".into(),
            provider_id: "deepseek".into(),
            requested_model_id: "deepseek-chat".into(),
            effective_model_id: "deepseek-chat".into(),
            input_tokens: 120,
            cached_input_tokens: 20,
            uncached_input_tokens: 100,
            output_tokens: 40,
            reasoning_output_tokens: 5,
            call_count: value["callCount"].as_u64(),
            max_call_input_tokens: value["maxCallInputTokens"].as_u64(),
            max_active_context_tokens: value["maxActiveContextTokens"].as_u64(),
            cache_reset_count: value["cacheResetCount"].as_u64(),
            max_call_gap_ms: value["maxCallGapMs"].as_u64(),
            cache_detail_available: value["cacheDetailAvailable"].as_bool(),
            reasoning_detail_available: value["reasoningDetailAvailable"].as_bool(),
        })
        .collect();

    let response = submit(api.clone(), json!({"events": events}))
        .await
        .unwrap();

    assert_eq!(
        response,
        json!({
            "accepted": receipt.accepted,
            "duplicate": receipt.duplicate,
            "rejected": [{
                "eventId": "00000000-0000-4000-8000-000000000003",
                "code": "event_too_old"
            }]
        })
    );
    let submissions = api.submissions.lock().unwrap();
    assert_eq!(*submissions, vec![expected]);
}

#[tokio::test]
async fn invalid_counts_unknown_fields_and_oversized_payloads_fail_locally() {
    let mut unknown_field = event(1);
    unknown_field["unexpected"] = json!(true);
    for params in [
        json!({"events": []}),
        json!({"events": [unknown_field]}),
        json!({"events": [event(1)], "padding": "x".repeat(256 * 1024)}),
    ] {
        let api = FakeUsageApi::returning(Ok(UsageEventsBatchResponse {
            accepted: Vec::new(),
            duplicate: Vec::new(),
            rejected: Vec::new(),
        }));
        let error = submit(api.clone(), params).await.unwrap_err();
        assert_eq!(error_code(&error), "usage_batch_invalid");
        assert!(api.submissions.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn session_and_remote_failures_map_to_stable_sanitized_codes() {
    for (remote, expected) in [
        (AuthErrorCode::AuthRequired, "auth_required"),
        (AuthErrorCode::DeviceRevoked, "auth_required"),
        (AuthErrorCode::InvalidRequest, "usage_batch_invalid"),
        (
            AuthErrorCode::AuthServerUnavailable,
            "usage_service_unavailable",
        ),
    ] {
        let api = FakeUsageApi::returning(Err(ClientError::new(remote, "downstream-secret")));
        let error = submit(api, json!({"events": [event(1)]}))
            .await
            .unwrap_err();
        assert_eq!(error_code(&error), expected);
        assert!(!format!("{error:?}").contains("downstream-secret"));
    }
}

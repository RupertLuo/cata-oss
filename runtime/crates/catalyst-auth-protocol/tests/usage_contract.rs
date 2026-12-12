use catalyst_auth_protocol::{ClientPlatform, ModelUsageEvent, UsageEventsBatchRequest};
use chrono::{Duration, Utc};

fn event() -> ModelUsageEvent {
    ModelUsageEvent {
        schema_version: 1,
        event_id: "018f3f3e-7b2d-7d31-8fa1-f4a9cfb7e331".into(),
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
        call_count: None,
        max_call_input_tokens: None,
        max_active_context_tokens: None,
        cache_reset_count: None,
        max_call_gap_ms: None,
        cache_detail_available: None,
        reasoning_detail_available: None,
    }
}

fn event_v2() -> ModelUsageEvent {
    ModelUsageEvent {
        schema_version: 2,
        call_count: Some(2),
        max_call_input_tokens: Some(90),
        max_active_context_tokens: Some(110),
        cache_reset_count: Some(0),
        max_call_gap_ms: Some(42),
        ..event()
    }
}

fn event_v3() -> ModelUsageEvent {
    ModelUsageEvent {
        schema_version: 3,
        cache_detail_available: Some(true),
        reasoning_detail_available: Some(false),
        ..event_v2()
    }
}

#[test]
fn strict_usage_contract_rejects_unknown_fields_and_invalid_counts() {
    let mut value = serde_json::to_value(event()).unwrap();
    value
        .as_object_mut()
        .unwrap()
        .insert("prompt".into(), "secret".into());
    assert!(serde_json::from_value::<ModelUsageEvent>(value).is_err());
    let negative = serde_json::to_string(&event())
        .unwrap()
        .replace("\"input_tokens\":100", "\"input_tokens\":-1");
    assert!(serde_json::from_str::<ModelUsageEvent>(&negative).is_err());

    let mut invalid = event();
    invalid.cached_input_tokens = 101;
    assert!(invalid.validate(Utc::now()).is_err());
    invalid = event();
    invalid.uncached_input_tokens = 59;
    assert!(invalid.validate(Utc::now()).is_err());
}

#[test]
fn usage_contract_accepts_exact_versions_and_rejects_cross_version_shapes() {
    assert!(event().validate(Utc::now()).is_ok());
    assert!(event_v2().validate(Utc::now()).is_ok());
    assert!(event_v3().validate(Utc::now()).is_ok());

    let mut invalid = event_v2();
    invalid.cache_detail_available = Some(true);
    assert!(invalid.validate(Utc::now()).is_err());
    invalid = event_v3();
    invalid.call_count = None;
    assert!(invalid.validate(Utc::now()).is_err());

    let json = serde_json::to_string(&event())
        .unwrap()
        .replace("windows-x64", "linux-x64");
    assert!(serde_json::from_str::<ModelUsageEvent>(&json).is_err());

    invalid = event();
    invalid.occurred_at = (Utc::now() + Duration::minutes(6)).to_rfc3339();
    assert!(invalid.validate(Utc::now()).is_err());
    invalid.occurred_at = (Utc::now() - Duration::days(31)).to_rfc3339();
    assert!(invalid.validate(Utc::now()).is_err());
}

#[test]
fn batches_reject_duplicate_event_ids() {
    assert!(
        UsageEventsBatchRequest {
            events: vec![event_v3(), event_v3()]
        }
        .validate(Utc::now())
        .is_err()
    );
}

#[test]
fn batches_are_bounded_and_serialization_contains_no_identity_or_content_fields() {
    assert!(
        UsageEventsBatchRequest { events: vec![] }
            .validate(Utc::now())
            .is_err()
    );
    assert!(
        UsageEventsBatchRequest {
            events: vec![event(); 101]
        }
        .validate(Utc::now())
        .is_err()
    );
    let batch = UsageEventsBatchRequest {
        events: vec![event()],
    };
    batch.validate(Utc::now()).unwrap();
    let json = serde_json::to_string(&batch).unwrap();
    for forbidden in [
        "prompt",
        "content",
        "path",
        "thread",
        "turn",
        "user_id",
        "group_id",
        "session",
        "credential",
    ] {
        assert!(
            !json.to_lowercase().contains(forbidden),
            "found forbidden field {forbidden}"
        );
    }
}

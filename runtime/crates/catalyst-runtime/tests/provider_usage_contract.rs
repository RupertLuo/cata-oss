use catalyst_runtime::anthropic::response::usage_details_availability;
use catalyst_runtime::anthropic::types::AnthropicResponse;
use serde_json::Value;

#[derive(Debug, Eq, PartialEq)]
struct UsageContract {
    input_tokens: u64,
    output_tokens: u64,
    cached_tokens: u64,
    reasoning_tokens: u64,
    cache_available: bool,
    reasoning_available: bool,
}

#[test]
fn responses_native_providers_preserve_cache_and_reasoning_presence() {
    for fixture in [
        include_str!("fixtures/usage/qwen-response-completed.json"),
        include_str!("fixtures/usage/openai-response-completed.json"),
    ] {
        let root: Value = serde_json::from_str(fixture).unwrap();
        let usage = &root["response"]["usage"];
        assert_eq!(
            responses_contract(usage),
            UsageContract {
                input_tokens: 2_095,
                output_tokens: 503,
                cached_tokens: 1_536,
                reasoning_tokens: 311,
                cache_available: true,
                reasoning_available: true,
            }
        );
    }
}

#[test]
fn anthropic_adapter_does_not_invent_missing_usage_details() {
    let response: AnthropicResponse =
        serde_json::from_str(include_str!("fixtures/usage/anthropic-message.json")).unwrap();
    let availability = usage_details_availability(&response.usage);
    assert_eq!(response.usage.input_tokens, 2_095);
    assert_eq!(response.usage.output_tokens, 503);
    assert_eq!(response.usage.cache_creation_input_tokens, None);
    assert_eq!(response.usage.cache_read_input_tokens, None);
    assert!(!availability.cache);
    assert!(!availability.reasoning);
}

fn responses_contract(usage: &Value) -> UsageContract {
    let cached = usage
        .get("input_tokens_details")
        .and_then(|details| details.get("cached_tokens"));
    let reasoning = usage
        .get("output_tokens_details")
        .and_then(|details| details.get("reasoning_tokens"));
    UsageContract {
        input_tokens: usage["input_tokens"].as_u64().unwrap(),
        output_tokens: usage["output_tokens"].as_u64().unwrap(),
        cached_tokens: cached.and_then(Value::as_u64).unwrap_or(0),
        reasoning_tokens: reasoning.and_then(Value::as_u64).unwrap_or(0),
        cache_available: cached.is_some(),
        reasoning_available: reasoning.is_some(),
    }
}

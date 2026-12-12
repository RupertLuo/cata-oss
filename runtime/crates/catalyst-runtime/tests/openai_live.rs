use catalyst_runtime::direct_responses::DirectResponsesPolicy;
use catalyst_runtime::direct_responses::DirectResponsesRequest;
use catalyst_runtime::direct_responses::DirectResponsesStreamContext;
use catalyst_runtime::openai;
use catalyst_runtime::openai::policy::OpenAiPolicy;
use catalyst_runtime::prompts::CATALYST_BASE_INSTRUCTIONS;
use codex_api::HttpTransportHandle;
use codex_api::ReqwestTransport;
use codex_client::HttpTransport;
use codex_client::Request;
use codex_utils_sensitive_string::SensitiveString;
use futures::TryStreamExt;
use http::Method;
use serde_json::Value;
use serde_json::json;

/// Exercises the real product path — registry route, policy preparation, upstream transport and the
/// forwarded SSE stream — against the endpoint the managed credential is issued for.
#[tokio::test]
#[ignore = "requires an explicitly authorized live OpenAI credential"]
async fn openai_streams_reasoning_and_a_function_call_over_the_direct_policy() {
    let key = std::env::var("CATALYST_OPENAI_API_KEY")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .expect("set CATALYST_OPENAI_API_KEY before running the ignored live test");
    let catalog = catalyst_runtime::catalog::parse_provider_catalog_toml(
        include_str!("../../../example.toml"),
        CATALYST_BASE_INSTRUCTIONS,
    )
    .unwrap();
    let provider = catalog
        .providers
        .iter()
        .find(|definition| definition.provider.id.as_str() == "openai")
        .unwrap()
        .provider
        .clone();
    let model = catalog
        .providers
        .iter()
        .flat_map(|definition| definition.models.iter())
        .find(|model| model.id.as_str() == "openai/gpt-5.6-terra")
        .unwrap()
        .clone();
    let endpoint = catalog
        .providers
        .iter()
        .find(|definition| definition.provider.id.as_str() == "openai")
        .and_then(|definition| definition.endpoint.clone())
        .unwrap();

    let codex_request = Request::new(
        Method::POST,
        "https://catalyst.local.invalid/v1/responses".to_string(),
    )
    .with_json(&json!({
        "model": "openai/gpt-5.6-terra",
        "instructions": "You are a coding agent. Use the shell tool when asked to run a command.",
        "input": [{
            "type": "message",
            "role": "user",
            "content": [{"type": "input_text", "text": "Run `ls` in the workspace. Use the tool."}]
        }],
        "stream": true,
        "store": false,
        "include": ["reasoning.encrypted_content"],
        "parallel_tool_calls": false,
        "tool_choice": "auto",
        "reasoning": {"effort": "medium"},
        "tools": [{
            "type": "function",
            "name": "shell",
            "description": "Run a shell command",
            "parameters": {
                "type": "object",
                "properties": {"command": {"type": "array", "items": {"type": "string"}}},
                "required": ["command"],
                "additionalProperties": false
            }
        }]
    }));

    let policy = OpenAiPolicy::new(endpoint);
    let prepared = policy
        .prepare(DirectResponsesRequest {
            model,
            provider,
            credential: SensitiveString::new(key),
            codex_request,
        })
        .expect("the routed request should prepare");
    assert!(prepared.request.url.ends_with("/responses"));

    // The provider's own client, not the shared one: it is what production sends this request over,
    // and it is the piece that decides whether an ambient proxy is used.
    let upstream =
        HttpTransportHandle::from_transport(ReqwestTransport::new(openai::build_http_client()));
    let response = upstream
        .stream(prepared.request)
        .await
        .map_err(|error| policy.map_error(error))
        .expect("authorized OpenAI stream should start");
    let guarded = policy
        .guard_stream(response, DirectResponsesStreamContext::default())
        .await
        .expect("the stream is forwarded verbatim");

    let body = guarded
        .bytes
        .try_fold(Vec::new(), |mut collected, chunk| async move {
            collected.extend_from_slice(&chunk);
            Ok(collected)
        })
        .await
        .expect("the stream should complete");
    let body = String::from_utf8(body).expect("SSE payload is UTF-8");
    let events = body
        .lines()
        .filter_map(|line| line.strip_prefix("data: "))
        .filter(|data| *data != "[DONE]")
        .map(|data| serde_json::from_str::<Value>(data).expect("SSE data is JSON"))
        .collect::<Vec<_>>();

    let completed = events
        .iter()
        .find(|event| event["type"] == "response.completed")
        .expect("the response completes");
    // The upstream model ID is what actually reaches the provider; the product ID never leaks.
    assert_eq!(completed["response"]["model"], "gpt-5.6-terra");

    let items = events
        .iter()
        .filter(|event| event["type"] == "response.output_item.done")
        .map(|event| &event["item"])
        .collect::<Vec<_>>();
    assert!(
        items
            .iter()
            .any(|item| item["type"] == "function_call" && item["name"] == "shell"),
        "the model should call the declared function tool"
    );
    // Whether a reasoning item is emitted at all is the model's call, so this asserts the shape
    // rather than the presence: when one does arrive it must still carry the encrypted payload
    // Codex replays on the following turn.
    assert!(
        items
            .iter()
            .filter(|item| item["type"] == "reasoning")
            .all(|item| item["encrypted_content"].is_string()),
        "forwarded reasoning must keep its encrypted content"
    );
}

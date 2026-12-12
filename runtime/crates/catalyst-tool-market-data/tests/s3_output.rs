use std::sync::Arc;

use catalyst_credentials::managed_credentials::ManagedCredentialCache;
use catalyst_tool_market_data::MarketDataTool;
use codex_tools::{
    ConversationHistory, NoopTurnItemEmitter, ToolCall, ToolExecutor, ToolName, ToolPayload,
};
use serde_json::{Value, json};

#[tokio::test]
async fn local_errors_reach_function_call_output_unchanged() {
    // Empty in-memory credentials: every case exits before any HTTP request.
    let tool = MarketDataTool::with_endpoint(
        Arc::new(ManagedCredentialCache::default()),
        "http://127.0.0.1:1/",
    )
    .unwrap();
    let cases = [
        (
            "{",
            "The market-data tool input is invalid. Check the tool input schema and correct the arguments before retrying; do not repeat the same input unchanged.",
        ),
        (
            r#"{"dataset":"daily","params":[]}"#,
            "The market-data tool input is invalid. Check the tool input schema and correct the arguments before retrying; do not repeat the same input unchanged.",
        ),
        (
            r#"{"dataset":"s3_unregistered","params":{}}"#,
            "The requested market-data dataset is not registered. Use a registered dataset before retrying; do not repeat the same dataset unchanged.",
        ),
        (
            r#"{"dataset":"daily","params":{}}"#,
            "The managed Tushare credential is unavailable. Ask the user to sign in again before retrying. Do not retry automatically while the credential remains unavailable.",
        ),
    ];
    for (arguments, message) in cases {
        let payload = ToolPayload::Function {
            arguments: arguments.to_owned(),
        };
        let call = ToolCall {
            turn_id: "s3-offline".to_owned(),
            call_id: "s3-call".to_owned(),
            tool_name: ToolName::namespaced("market_data", "query"),
            model: "s3-no-model".to_owned(),
            codex_turn_metadata: None,
            truncation_policy: serde_json::from_value(json!({"mode":"bytes","limit":16384}))
                .unwrap(),
            source: codex_tools::ToolCallSource::Direct,
            conversation_history: ConversationHistory::default(),
            turn_item_emitter: Arc::new(NoopTurnItemEmitter),
            environments: Vec::new(),
            payload: payload.clone(),
        };
        let output = tool
            .handle(call)
            .await
            .expect("local errors are structured output");
        assert!(!output.success_for_logging());
        let wire = serde_json::to_value(output.to_response_item("s3-call", &payload)).unwrap();
        let expected = json!({"ok":false,"next_action":"retry","error":message});
        assert_eq!(
            wire,
            json!({
                "type":"function_call_output", "call_id":"s3-call", "output":expected.to_string()
            })
        );
        let body: Value = serde_json::from_str(wire["output"].as_str().unwrap()).unwrap();
        assert_eq!(body, expected);
        println!("case={arguments} output={body}");
    }
}

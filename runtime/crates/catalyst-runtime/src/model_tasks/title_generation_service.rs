//! Best-effort title generation using the catalog-selected model.
//! Native callback adaptation is separate; failed calls or missing terminal usage produce no title.
use super::background_usage::{BackgroundUsageDraft, BackgroundUsageRecorder, usage_draft};
use super::responses_gateway::BackgroundModelGateway;

pub(super) struct TitleInput {
    pub first_user_message: String,
    pub first_assistant_message: Option<String>,
}

use std::sync::Arc;
use std::time::Duration;

use codex_client::HttpTransportHandle;
use serde_json::Value;
use serde_json::json;

/// System instruction that asks for a concise, punctuation-free Chinese title.
const TITLE_SYSTEM_PROMPT: &str =
    "用不超过12个字，为这段对话生成一个简洁的中文标题，只输出标题本身，不要标点结尾。";

/// Upper bound on the characters forwarded from each side of the exchange.
const MAX_EXCERPT_CHARS: usize = 800;

/// How long to wait for the summarizer before giving up on the title.
const TITLE_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Generates thread titles with the catalog-selected model through the shared transport.
#[derive(Clone)]
pub struct CatalystTitleGenerator {
    gateway: BackgroundModelGateway,
    model: String,
    usage: Option<Arc<dyn BackgroundUsageRecorder>>,
}

impl std::fmt::Debug for CatalystTitleGenerator {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("CatalystTitleGenerator")
            .finish_non_exhaustive()
    }
}

impl CatalystTitleGenerator {
    pub fn new(transport: HttpTransportHandle, model: impl Into<String>) -> Self {
        Self {
            gateway: BackgroundModelGateway::new(transport),
            model: model.into(),
            usage: None,
        }
    }

    pub fn with_usage_recorder(
        transport: HttpTransportHandle,
        model: impl Into<String>,
        usage: Arc<dyn BackgroundUsageRecorder>,
    ) -> Self {
        Self {
            gateway: BackgroundModelGateway::new(transport),
            model: model.into(),
            usage: Some(usage),
        }
    }

    pub(super) async fn generate(&self, request: TitleInput) -> Option<String> {
        let user_content = build_user_content(&request);
        if user_content.trim().is_empty() {
            return None;
        }
        // No `reasoning` field => DeepSeek omits thinking (policy maps the
        // absent effort to `ReasoningConfig::omitted`). Non-streaming request.
        let body = json!({
            "model": self.model,
            "instructions": TITLE_SYSTEM_PROMPT,
            "input": [{
                "type": "message",
                "role": "user",
                "content": [{ "type": "input_text", "text": user_content }],
            }],
            "tools": [],
            "tool_choice": "auto",
            "parallel_tool_calls": false,
            "store": false,
            "stream": false,
        });
        let response = self
            .gateway
            .execute(body, TITLE_REQUEST_TIMEOUT)
            .await
            .ok()?;
        let generated = extract_title_and_usage(&response, &self.model)?;
        if let Some(usage) = &self.usage
            && usage.record(generated.usage).is_err()
        {
            tracing::warn!(code = "background_usage_enqueue_failed");
        }
        Some(generated.title)
    }
}

/// Builds the model-visible summary of the opening exchange.
fn build_user_content(request: &TitleInput) -> String {
    let mut content = String::new();
    content.push_str("用户：");
    content.push_str(&truncate_chars(
        request.first_user_message.trim(),
        MAX_EXCERPT_CHARS,
    ));
    if let Some(assistant) = request
        .first_assistant_message
        .as_deref()
        .map(str::trim)
        .filter(|assistant| !assistant.is_empty())
    {
        content.push_str("\n助手：");
        content.push_str(&truncate_chars(assistant, MAX_EXCERPT_CHARS));
    }
    content
}

fn truncate_chars(value: &str, max_chars: usize) -> String {
    if value.chars().count() <= max_chars {
        return value.to_string();
    }
    value.chars().take(max_chars).collect()
}

/// Extracts the first assistant message text from the synthetic Responses SSE
/// body produced by the adapter's non-streaming path.
#[cfg(test)]
fn extract_first_message_text(body: &[u8]) -> Option<String> {
    extract_title_and_usage(body, "test/title-model").map(|generated| generated.title)
}

#[derive(Debug)]
struct GeneratedTitle {
    title: String,
    usage: BackgroundUsageDraft,
}

fn extract_title_and_usage(body: &[u8], model: &str) -> Option<GeneratedTitle> {
    if let Ok(response) = serde_json::from_slice::<Value>(body) {
        let title = response
            .get("output")?
            .as_array()?
            .iter()
            .find_map(extract_message_text)?;
        return Some(GeneratedTitle {
            title,
            usage: usage_draft(&response, model)?,
        });
    }
    let text = std::str::from_utf8(body).ok()?;
    let mut title = None;
    let mut terminal_usage = None;
    for line in text.lines() {
        let Some(data) = line.strip_prefix("data:") else {
            continue;
        };
        let Ok(event) = serde_json::from_str::<Value>(data.trim()) else {
            continue;
        };
        if event.get("type").and_then(Value::as_str) == Some("response.completed") {
            terminal_usage = event
                .get("response")
                .and_then(|response| usage_draft(response, model));
            continue;
        }
        if event.get("type").and_then(Value::as_str) != Some("response.output_item.done") {
            continue;
        }
        let Some(item) = event.get("item") else {
            continue;
        };
        if let Some(collected) = extract_message_text(item) {
            title.get_or_insert(collected);
        }
    }
    Some(GeneratedTitle {
        title: title?,
        usage: terminal_usage?,
    })
}

fn extract_message_text(item: &Value) -> Option<String> {
    if item.get("type").and_then(Value::as_str) != Some("message") {
        return None;
    }
    let content = item.get("content").and_then(Value::as_array)?;
    let mut collected = String::new();
    for part in content {
        if part.get("type").and_then(Value::as_str) == Some("output_text")
            && let Some(part_text) = part.get("text").and_then(Value::as_str)
        {
            collected.push_str(part_text);
        }
    }
    (!collected.trim().is_empty()).then_some(collected)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_user_content_with_optional_assistant() {
        let content = build_user_content(&TitleInput {
            first_user_message: "帮我分析这家公司".to_string(),
            first_assistant_message: Some("好的，我来分析".to_string()),
        });
        assert!(content.contains("用户：帮我分析这家公司"));
        assert!(content.contains("助手：好的，我来分析"));
    }

    #[test]
    fn extracts_first_message_text_from_synthetic_sse() {
        let body = concat!(
            "data: {\"type\":\"response.created\",\"response\":{}}\n",
            "data: {\"type\":\"response.output_item.done\",\"item\":{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"公司财务分析\"}]}}\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":120,\"output_tokens\":8}}}\n",
        );
        assert_eq!(
            extract_first_message_text(body.as_bytes()).as_deref(),
            Some("公司财务分析")
        );
    }

    #[test]
    fn extracts_title_and_usage_from_native_non_streaming_response() {
        let body = r#"{
            "id":"resp_title",
            "object":"response",
            "status":"completed",
            "output":[{
                "id":"msg_title",
                "type":"message",
                "role":"assistant",
                "content":[{
                    "type":"output_text",
                    "text":"公司财务分析",
                    "annotations":[]
                }]
            }],
            "usage":{
                "input_tokens":120,
                "input_tokens_details":{"cached_tokens":0},
                "output_tokens":8,
                "output_tokens_details":{"reasoning_tokens":0},
                "total_tokens":128
            }
        }"#;

        let generated = extract_title_and_usage(body.as_bytes(), "arbitrary/title-model").unwrap();

        assert_eq!(generated.title, "公司财务分析");
        assert_eq!(generated.usage.provider_id, "arbitrary");
        assert_eq!(generated.usage.requested_model_id, "arbitrary/title-model");
        assert_eq!(generated.usage.effective_model_id, "arbitrary/title-model");
        assert_eq!(generated.usage.input_tokens, 120);
        assert_eq!(generated.usage.output_tokens, 8);
    }

    #[test]
    fn missing_message_returns_none() {
        let body = "data: {\"type\":\"response.completed\",\"response\":{}}\n";
        assert_eq!(extract_first_message_text(body.as_bytes()), None);
    }

    #[test]
    fn extracts_terminal_usage_without_inventing_cache_or_reasoning() {
        let body = concat!(
            "data: {\"type\":\"response.output_item.done\",\"item\":{\"type\":\"message\",\"content\":[{\"type\":\"output_text\",\"text\":\"新的标题\"}]}}\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":120,\"input_tokens_details\":{\"cached_tokens\":0},\"output_tokens\":8,\"output_tokens_details\":{\"reasoning_tokens\":0}}}}\n",
        );
        let generated = extract_title_and_usage(body.as_bytes(), "arbitrary/title-model").unwrap();
        assert_eq!(generated.title, "新的标题");
        assert_eq!(generated.usage.input_tokens, 120);
        assert_eq!(generated.usage.output_tokens, 8);
        assert_eq!(generated.usage.cached_input_tokens, 0);
        assert!(!generated.usage.cache_detail_available);
        assert!(!generated.usage.reasoning_detail_available);
    }
}

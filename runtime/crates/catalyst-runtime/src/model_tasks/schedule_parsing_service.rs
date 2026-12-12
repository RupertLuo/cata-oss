//! One-shot structured schedule extraction for the desktop todo surface.

use std::sync::Arc;
use std::time::Duration;

use super::schedule_types::{
    ScheduleExistingItem, ScheduleItem, ScheduleParseRequest, ScheduleParseResult, SchedulePriority,
};
use chrono::DateTime;
use codex_client::HttpTransportHandle;
use serde_json::{Value, json};
use thiserror::Error;

use super::background_usage::{BackgroundUsageRecorder, usage_draft};
use super::responses_gateway::BackgroundModelGateway;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(45);
const MAX_TEXT_CHARS: usize = 16_000;
const MAX_IMAGE_DATA_URL_BYTES: usize = 10 * 1024 * 1024;
const MAX_ITEMS: usize = 50;
const MAX_EXISTING_ITEMS: usize = 100;
const MAX_EXISTING_ID_BYTES: usize = 128;

const SYSTEM_PROMPT: &str = r#"你是 Catalyst 待办日程解析器。把用户文字和可选截图中的明确任务、会议、提醒或截止日期提取为结构化日程。
相对日期必须依据用户提供的当前时间和时区解析。不得猜测截图或文字中没有的事件；既没有日期也没有时间的任务保留 startAt/endAt 为 null，可将明确截止时间写入 dueAt。
只有日期、没有具体钟点的事项是全天事项：allDay 为 true，startAt 为该日当地 00:00。
所有时间字段使用带时区偏移的 RFC3339；全天事项从当地 00:00 开始。标题简洁，notes 只保留事项本身的必要上下文，不得记录提出时间、解析过程或原话缺少了什么。"#;

const UPDATE_PROMPT: &str = r#"
用户输入附带编号的已有任务。用户要求修改、改期或补充其中某项时，返回该项修改后的完整内容，并把 targetIndex 设为它的编号；用户没有提到的字段按已有任务原样返回，notes 没有新增内容时为 null。只改开始时间而已有任务有 endAt 时，endAt 按原时长顺延，不得早于 startAt。
新事项的 targetIndex 为 null。同一编号最多出现一次；不得因为标题相似就修改用户没有要求修改的任务。"#;

#[derive(Clone)]
pub struct CatalystScheduleParser {
    gateway: BackgroundModelGateway,
    text_model: String,
    vision_model: String,
    usage: Option<Arc<dyn BackgroundUsageRecorder>>,
}

impl std::fmt::Debug for CatalystScheduleParser {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("CatalystScheduleParser")
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum ScheduleParseError {
    #[error("invalid schedule input")]
    InvalidInput,
    #[error("schedule model unavailable")]
    Unavailable,
    #[error("invalid schedule model response")]
    InvalidResponse,
}

impl CatalystScheduleParser {
    pub fn with_usage_recorder(
        transport: HttpTransportHandle,
        text_model: impl Into<String>,
        vision_model: impl Into<String>,
        usage: Arc<dyn BackgroundUsageRecorder>,
    ) -> Self {
        Self {
            gateway: BackgroundModelGateway::new(transport),
            text_model: text_model.into(),
            vision_model: vision_model.into(),
            usage: Some(usage),
        }
    }

    pub async fn parse_schedule(
        &self,
        params: ScheduleParseRequest,
    ) -> Result<ScheduleParseResult, ScheduleParseError> {
        validate_params(&params)?;
        let model = if params.image_data_url.is_some() {
            &self.vision_model
        } else {
            &self.text_model
        };
        let existing = params.existing_items.unwrap_or_default();
        let mut text = format!(
            "当前时间：{}\n时区：{}\n用户需求：{}",
            params.now,
            params.timezone,
            params.text.trim()
        );
        if !existing.is_empty() {
            text.push_str("\n已有任务：");
            for (index, item) in existing.iter().enumerate() {
                text.push_str(&existing_item_line(index + 1, item));
            }
        }
        let mut content = vec![json!({
            "type": "input_text",
            "text": text,
        })];
        if let Some(image_data_url) = params.image_data_url {
            content.push(json!({
                "type": "input_image",
                "image_url": image_data_url,
            }));
        }
        let body = json!({
            "model": model,
            "instructions": if existing.is_empty() {
                SYSTEM_PROMPT.to_string()
            } else {
                format!("{SYSTEM_PROMPT}{UPDATE_PROMPT}")
            },
            "input": [{
                "type": "message",
                "role": "user",
                "content": content,
            }],
            "text": {
                "format": {
                    "type": "json_schema",
                    "name": "schedule_items",
                    "strict": true,
                    "schema": schedule_schema(!existing.is_empty()),
                }
            },
            "tools": [],
            "tool_choice": "auto",
            "parallel_tool_calls": false,
            "store": false,
            "stream": false,
        });
        let response = self
            .gateway
            .execute(body, REQUEST_TIMEOUT)
            .await
            .map_err(|_| ScheduleParseError::Unavailable)?;
        let (text, usage_root) = extract_text_and_usage(&response)?;
        let parsed = decode_schedule_response(&text, &existing)?;
        validate_response(&parsed)?;
        if let Some(usage) = &self.usage
            && let Some(draft) = usage_root
                .as_ref()
                .and_then(|root| usage_draft(root, model))
            && usage.record(draft).is_err()
        {
            tracing::warn!(code = "background_usage_enqueue_failed");
        }
        Ok(parsed)
    }
}

fn existing_item_line(number: usize, item: &ScheduleExistingItem) -> String {
    let time = |value: &Option<String>| value.clone().unwrap_or_else(|| "null".to_string());
    format!(
        "\n{number}. {}｜startAt {}｜endAt {}｜dueAt {}｜allDay {}｜priority {}",
        // One item per line: a title must not be able to start another numbered line.
        single_line_title(&item.title),
        time(&item.start_at),
        time(&item.end_at),
        time(&item.due_at),
        item.all_day,
        match item.priority {
            SchedulePriority::Low => "low",
            SchedulePriority::Medium => "medium",
            SchedulePriority::High => "high",
        }
    )
}

fn single_line_title(title: &str) -> String {
    title
        .chars()
        .map(|character| {
            if character.is_control() || matches!(character, '\u{2028}' | '\u{2029}') {
                ' '
            } else {
                character
            }
        })
        .collect()
}

/// The create-only schema stays byte-identical; targetIndex exists only when there is something to target.
fn schedule_schema(has_existing_items: bool) -> Value {
    let mut schema = json!({
        "type": "object",
        "additionalProperties": false,
        "properties": {
            "items": {
                "type": "array",
                "maxItems": MAX_ITEMS,
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {
                        "title": { "type": "string", "minLength": 1, "maxLength": 200 },
                        "notes": { "type": ["string", "null"], "maxLength": 2000 },
                        "startAt": { "type": ["string", "null"] },
                        "endAt": { "type": ["string", "null"] },
                        "dueAt": { "type": ["string", "null"] },
                        "allDay": { "type": "boolean" },
                        "priority": { "type": "string", "enum": ["low", "medium", "high"] }
                    },
                    "required": ["title", "notes", "startAt", "endAt", "dueAt", "allDay", "priority"]
                }
            }
        },
        "required": ["items"]
    });
    if has_existing_items {
        let item = &mut schema["properties"]["items"]["items"];
        // Range is checked in decode_schedule_response; strict gateways reject numeric keywords.
        item["properties"]["targetIndex"] = json!({ "type": ["integer", "null"] });
        if let Some(required) = item["required"].as_array_mut() {
            required.push(json!("targetIndex"));
        }
    }
    schema
}

/// The model only names a 1-based item number; the desktop id is attached here after validation.
fn decode_schedule_response(
    text: &str,
    existing: &[ScheduleExistingItem],
) -> Result<ScheduleParseResult, ScheduleParseError> {
    let mut root: Value =
        serde_json::from_str(text).map_err(|_| ScheduleParseError::InvalidResponse)?;
    let Some(Value::Array(raw_items)) = root.as_object_mut().and_then(|root| root.remove("items"))
    else {
        return Err(ScheduleParseError::InvalidResponse);
    };
    let mut targeted = vec![false; existing.len()];
    let mut items = Vec::with_capacity(raw_items.len());
    for mut raw in raw_items {
        let target = raw
            .as_object_mut()
            .and_then(|item| item.remove("targetIndex"))
            .unwrap_or(Value::Null);
        let mut item: ScheduleItem =
            serde_json::from_value(raw).map_err(|_| ScheduleParseError::InvalidResponse)?;
        if !target.is_null() {
            let index = target
                .as_u64()
                .and_then(|number| usize::try_from(number).ok())
                .and_then(|number| number.checked_sub(1))
                .filter(|index| *index < existing.len())
                .ok_or(ScheduleParseError::InvalidResponse)?;
            if std::mem::replace(&mut targeted[index], true) {
                return Err(ScheduleParseError::InvalidResponse);
            }
            item.target_id = Some(existing[index].id.clone());
        }
        items.push(item);
    }
    Ok(ScheduleParseResult { items })
}

fn validate_params(params: &ScheduleParseRequest) -> Result<(), ScheduleParseError> {
    if params.text.chars().count() > MAX_TEXT_CHARS
        || params.timezone.is_empty()
        || params.timezone.len() > 128
        || DateTime::parse_from_rfc3339(&params.now).is_err()
        || (params.text.trim().is_empty() && params.image_data_url.is_none())
    {
        return Err(ScheduleParseError::InvalidInput);
    }
    if let Some(existing) = &params.existing_items {
        let mut ids = std::collections::HashSet::new();
        if existing.len() > MAX_EXISTING_ITEMS
            || existing.iter().any(|item| {
                item.id.is_empty()
                    || item.id.len() > MAX_EXISTING_ID_BYTES
                    || !ids.insert(item.id.as_str())
                    || item.title.trim().is_empty()
                    || item.title.chars().count() > 200
                    || !valid_optional_timestamp(item.start_at.as_deref())
                    || !valid_optional_timestamp(item.end_at.as_deref())
                    || !valid_optional_timestamp(item.due_at.as_deref())
            })
        {
            return Err(ScheduleParseError::InvalidInput);
        }
    }
    if let Some(image) = &params.image_data_url
        && (image.len() > MAX_IMAGE_DATA_URL_BYTES
            || !matches!(
                image.split_once(',').map(|(header, _)| header),
                Some("data:image/png;base64")
                    | Some("data:image/jpeg;base64")
                    | Some("data:image/webp;base64")
            ))
    {
        return Err(ScheduleParseError::InvalidInput);
    }
    Ok(())
}

fn validate_response(response: &ScheduleParseResult) -> Result<(), ScheduleParseError> {
    if response.items.len() > MAX_ITEMS {
        return Err(ScheduleParseError::InvalidResponse);
    }
    for item in &response.items {
        if item.title.trim().is_empty()
            || item.title.chars().count() > 200
            || item
                .notes
                .as_ref()
                .is_some_and(|notes| notes.chars().count() > 2000)
            || !valid_optional_timestamp(item.start_at.as_deref())
            || !valid_optional_timestamp(item.end_at.as_deref())
            || !valid_optional_timestamp(item.due_at.as_deref())
            || ends_before_start(item)
        {
            return Err(ScheduleParseError::InvalidResponse);
        }
    }
    Ok(())
}

/// A reschedule that moves startAt but echoes the old endAt would store an inverted interval.
fn ends_before_start(item: &ScheduleItem) -> bool {
    let parse = |value: &Option<String>| {
        value
            .as_deref()
            .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
    };
    matches!((parse(&item.start_at), parse(&item.end_at)), (Some(start), Some(end)) if end < start)
}

fn valid_optional_timestamp(value: Option<&str>) -> bool {
    value.is_none_or(|value| DateTime::parse_from_rfc3339(value).is_ok())
}

fn message_text(item: &Value) -> Option<String> {
    if item.get("type").and_then(Value::as_str) != Some("message") {
        return None;
    }
    let text = item
        .get("content")?
        .as_array()?
        .iter()
        .filter(|part| part.get("type").and_then(Value::as_str) == Some("output_text"))
        .filter_map(|part| part.get("text").and_then(Value::as_str))
        .collect::<String>();
    (!text.trim().is_empty()).then_some(text)
}

fn extract_text_and_usage(body: &[u8]) -> Result<(String, Option<Value>), ScheduleParseError> {
    if let Ok(root) = serde_json::from_slice::<Value>(body) {
        let text = root
            .get("output")
            .and_then(Value::as_array)
            .and_then(|items| items.iter().find_map(message_text))
            .ok_or(ScheduleParseError::InvalidResponse)?;
        return Ok((text, Some(root)));
    }
    let source = std::str::from_utf8(body).map_err(|_| ScheduleParseError::InvalidResponse)?;
    let mut text = None;
    let mut usage_root = None;
    for line in source.lines() {
        let Some(data) = line.strip_prefix("data:") else {
            continue;
        };
        let Ok(event) = serde_json::from_str::<Value>(data.trim()) else {
            continue;
        };
        match event.get("type").and_then(Value::as_str) {
            Some("response.output_item.done") => {
                if let Some(item) = event.get("item")
                    && let Some(collected) = message_text(item)
                {
                    text.get_or_insert(collected);
                }
            }
            Some("response.completed") => usage_root = event.get("response").cloned(),
            _ => {}
        }
    }
    Ok((text.ok_or(ScheduleParseError::InvalidResponse)?, usage_root))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_an_unbounded_or_unsupported_image() {
        let params = ScheduleParseRequest {
            text: String::new(),
            image_data_url: Some("data:image/gif;base64,R0lGODlh".to_string()),
            now: "2026-09-02T09:00:00+08:00".to_string(),
            timezone: "Asia/Shanghai".to_string(),
            existing_items: None,
        };
        assert_eq!(
            validate_params(&params),
            Err(ScheduleParseError::InvalidInput)
        );
    }

    #[test]
    fn validates_model_timestamps_before_they_cross_the_rpc_boundary() {
        let response = ScheduleParseResult {
            items: vec![ScheduleItem {
                title: "产品评审".to_string(),
                notes: None,
                start_at: Some("tomorrow morning".to_string()),
                end_at: None,
                due_at: None,
                all_day: false,
                priority: SchedulePriority::Medium,
                target_id: None,
            }],
        };
        assert_eq!(
            validate_response(&response),
            Err(ScheduleParseError::InvalidResponse)
        );
    }

    #[test]
    fn extracts_structured_json_from_the_non_streaming_adapter_sse_shape() {
        let body = concat!(
            "data: {\"type\":\"response.output_item.done\",\"item\":{\"type\":\"message\",\"content\":[{\"type\":\"output_text\",\"text\":\"{\\\"items\\\":[]}\"}]}}\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":10,\"output_tokens\":4}}}\n",
        );
        let (text, usage) = extract_text_and_usage(body.as_bytes()).unwrap();
        assert_eq!(text, r#"{"items":[]}"#);
        assert_eq!(usage.unwrap()["usage"]["input_tokens"], 10);
    }

    #[test]
    fn ignores_extra_model_metadata_around_schedule_items() {
        let parsed = decode_schedule_response(
            concat!(
                r#"{"type":"object","items":[{"title":"测试会议","notes":null,"#,
                r#""startAt":"2026-09-03T09:00:00+08:00","endAt":null,"dueAt":null,"#,
                r#""allDay":false,"priority":"medium"}]}"#,
            ),
            &[],
        )
        .unwrap();
        assert_eq!(parsed.items[0].title, "测试会议");
    }

    #[test]
    fn usage_identity_comes_from_the_selected_catalog_model() {
        let response = json!({"usage": {"input_tokens": 10, "output_tokens": 4}});
        let usage = usage_draft(&response, "arbitrary/schedule-model").unwrap();
        assert_eq!(usage.provider_id, "arbitrary");
        assert_eq!(usage.requested_model_id, "arbitrary/schedule-model");
        assert_eq!(usage.effective_model_id, "arbitrary/schedule-model");
    }
}

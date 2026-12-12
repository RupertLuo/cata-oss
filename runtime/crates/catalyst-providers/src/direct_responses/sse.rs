use bytes::Bytes;
use catalyst_credentials::redaction::MODEL_SERVICE;
use codex_client::StreamResponse;
use codex_client::TransportError;
use futures::StreamExt;
use serde_json::Value;
use std::collections::BTreeSet;
use std::sync::Arc;

#[derive(Clone, Copy, Debug)]
pub struct ResponseRules {
    pub event_types: &'static [&'static str],
    pub output_item_types: &'static [&'static str],
    pub allow_multiple_function_calls: bool,
}

pub fn guard_responses_stream(response: StreamResponse, rules: ResponseRules) -> StreamResponse {
    let StreamResponse {
        status,
        headers,
        bytes,
    } = response;
    let state = GuardState {
        upstream: bytes,
        rules,
        buffer: Vec::new(),
        terminal: false,
        emitted_terminal_error: false,
        function_calls: BTreeSet::new(),
        anonymous_function_calls: 0,
        unknown_event_types: BTreeSet::new(),
        unknown_output_item_types: BTreeSet::new(),
    };
    let guarded = futures::stream::unfold(state, |mut state| async move {
        match state.upstream.next().await {
            Some(Ok(chunk)) => {
                if let Err(error) = state.accept(&chunk) {
                    return Some((Err(error), state));
                }
                Some((Ok(chunk), state))
            }
            Some(Err(error)) => Some((Err(sanitize_stream_error(error)), state)),
            None if state.emitted_terminal_error => None,
            None => {
                state.emitted_terminal_error = true;
                if let Err(error) = state.finish() {
                    return Some((Err(error), state));
                }
                None
            }
        }
    });
    StreamResponse {
        status,
        headers,
        bytes: Box::pin(guarded),
    }
}

pub fn map_responses_stream<F>(response: StreamResponse, mapper: F) -> StreamResponse
where
    F: Fn(&mut Value) + Send + Sync + 'static,
{
    map_responses_stream_with_mode(response, mapper, ChangedFrameMode::PreserveMetadata)
}

pub(crate) fn map_responses_stream_minimal_on_change<F>(
    response: StreamResponse,
    mapper: F,
) -> StreamResponse
where
    F: Fn(&mut Value) + Send + Sync + 'static,
{
    map_responses_stream_with_mode(response, mapper, ChangedFrameMode::Minimal)
}

fn map_responses_stream_with_mode<F>(
    response: StreamResponse,
    mapper: F,
    changed_frame_mode: ChangedFrameMode,
) -> StreamResponse
where
    F: Fn(&mut Value) + Send + Sync + 'static,
{
    let StreamResponse {
        status,
        headers,
        bytes,
    } = response;
    let state = MapState {
        upstream: bytes,
        mapper: Arc::new(mapper),
        buffer: Vec::new(),
        upstream_finished: false,
        changed_frame_mode,
    };
    let mapped = futures::stream::unfold(state, |mut state| async move {
        loop {
            if let Some((end, delimiter_len)) = find_frame_end(&state.buffer) {
                let frame = state.buffer[..end].to_vec();
                state.buffer.drain(..end + delimiter_len);
                let mapped = map_frame(
                    &frame,
                    delimiter_len,
                    state.mapper.as_ref(),
                    state.changed_frame_mode,
                );
                return Some((Ok(Bytes::from(mapped)), state));
            }
            if state.upstream_finished {
                if state.buffer.is_empty() {
                    return None;
                }
                let frame = std::mem::take(&mut state.buffer);
                let mapped = map_frame(&frame, 0, state.mapper.as_ref(), state.changed_frame_mode);
                return Some((Ok(Bytes::from(mapped)), state));
            }
            match state.upstream.next().await {
                Some(Ok(chunk)) => state.buffer.extend_from_slice(&chunk),
                Some(Err(error)) => return Some((Err(error), state)),
                None => state.upstream_finished = true,
            }
        }
    });
    StreamResponse {
        status,
        headers,
        bytes: Box::pin(mapped),
    }
}

struct MapState {
    upstream: codex_client::ByteStream,
    mapper: Arc<dyn Fn(&mut Value) + Send + Sync>,
    buffer: Vec<u8>,
    upstream_finished: bool,
    changed_frame_mode: ChangedFrameMode,
}

#[derive(Clone, Copy)]
enum ChangedFrameMode {
    PreserveMetadata,
    Minimal,
}

fn map_frame(
    frame: &[u8],
    delimiter_len: usize,
    mapper: &(dyn Fn(&mut Value) + Send + Sync),
    changed_frame_mode: ChangedFrameMode,
) -> Vec<u8> {
    let byte_failure_event = matches!(changed_frame_mode, ChangedFrameMode::Minimal)
        .then(|| recognized_failure_event_from_bytes(frame))
        .flatten();
    let Ok(text) = std::str::from_utf8(frame) else {
        if let Some(fallback) = mapped_outer_event(byte_failure_event, mapper)
            && let Some(safe_frame) = minimal_mapped_frame(&fallback)
        {
            return safe_frame;
        }
        return original_frame(frame, delimiter_len);
    };
    let mut event_name = None;
    let mut data = Vec::new();
    for raw_line in text.lines() {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if let Some(value) = line.strip_prefix("event:") {
            event_name = Some(value.trim_start());
        } else if let Some(value) = line.strip_prefix("data:") {
            data.push(value.trim_start());
        }
    }
    let outer_event_fallback = matches!(changed_frame_mode, ChangedFrameMode::Minimal)
        .then(|| mapped_outer_event(event_name, mapper))
        .flatten();
    if data.is_empty() {
        return outer_event_fallback
            .as_ref()
            .and_then(minimal_mapped_frame)
            .unwrap_or_else(|| original_frame(frame, delimiter_len));
    }
    let data = data.join("\n");
    if data == "[DONE]" {
        return outer_event_fallback
            .as_ref()
            .and_then(minimal_mapped_frame)
            .unwrap_or_else(|| original_frame(frame, delimiter_len));
    }
    let mut value = match serde_json::from_str::<Value>(&data) {
        Ok(value) => value,
        Err(_) => {
            return outer_event_fallback
                .as_ref()
                .and_then(minimal_mapped_frame)
                .unwrap_or_else(|| original_frame(frame, delimiter_len));
        }
    };
    if let (Some(event_name), Some(fallback)) = (event_name, outer_event_fallback.as_ref())
        && value.get("type").and_then(Value::as_str) != Some(event_name)
    {
        return minimal_mapped_frame(fallback)
            .unwrap_or_else(|| original_frame(frame, delimiter_len));
    }
    let original_value = value.clone();
    mapper(&mut value);
    if value == original_value {
        return original_frame(frame, delimiter_len);
    }
    let Ok(data) = serde_json::to_string(&value) else {
        return original_frame(frame, delimiter_len);
    };
    if matches!(changed_frame_mode, ChangedFrameMode::Minimal) {
        return minimal_frame(&value, &data);
    }
    let mut output = Vec::with_capacity(frame.len() + delimiter_len);
    let mut replaced_data = false;
    for segment in text.split_inclusive('\n') {
        let without_newline = segment.strip_suffix('\n').unwrap_or(segment);
        let line = without_newline
            .strip_suffix('\r')
            .unwrap_or(without_newline);
        if let Some(value) = line.strip_prefix("data:") {
            if replaced_data {
                continue;
            }
            let whitespace_len = value.len() - value.trim_start().len();
            let prefix_len = "data:".len() + whitespace_len;
            output.extend_from_slice(&segment.as_bytes()[..prefix_len]);
            output.extend_from_slice(data.as_bytes());
            if segment.ends_with("\r\n") {
                output.extend_from_slice(b"\r\n");
            } else if segment.ends_with('\n') {
                output.push(b'\n');
            }
            replaced_data = true;
        } else {
            output.extend_from_slice(segment.as_bytes());
        }
    }
    output.extend_from_slice(frame_delimiter(delimiter_len));
    output
}

fn recognized_failure_event_from_bytes(frame: &[u8]) -> Option<&'static str> {
    let mut event_name = None;
    for raw_line in frame.split(|byte| *byte == b'\n') {
        let line = raw_line.strip_suffix(b"\r").unwrap_or(raw_line);
        let Some(mut value) = line.strip_prefix(b"event:") else {
            continue;
        };
        while value.first().is_some_and(u8::is_ascii_whitespace) {
            value = &value[1..];
        }
        event_name = match value {
            b"error" => Some("error"),
            b"response.failed" => Some("response.failed"),
            b"response.incomplete" => Some("response.incomplete"),
            _ => None,
        };
    }
    event_name
}

fn mapped_outer_event(
    event_name: Option<&str>,
    mapper: &(dyn Fn(&mut Value) + Send + Sync),
) -> Option<Value> {
    let event_name = event_name?;
    let mut value = serde_json::json!({"type": event_name});
    let original_value = value.clone();
    mapper(&mut value);
    (value != original_value).then_some(value)
}

fn minimal_mapped_frame(value: &Value) -> Option<Vec<u8>> {
    let data = serde_json::to_string(value).ok()?;
    Some(minimal_frame(value, &data))
}

fn minimal_frame(value: &Value, data: &str) -> Vec<u8> {
    let mut output = Vec::with_capacity(data.len() + 32);
    if let Some(event_type) = value
        .get("type")
        .and_then(Value::as_str)
        .filter(|event_type| !event_type.contains(['\r', '\n']))
    {
        output.extend_from_slice(b"event: ");
        output.extend_from_slice(event_type.as_bytes());
        output.push(b'\n');
    }
    output.extend_from_slice(b"data: ");
    output.extend_from_slice(data.as_bytes());
    output.extend_from_slice(b"\n\n");
    output
}

fn original_frame(frame: &[u8], delimiter_len: usize) -> Vec<u8> {
    let mut output = frame.to_vec();
    output.extend_from_slice(frame_delimiter(delimiter_len));
    output
}

fn frame_delimiter(delimiter_len: usize) -> &'static [u8] {
    match delimiter_len {
        4 => b"\r\n\r\n",
        2 => b"\n\n",
        _ => b"",
    }
}

struct GuardState {
    upstream: codex_client::ByteStream,
    rules: ResponseRules,
    buffer: Vec<u8>,
    terminal: bool,
    emitted_terminal_error: bool,
    function_calls: BTreeSet<String>,
    anonymous_function_calls: usize,
    unknown_event_types: BTreeSet<String>,
    unknown_output_item_types: BTreeSet<String>,
}

impl GuardState {
    fn accept(&mut self, chunk: &Bytes) -> Result<(), TransportError> {
        self.buffer.extend_from_slice(chunk);
        while let Some((end, delimiter_len)) = find_frame_end(&self.buffer) {
            let frame = self.buffer[..end].to_vec();
            self.buffer.drain(..end + delimiter_len);
            self.validate_frame(&frame)?;
        }
        Ok(())
    }

    fn finish(&mut self) -> Result<(), TransportError> {
        if self.buffer.iter().any(|byte| !byte.is_ascii_whitespace()) {
            let frame = std::mem::take(&mut self.buffer);
            self.validate_frame(&frame)?;
        }
        if !self.terminal {
            return Err(incomplete("stream ended before a terminal response event"));
        }
        Ok(())
    }

    fn validate_frame(&mut self, frame: &[u8]) -> Result<(), TransportError> {
        let text =
            std::str::from_utf8(frame).map_err(|_| protocol("SSE frame is not valid UTF-8"))?;
        let mut event_name = None;
        let mut data = Vec::new();
        for raw_line in text.lines() {
            let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            if line.is_empty() || line.starts_with(':') {
                continue;
            }
            if let Some(value) = line.strip_prefix("event:") {
                event_name = Some(value.trim_start());
            } else if let Some(value) = line.strip_prefix("data:") {
                data.push(value.trim_start());
            }
        }
        if data.is_empty() {
            return Ok(());
        }
        let data = data.join("\n");
        if data == "[DONE]" {
            return if self.terminal {
                Ok(())
            } else {
                Err(incomplete(
                    "received [DONE] before a terminal response event",
                ))
            };
        }
        let value: Value =
            serde_json::from_str(&data).map_err(|_| protocol("SSE data is not valid JSON"))?;
        let json_type = value.get("type").and_then(Value::as_str);
        let event_type = event_name
            .or(json_type)
            .ok_or_else(|| protocol("SSE event has no type"))?;
        if event_name.is_some() && json_type.is_some() && event_name != json_type {
            return Err(protocol("SSE event type fields disagree"));
        }
        if !self.rules.event_types.contains(&event_type) {
            if self.unknown_event_types.insert(event_type.to_owned()) {
                tracing::warn!(event_type, "preserving unsupported Responses event");
            }
            return Ok(());
        }
        match event_type {
            "response.output_item.added" | "response.output_item.done" => {
                let item = value
                    .get("item")
                    .ok_or_else(|| protocol("output item event is missing item"))?;
                self.validate_output_item(item)?;
            }
            "response.completed" => {
                let response = value
                    .get("response")
                    .ok_or_else(|| protocol("completed event is missing response"))?;
                if let Some(output) = response.get("output") {
                    let output = output
                        .as_array()
                        .ok_or_else(|| protocol("completed response output is invalid"))?;
                    for item in output {
                        self.validate_output_item(item)?;
                    }
                }
                self.terminal = true;
            }
            // These are valid terminal Responses events. Preserve them for the Codex SSE parser,
            // which can distinguish quota, context-window, overload, and incomplete reasons from
            // their structured response payload instead of flattening them into a protocol error.
            "response.failed" | "response.incomplete" => self.terminal = true,
            _ => {}
        }
        Ok(())
    }

    fn validate_output_item(&mut self, item: &Value) -> Result<(), TransportError> {
        let item_type = item
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| protocol("output item has no type"))?;
        if !self.rules.output_item_types.contains(&item_type) {
            if self.unknown_output_item_types.insert(item_type.to_owned()) {
                tracing::warn!(item_type, "preserving unsupported Responses output item");
            }
            return Ok(());
        }
        if item_type == "function_call" && !self.rules.allow_multiple_function_calls {
            if let Some(id) = item
                .get("id")
                .or_else(|| item.get("call_id"))
                .and_then(Value::as_str)
            {
                self.function_calls.insert(id.to_string());
            } else {
                self.anonymous_function_calls += 1;
            }
            if self.function_calls.len() + self.anonymous_function_calls > 1 {
                return Err(protocol("multiple function calls are not supported"));
            }
        }
        Ok(())
    }
}

fn find_frame_end(buffer: &[u8]) -> Option<(usize, usize)> {
    for index in 0..buffer.len().saturating_sub(1) {
        if buffer[index..].starts_with(b"\r\n\r\n") {
            return Some((index, 4));
        }
        if buffer[index..].starts_with(b"\n\n") {
            return Some((index, 2));
        }
    }
    None
}

fn sanitize_stream_error(error: TransportError) -> TransportError {
    match error {
        TransportError::Timeout => TransportError::Timeout,
        TransportError::RetryLimit => TransportError::RetryLimit,
        _ => TransportError::Network(format!("{MODEL_SERVICE} response stream failed.")),
    }
}

fn protocol(reason: &str) -> TransportError {
    TransportError::Network(format!(
        "{}: response protocol error: {reason}.",
        catalyst_provider_core::error::DIRECT_RESPONSES_PROTOCOL_INVALID
    ))
}

fn incomplete(reason: &str) -> TransportError {
    TransportError::Network(format!(
        "{}: response stream incomplete: {reason}.",
        catalyst_provider_core::error::DIRECT_RESPONSES_STREAM_INCOMPLETE
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::stream;
    use http::HeaderMap;
    use http::StatusCode;

    const EVENTS: &[&str] = &[
        "response.created",
        "response.in_progress",
        "response.completed",
        "response.output_item.added",
        "response.output_item.done",
        "response.content_part.added",
        "response.content_part.done",
        "response.output_text.delta",
        "response.output_text.done",
        "response.reasoning_summary_part.added",
        "response.reasoning_summary_part.done",
        "response.reasoning_summary_text.delta",
        "response.reasoning_summary_text.done",
        "response.function_call_arguments.delta",
        "response.function_call_arguments.done",
        "response.failed",
        "response.incomplete",
    ];
    const RULES: ResponseRules = ResponseRules {
        event_types: EVENTS,
        output_item_types: &["message", "reasoning", "function_call"],
        allow_multiple_function_calls: false,
    };

    #[test]
    fn byte_scanner_matches_only_exact_failure_event_lines_and_uses_the_last_event() {
        for (frame, expected) in [
            (&b"event: error\ndata: \xFF"[..], Some("error")),
            (
                &b"event: response.failed\r\ndata: \xFF"[..],
                Some("response.failed"),
            ),
            (
                &b"event:\tresponse.incomplete\ndata: \xFF"[..],
                Some("response.incomplete"),
            ),
            (&b": event: response.failed\ndata: \xFF"[..], None),
            (&b"event: response.failed.extra\ndata: \xFF"[..], None),
            (
                &b"event: response.failed\nevent: response.completed\ndata: \xFF"[..],
                None,
            ),
        ] {
            assert_eq!(recognized_failure_event_from_bytes(frame), expected);
        }
    }

    #[tokio::test]
    async fn preserves_successful_chunks_exactly_without_requiring_done() {
        let chunks = vec![
            Bytes::from_static(b"event: response.cre"),
            Bytes::from_static(b"ated\ndata: {\"type\":\"response.created\"}\n\n"),
            Bytes::from_static(b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"ok\"}\r\n\r\n"),
            Bytes::from_static(b"data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\"}]}}\n\n"),
        ];
        let expected = chunks.concat();
        let result = collect(chunks).await.unwrap();
        assert_eq!(result, expected);
    }

    #[tokio::test]
    async fn mapper_preserves_unchanged_json_frames_byte_for_byte() {
        let payload = b": provider comment\r\nid: evt-17\r\nretry: 2500\r\nevent: response.created\r\ndata: { \"type\" : \"response.created\", \"provider\" : {\"kept\":true} }\r\n\r\n";

        let output = collect_mapped(vec![Bytes::from_static(payload)], |_| {})
            .await
            .unwrap();

        assert_eq!(output, payload);
    }

    #[tokio::test]
    async fn mapper_changes_json_data_without_dropping_other_sse_fields() {
        let payload = b": provider comment\r\nid: evt-18\r\nretry: 3000\r\nevent: response.failed\r\ndata: {\"type\":\"response.failed\",\"message\":\"provider failed\",\"provider\":{\"kept\":true}}\r\n\r\n";

        let output = collect_mapped(vec![Bytes::from_static(payload)], |value| {
            value["message"] = Value::String("sanitized failure".to_string());
        })
        .await
        .unwrap();
        let output = String::from_utf8(output).unwrap();

        assert!(output.starts_with(
            ": provider comment\r\nid: evt-18\r\nretry: 3000\r\nevent: response.failed\r\n"
        ));
        assert!(output.contains("\"message\":\"sanitized failure\""));
        assert!(output.contains("\"provider\":{\"kept\":true}"));
        assert!(output.ends_with("\r\n\r\n"));
    }

    #[tokio::test]
    async fn accepts_optional_done_after_completed() {
        let result = collect(vec![Bytes::from_static(
            b"data: {\"type\":\"response.completed\",\"response\":{\"output\":[]}}\n\ndata: [DONE]\n\n",
        )])
        .await;
        assert!(result.is_ok());
    }

    #[tokio::test]
    async fn preserves_unknown_events_without_interrupting_the_stream() {
        let payload = concat!(
            "data: {\"type\":\"response.provider_progress\",\"detail\":\"working\"}\n\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"output\":[]}}\n\n"
        );

        assert_eq!(
            collect(vec![Bytes::copy_from_slice(payload.as_bytes())])
                .await
                .unwrap(),
            payload.as_bytes(),
        );
    }

    #[tokio::test]
    async fn preserves_unknown_output_items_without_interrupting_the_stream() {
        let payload = concat!(
            "data: {\"type\":\"response.output_item.added\",\"item\":{\"type\":\"provider_artifact\"}}\n\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"provider_artifact\"}]}}\n\n"
        );

        assert_eq!(
            collect(vec![Bytes::copy_from_slice(payload.as_bytes())])
                .await
                .unwrap(),
            payload.as_bytes(),
        );
    }

    #[tokio::test]
    async fn rejects_unterminated_malformed_output_items_and_multiple_calls() {
        for payload in [
            "data: {\"type\":\"response.created\"}\n\n",
            "data: not-json\n\n",
            "data: {\"type\":\"response.output_item.added\",\"item\":{}}\n\n",
            concat!(
                "data: {\"type\":\"response.output_item.added\",\"item\":{\"type\":\"function_call\",\"call_id\":\"one\"}}\n\n",
                "data: {\"type\":\"response.output_item.added\",\"item\":{\"type\":\"function_call\",\"call_id\":\"two\"}}\n\n"
            ),
        ] {
            assert!(
                collect(vec![Bytes::copy_from_slice(payload.as_bytes())])
                    .await
                    .is_err()
            );
        }
    }

    #[tokio::test]
    async fn preserves_failed_and_incomplete_terminal_events_for_downstream_classification() {
        for payload in [
            "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"server_error\"}}}\n\n",
            "data: {\"type\":\"response.incomplete\",\"response\":{\"incomplete_details\":{\"reason\":\"max_output_tokens\"}}}\n\n",
        ] {
            assert_eq!(
                collect(vec![Bytes::copy_from_slice(payload.as_bytes())])
                    .await
                    .unwrap(),
                payload.as_bytes(),
            );
        }
    }

    async fn collect(chunks: Vec<Bytes>) -> Result<Vec<u8>, TransportError> {
        let response = StreamResponse {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            bytes: Box::pin(stream::iter(chunks.into_iter().map(Ok))),
        };
        let mut stream = guard_responses_stream(response, RULES).bytes;
        let mut output = Vec::new();
        while let Some(chunk) = stream.next().await {
            output.extend_from_slice(&chunk?);
        }
        Ok(output)
    }

    async fn collect_mapped<F>(chunks: Vec<Bytes>, mapper: F) -> Result<Vec<u8>, TransportError>
    where
        F: Fn(&mut Value) + Send + Sync + 'static,
    {
        let response = StreamResponse {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            bytes: Box::pin(stream::iter(chunks.into_iter().map(Ok))),
        };
        let mut stream = map_responses_stream(response, mapper).bytes;
        let mut output = Vec::new();
        while let Some(chunk) = stream.next().await {
            output.extend_from_slice(&chunk?);
        }
        Ok(output)
    }
}

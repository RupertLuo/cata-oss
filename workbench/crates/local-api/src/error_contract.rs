use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::ser::{Error as _, SerializeStruct};
use serde::{Serialize, Serializer};

pub const MAX_PUBLIC_TIMESTAMP_MS: i64 = 8_640_000_000_000_000;

const MAX_DIAGNOSTIC_CHARS: usize = 2_048;
const PATH_REDACTED: &str = "[PATH]";
const URL_REDACTED: &str = "[REDACTED]";

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ErrorDiagnosticResource {
    pub source: &'static str,
    pub raw_code: Option<String>,
    pub raw_message: Option<String>,
    pub raw_action: Option<String>,
}

impl ErrorDiagnosticResource {
    pub fn location_safe(
        source: &'static str,
        raw_code: Option<String>,
        raw_message: Option<String>,
        raw_action: Option<String>,
    ) -> Self {
        Self {
            source,
            raw_code,
            raw_message: raw_message.map(|value| redact_diagnostic_locations(&value)),
            raw_action: raw_action.map(|value| redact_diagnostic_locations(&value)),
        }
    }
}

impl Serialize for ErrorDiagnosticResource {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut state = serializer.serialize_struct("ErrorDiagnosticResource", 4)?;
        state.serialize_field("source", &self.source)?;
        state.serialize_field("rawCode", &self.raw_code)?;
        state.serialize_field(
            "rawMessage",
            &self.raw_message.as_deref().map(redact_diagnostic_locations),
        )?;
        state.serialize_field(
            "rawAction",
            &self.raw_action.as_deref().map(redact_diagnostic_locations),
        )?;
        state.end()
    }
}

fn redact_diagnostic_locations(value: &str) -> String {
    let mut output = String::with_capacity(value.len().min(MAX_DIAGNOSTIC_CHARS));
    let mut cursor = 0;

    while cursor < value.len() {
        let Some((relative, character)) = value[cursor..].char_indices().next() else {
            break;
        };
        let index = cursor + relative;

        if http_url_at(value, index) {
            push_bounded(&mut output, URL_REDACTED);
            let end = location_end(value, index, |candidate| {
                candidate.is_whitespace() || matches!(candidate, '<' | '>' | '"' | '\'')
            });
            let suffix = trailing_url_punctuation(value, index, end);
            push_bounded(&mut output, suffix);
            cursor = end;
            continue;
        }

        if matches!(character, '"' | '\'') {
            let content_start = index + character.len_utf8();
            if path_at(value, content_start) {
                push_bounded_char(&mut output, character);
                push_bounded(&mut output, PATH_REDACTED);
                if let Some(relative_end) = value[content_start..].find(character) {
                    push_bounded_char(&mut output, character);
                    cursor = content_start + relative_end + character.len_utf8();
                } else {
                    cursor = value.len();
                }
                continue;
            }
        }

        if path_at(value, index) && path_boundary(value, index) {
            push_bounded(&mut output, PATH_REDACTED);
            cursor = value.len();
            continue;
        }

        push_bounded_char(&mut output, character);
        cursor = index + character.len_utf8();
    }

    output
}

fn http_url_at(value: &str, index: usize) -> bool {
    starts_ascii_case_insensitive(value, index, "http://")
        || starts_ascii_case_insensitive(value, index, "https://")
}

fn path_at(value: &str, index: usize) -> bool {
    if index >= value.len() {
        return false;
    }
    if starts_ascii_case_insensitive(value, index, "file://")
        || value[index..].starts_with("\\\\")
        || value[index..].starts_with('/')
    {
        return true;
    }
    let bytes = &value.as_bytes()[index..];
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\')
}

fn path_boundary(value: &str, index: usize) -> bool {
    let Some(previous) = value[..index].chars().next_back() else {
        return true;
    };
    !previous.is_ascii_alphanumeric() && !matches!(previous, '_' | '-' | '.')
}

fn starts_ascii_case_insensitive(value: &str, index: usize, expected: &str) -> bool {
    value
        .get(index..index.saturating_add(expected.len()))
        .is_some_and(|candidate| candidate.eq_ignore_ascii_case(expected))
}

fn location_end(value: &str, start: usize, delimiter: impl Fn(char) -> bool) -> usize {
    value[start..]
        .char_indices()
        .find_map(|(offset, character)| delimiter(character).then_some(start + offset))
        .unwrap_or(value.len())
}

fn trailing_url_punctuation(value: &str, start: usize, end: usize) -> &str {
    let mut content_end = end;
    while content_end > start {
        let Some(character) = value[..content_end].chars().next_back() else {
            break;
        };
        if !matches!(character, '.' | ',' | ';' | ':' | '!' | '?' | ')' | '}') {
            break;
        }
        content_end -= character.len_utf8();
    }
    &value[content_end..end]
}

fn push_bounded(output: &mut String, value: &str) {
    for character in value.chars() {
        push_bounded_char(output, character);
    }
}

fn push_bounded_char(output: &mut String, character: char) {
    if output.chars().count() < MAX_DIAGNOSTIC_CHARS {
        output.push(character);
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StableErrorBody {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnostic: Option<ErrorDiagnosticResource>,
}

impl StableErrorBody {
    pub fn new(code: impl Into<String>, message: impl Into<String>, action: Option<&str>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            action: action.map(str::to_owned),
            retryable: None,
            diagnostic: None,
        }
    }
}

pub fn stable_error(status: StatusCode, body: StableErrorBody) -> Response {
    (status, Json(body)).into_response()
}

/// A bounded, renderer-safe failure retained by a background operation.
///
/// Historical resources keep their legacy error-code field alongside this
/// additive snapshot so older clients and databases remain readable.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FailureSnapshotResource {
    pub code: String,
    pub message: String,
    pub action: Option<String>,
    pub occurred_at_ms: i64,
    pub diagnostic: Option<ErrorDiagnosticResource>,
}

impl Serialize for FailureSnapshotResource {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        if !(0..=MAX_PUBLIC_TIMESTAMP_MS).contains(&self.occurred_at_ms) {
            return Err(S::Error::custom(
                "failure timestamp exceeds the public contract",
            ));
        }
        let mut state = serializer.serialize_struct("FailureSnapshotResource", 5)?;
        state.serialize_field("code", &self.code)?;
        state.serialize_field("message", &self.message)?;
        state.serialize_field("action", &self.action)?;
        state.serialize_field("occurredAtMs", &self.occurred_at_ms)?;
        state.serialize_field("diagnostic", &self.diagnostic)?;
        state.end()
    }
}

#[cfg(test)]
mod failure_snapshot_tests {
    use super::*;

    #[test]
    fn shared_safe_error_fixture_redacts_only_nested_diagnostic_locations() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/safe-error-contract.json"))
                .unwrap();
        let remote = &fixture["remoteDiagnostic"];
        let expected = &fixture["expectedStableBody"]["diagnostic"];
        let diagnostic = ErrorDiagnosticResource::location_safe(
            "runtime",
            remote["code"].as_str().map(str::to_owned),
            remote["message"].as_str().map(str::to_owned),
            remote["action"].as_str().map(str::to_owned),
        );

        assert_eq!(serde_json::to_value(diagnostic).unwrap(), *expected);
    }

    #[test]
    fn diagnostic_serialization_reapplies_location_safety_for_future_producers() {
        let value = serde_json::to_value(ErrorDiagnosticResource {
            source: "local-core",
            raw_code: Some("UPSTREAM_FAILURE".to_owned()),
            raw_message: Some("Open '/Users/Synthetic/private.txt'.".to_owned()),
            raw_action: Some(
                "Review https://private.example/account?view=full, then retry.".to_owned(),
            ),
        })
        .unwrap();

        assert_eq!(value["rawMessage"], "Open '[PATH]'.");
        assert_eq!(value["rawAction"], "Review [REDACTED], then retry.");
        let serialized = value.to_string();
        assert!(!serialized.contains("/Users/Synthetic"));
        assert!(!serialized.contains("private.example"));
    }

    #[test]
    fn diagnostic_location_redaction_keeps_the_unicode_scalar_bound() {
        let value = format!(
            "{} https://private.example/account",
            "😀".repeat(MAX_DIAGNOSTIC_CHARS - 1)
        );
        let sanitized = redact_diagnostic_locations(&value);

        assert_eq!(sanitized.chars().count(), MAX_DIAGNOSTIC_CHARS);
        assert!(!sanitized.contains("private.example"));
    }

    #[test]
    fn failure_snapshot_serializes_the_bounded_public_contract() {
        let value = serde_json::to_value(FailureSnapshotResource {
            code: "automation_run_failed".to_owned(),
            message: "The Automation run failed.".to_owned(),
            action: Some("Review the run and retry.".to_owned()),
            occurred_at_ms: 42,
            diagnostic: Some(ErrorDiagnosticResource {
                source: "local-core",
                raw_code: Some("provider_unavailable".to_owned()),
                raw_message: Some("Provider unavailable.".to_owned()),
                raw_action: None,
            }),
        })
        .unwrap();

        assert_eq!(value["code"], "automation_run_failed");
        assert_eq!(value["message"], "The Automation run failed.");
        assert_eq!(value["action"], "Review the run and retry.");
        assert_eq!(value["occurredAtMs"], 42);
        assert_eq!(value["diagnostic"]["source"], "local-core");
        assert_eq!(value["diagnostic"]["rawAction"], serde_json::Value::Null);
    }

    #[test]
    fn failure_snapshot_never_serializes_an_unbounded_rust_timestamp() {
        let snapshot = FailureSnapshotResource {
            code: "failed".to_owned(),
            message: "Failed.".to_owned(),
            action: None,
            occurred_at_ms: MAX_PUBLIC_TIMESTAMP_MS + 1,
            diagnostic: None,
        };
        assert!(serde_json::to_value(snapshot).is_err());
    }
}

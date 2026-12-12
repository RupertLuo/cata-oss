//! Preserves external diagnostics while removing credential material.

/// Neutral subject for every upstream failure message.
pub const MODEL_SERVICE: &str = "The model service";

pub const PLACEHOLDER: &str = "[REDACTED]";

/// Keep provider diagnostics intact except for fields and inline values that are credentials.
pub fn sanitize_external_diagnostic_text(text: &str) -> String {
    if let Ok(mut value) = serde_json::from_str::<serde_json::Value>(text) {
        sanitize_json(&mut value);
        return serde_json::to_string(&value).unwrap_or_else(|_| text.to_string());
    }
    sanitize_inline_secrets(text)
}

fn sanitize_json(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(fields) => {
            for (name, value) in fields {
                if is_sensitive_field(name) {
                    *value = serde_json::Value::String(PLACEHOLDER.to_string());
                } else {
                    sanitize_json(value);
                }
            }
        }
        serde_json::Value::Array(values) => values.iter_mut().for_each(sanitize_json),
        serde_json::Value::String(value) => *value = sanitize_inline_secrets(value),
        _ => {}
    }
}

fn is_sensitive_field(name: &str) -> bool {
    let normalized = name
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect::<String>();
    matches!(
        normalized.as_str(),
        "authorization"
            | "proxyauthorization"
            | "password"
            | "passwd"
            | "token"
            | "accesstoken"
            | "refreshtoken"
            | "sessiontoken"
            | "apikey"
            | "secret"
            | "clientsecret"
            | "credential"
            | "datakey"
            | "privatekey"
            | "keysjson"
            | "invitecode"
            | "invitationcode"
    )
}

fn sanitize_inline_secrets(text: &str) -> String {
    const MARKERS: &[&str] = &[
        "bearer ",
        "api_key=",
        "api-key=",
        "apikey=",
        "token=",
        "password=",
        "passwd=",
        "secret=",
        "data_key=",
        "private_key=",
    ];
    let mut sanitized = text.to_string();
    for marker in MARKERS {
        let mut from = 0;
        loop {
            let lowered = sanitized.to_ascii_lowercase();
            let Some(offset) = lowered[from..].find(marker) else {
                break;
            };
            let value_start = from + offset + marker.len();
            let value_end = sanitized[value_start..]
                .find(|character: char| {
                    character.is_whitespace()
                        || matches!(character, ',' | ';' | '"' | '\'' | '&' | '}')
                })
                .map_or(sanitized.len(), |length| value_start + length);
            sanitized.replace_range(value_start..value_end, PLACEHOLDER);
            from = value_start + PLACEHOLDER.len();
        }
    }
    sanitized
}

/// Neutral, vendor-free description of an upstream HTTP status.
pub fn upstream_status_message(status: u16) -> String {
    let detail = match status {
        401 | 403 => "rejected the configured credential",
        404 => "does not expose the requested model",
        408 => "timed out",
        413 => "rejected the request as too large",
        429 => "rate limit was reached",
        500..=599 => "is temporarily unavailable",
        _ => "request failed",
    };
    format!("{MODEL_SERVICE} {detail}.")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_provider_model_and_path_diagnostics() {
        let raw = "OpenAI gpt-5.6-sol failed at api.openai.com/v1/responses";
        assert_eq!(sanitize_external_diagnostic_text(raw), raw);
    }

    #[test]
    fn redacts_sensitive_json_fields_but_preserves_other_diagnostics() {
        let sanitized = sanitize_external_diagnostic_text(
            r#"{"code":"InvalidParameter","model":"qwen-plus","api_key":"secret-value","nested":{"sessionToken":"session-value"}}"#,
        );
        assert!(sanitized.contains("InvalidParameter"));
        assert!(sanitized.contains("qwen-plus"));
        assert!(!sanitized.contains("secret-value"));
        assert!(!sanitized.contains("session-value"));
        assert_eq!(sanitized.matches(PLACEHOLDER).count(), 2);
    }

    #[test]
    fn redacts_bearer_and_assignment_values_but_preserves_cause() {
        let sanitized = sanitize_external_diagnostic_text(
            "DashScope rejected Bearer abc.def and token=session-secret at /v1/models",
        );
        assert_eq!(
            sanitized,
            "DashScope rejected Bearer [REDACTED] and token=[REDACTED] at /v1/models"
        );
    }

    #[test]
    fn status_messages_never_name_a_vendor() {
        for status in [401, 403, 404, 408, 413, 429, 500, 503, 418] {
            let message = upstream_status_message(status);
            assert!(message.starts_with(MODEL_SERVICE));
            assert_eq!(sanitize_external_diagnostic_text(&message), message);
        }
    }
}

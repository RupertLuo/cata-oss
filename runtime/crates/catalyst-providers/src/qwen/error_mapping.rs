//! Qwen transport diagnostics and incremental-response invalidation markers.

use catalyst_credentials::redaction::MODEL_SERVICE;
use catalyst_credentials::redaction::sanitize_external_diagnostic_text;
use catalyst_credentials::redaction::upstream_status_message;
use codex_client::TransportError;
use serde_json::Value;

pub(super) fn map_qwen_error(error: TransportError) -> TransportError {
    match error {
        TransportError::Http {
            status,
            body: raw_body,
            ..
        } => {
            let sanitized_body = raw_body.as_deref().map(sanitize_external_diagnostic_text);
            let log_body = sanitized_body
                .as_deref()
                .map(|body| body.chars().take(2_000).collect::<String>());
            tracing::error!(
                target: "catalyst_codex::qwen",
                status = status.as_u16(),
                body_len = raw_body.as_deref().map_or(0, str::len),
                category = qwen_http_error_category(status.as_u16()),
                upstream_error = log_body.as_deref().unwrap_or(""),
                "Qwen upstream HTTP error",
            );
            let base = upstream_status_message(status.as_u16());
            let detail = sanitized_body
                .map(|body| {
                    // Core consumes this wrapped text. Preserve invalidation semantics before
                    // truncation, using only sanitized diagnostics and the same detail budget.
                    const MARKER: &str = "previous_response_id not found; ";
                    let prefix = if matches!(status.as_u16(), 400 | 404)
                        && is_unknown_previous_response(&body)
                    {
                        MARKER
                    } else {
                        ""
                    };
                    prefix
                        .chars()
                        .chain(body.chars())
                        .take(600)
                        .collect::<String>()
                })
                .filter(|raw| !raw.is_empty())
                .map(|raw| format!(" [{}: {raw}]", status.as_u16()))
                .unwrap_or_default();
            TransportError::Http {
                status,
                url: None,
                headers: None,
                body: Some(format!("{base}{detail}")),
            }
        }
        TransportError::Network(_) | TransportError::Connection(_) => {
            TransportError::Network(format!("{MODEL_SERVICE} could not be reached."))
        }
        TransportError::Build(_) => {
            TransportError::Build(format!("{MODEL_SERVICE} request could not be built."))
        }
        TransportError::Timeout => TransportError::Timeout,
        TransportError::RetryLimit => TransportError::RetryLimit,
    }
}

// Match Core's current recognition domain before Qwen's diagnostic wrapper loses JSON shape.
fn is_unknown_previous_response(body: &str) -> bool {
    if let Ok(value) = serde_json::from_str::<Value>(body) {
        let detail = value.get("error").unwrap_or(&value);
        let code = detail
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_ascii_lowercase();
        let param = detail
            .get("param")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let message = detail
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_ascii_lowercase();
        if code.contains("previous_response") && code.contains("not_found") {
            return true;
        }
        if param == "previous_response_id" && message.contains("not found") {
            return true;
        }
    }
    let body = body.to_ascii_lowercase();
    body.contains("previous_response_id")
        && (body.contains("not found") || body.contains("not_found"))
}

fn qwen_http_error_category(status: u16) -> &'static str {
    match status {
        401 | 403 => "credential_rejected",
        404 => "model_not_found",
        408 => "request_timeout",
        413 => "request_too_large",
        429 => "rate_limited",
        400..=499 => "client_error",
        500..=599 => "server_error",
        _ => "http_error",
    }
}

use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;

use crate::ClientError;
use crate::RemoteErrorDiagnostic;
use crate::diagnostic::safe_code;
use crate::diagnostic::sanitize_text;

#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(untagged)]
pub enum RpcId {
    Integer(i64),
    String(String),
}

#[derive(Clone, Debug, PartialEq)]
pub struct ServerNotification {
    pub method: String,
    pub params: Value,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ServerRequest {
    pub id: RpcId,
    pub method: String,
    pub params: Value,
}

pub(crate) enum IncomingMessage {
    Response {
        id: RpcId,
        result: Value,
    },
    Error {
        id: RpcId,
        code: i64,
        diagnostic: RemoteErrorDiagnostic,
    },
    Notification(ServerNotification),
    ServerRequest(ServerRequest),
}

impl IncomingMessage {
    pub(crate) fn parse(value: Value) -> Result<Self, ClientError> {
        let object = value.as_object().ok_or(ClientError::Protocol)?;
        let id = object
            .get("id")
            .cloned()
            .map(serde_json::from_value::<RpcId>)
            .transpose()
            .map_err(|_| ClientError::Protocol)?;
        let method = object.get("method").and_then(Value::as_str);
        let result = object.get("result");
        let error = object.get("error");

        match (id, method, result, error) {
            (Some(id), None, Some(result), None) => Ok(Self::Response {
                id,
                result: result.clone(),
            }),
            (Some(id), None, None, Some(error)) => {
                let code = error
                    .get("code")
                    .and_then(Value::as_i64)
                    .ok_or(ClientError::Protocol)?;
                let diagnostic = RemoteErrorDiagnostic {
                    outcome_unknown: error
                        .get("data")
                        .and_then(|data| data.get("outcome"))
                        .and_then(Value::as_str)
                        == Some("unknown"),
                    code: error
                        .get("data")
                        .and_then(|data| data.get("code"))
                        .and_then(Value::as_str)
                        .and_then(safe_code)
                        .or_else(|| native_turn_lifecycle_stable_code(error).map(str::to_owned)),
                    message: error
                        .get("message")
                        .and_then(Value::as_str)
                        .and_then(sanitize_text),
                    action: error
                        .get("data")
                        .and_then(|data| data.get("action"))
                        .and_then(Value::as_str)
                        .and_then(sanitize_text),
                };
                Ok(Self::Error {
                    id,
                    code,
                    diagnostic,
                })
            }
            (Some(id), Some(method), None, None) => Ok(Self::ServerRequest(ServerRequest {
                id,
                method: method.to_string(),
                params: object.get("params").cloned().unwrap_or(Value::Null),
            })),
            (None, Some(method), None, None) => Ok(Self::Notification(ServerNotification {
                method: method.to_string(),
                params: object.get("params").cloned().unwrap_or(Value::Null),
            })),
            _ => Err(ClientError::Protocol),
        }
    }
}

fn native_turn_lifecycle_stable_code(error: &Value) -> Option<&'static str> {
    if error.get("code").and_then(Value::as_i64) != Some(-32600) {
        return None;
    }
    let message = error.get("message").and_then(Value::as_str);
    if matches!(
        message,
        Some("no active turn to steer" | "no active turn to interrupt")
    ) {
        return Some("turn_no_active");
    }
    if message.is_some_and(|message| {
        message.starts_with("expected active turn id `")
            && message.contains("` but found `")
            && message.ends_with('`')
    }) {
        return Some("turn_active_changed");
    }
    if error
        .get("data")
        .and_then(|data| data.get("codexErrorInfo"))
        .and_then(|info| info.get("type"))
        .and_then(Value::as_str)
        == Some("activeTurnNotSteerable")
    {
        return Some("active_turn_not_steerable");
    }
    None
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{IncomingMessage, RpcId};

    #[test]
    fn remote_outcome_marker_is_explicit_and_legacy_errors_remain_unspecified() {
        for outcome in [
            None,
            Some(json!("unknown")),
            Some(json!("future")),
            Some(json!(true)),
            Some(json!({"secret": "discard"})),
        ] {
            let mut data = json!({"code": "artifact_storage_unavailable"});
            if let Some(value) = &outcome {
                data["outcome"] = value.clone();
            }
            let message = IncomingMessage::parse(json!({"id": 1, "error": {"code": -32000, "message": "outcome is unknown", "data": data}})).unwrap();
            let IncomingMessage::Error { diagnostic, .. } = message else {
                panic!("expected error");
            };
            assert_eq!(
                diagnostic.outcome_unknown,
                outcome == Some(json!("unknown"))
            );
            assert_eq!(
                diagnostic.code.as_deref(),
                Some("artifact_storage_unavailable")
            );
            assert!(!format!("{diagnostic:?}").contains("secret"));
        }
    }

    #[test]
    fn remote_error_keeps_only_sanitized_diagnostics() {
        let message = IncomingMessage::parse(json!({
            "id": 7,
            "error": {
                "code": -32000,
                "message": "login failed password=hunter2\u{001b}[31m",
                "data": {
                    "code": "INVALID_CREDENTIALS",
                    "action": "retry with Authorization: Bearer secret-token",
                    "request": {"password": "must-never-cross"}
                }
            }
        }))
        .unwrap();

        match message {
            IncomingMessage::Error {
                id,
                code,
                diagnostic,
            } => {
                assert_eq!(id, RpcId::Integer(7));
                assert_eq!(code, -32000);
                assert_eq!(diagnostic.code.as_deref(), Some("INVALID_CREDENTIALS"));
                assert_eq!(
                    diagnostic.message.as_deref(),
                    Some("login failed password=[REDACTED]")
                );
                assert_eq!(
                    diagnostic.action.as_deref(),
                    Some("retry with Authorization: [REDACTED]")
                );
                let debug = format!("{diagnostic:?}");
                assert!(!debug.contains("hunter2"));
                assert!(!debug.contains("secret-token"));
                assert!(!debug.contains("must-never-cross"));
            }
            _ => panic!("expected a remote error"),
        }
    }

    #[test]
    fn remote_error_rejects_an_unsafe_stable_code() {
        for code in ["Not Safe: include details".to_string(), "x".repeat(65)] {
            let message = IncomingMessage::parse(json!({
                "id": "request-1",
                "error": {
                    "code": -32000,
                    "data": {"code": code}
                }
            }))
            .unwrap();

            match message {
                IncomingMessage::Error { diagnostic, .. } => assert!(diagnostic.code.is_none()),
                _ => panic!("expected a remote error"),
            }
        }
    }

    #[test]
    fn remote_error_redacts_json_colon_and_bearer_secrets() {
        let message = IncomingMessage::parse(json!({
            "id": 7,
            "error": {
                "code": -32000,
                "message": "details: {\"token\": \"json-secret\"}; passphrase: colon-secret; Bearer bearer-secret"
            }
        }))
        .unwrap();

        match message {
            IncomingMessage::Error { diagnostic, .. } => assert_eq!(
                diagnostic.message.as_deref(),
                Some(
                    "details: {\"token\": \"[REDACTED]\"}; passphrase: [REDACTED]; Bearer [REDACTED]"
                )
            ),
            _ => panic!("expected a remote error"),
        }
    }

    #[test]
    fn remote_error_redacts_better_auth_identity_and_code_assignments() {
        let message = IncomingMessage::parse(json!({
            "id": 7,
            "error": {
                "code": -32000,
                "message": "email=user@example.invalid name=Private User otp=123456"
            }
        }))
        .unwrap();

        match message {
            IncomingMessage::Error { diagnostic, .. } => {
                assert_eq!(
                    diagnostic.message.as_deref(),
                    Some("email=[REDACTED] name=[REDACTED] otp=[REDACTED]")
                );
                let debug = format!("{diagnostic:?}");
                for sentinel in ["user@example.invalid", "Private User", "123456"] {
                    assert!(!debug.contains(sentinel));
                }
            }
            _ => panic!("expected a remote error"),
        }
    }

    #[test]
    fn remote_error_redacts_unquoted_multi_word_names_at_safe_boundaries() {
        for (message, expected) in [
            ("name=Private User", "name=[REDACTED]"),
            (
                "name=Private User otp=123456",
                "name=[REDACTED] otp=[REDACTED]",
            ),
            (
                "name=Private User\totp=123456",
                "name=[REDACTED]otp=[REDACTED]",
            ),
            (
                "name=Private User\notp=123456",
                "name=[REDACTED]otp=[REDACTED]",
            ),
            (
                "name=Private User\u{2003}otp=123456",
                "name=[REDACTED]\u{2003}otp=[REDACTED]",
            ),
            (
                "name=Private User, operation failed",
                "name=[REDACTED], operation failed",
            ),
        ] {
            let message = IncomingMessage::parse(json!({
                "id": 7,
                "error": {"code": -32000, "message": message}
            }))
            .unwrap();

            match message {
                IncomingMessage::Error { diagnostic, .. } => {
                    assert_eq!(diagnostic.message.as_deref(), Some(expected));
                    let debug = format!("{diagnostic:?}");
                    assert!(!debug.contains("Private User"));
                    assert!(!debug.contains("123456"));
                    assert!(debug.contains("operation failed") || !expected.contains("operation"));
                }
                _ => panic!("expected a remote error"),
            }
        }
    }

    #[test]
    fn remote_error_redacts_complete_sensitive_header_values() {
        for (message, expected, secrets) in [
            (
                "Authorization: Basic basic-credential",
                "Authorization: [REDACTED]",
                &["basic-credential"][..],
            ),
            (
                "Authorization: \"Basic quoted-credential\" trailing-credential",
                "Authorization: [REDACTED]",
                &["quoted-credential", "trailing-credential"][..],
            ),
            (
                "Cookie: first=one; second=two",
                "Cookie: [REDACTED]",
                &["first=one", "second=two"][..],
            ),
            (
                "Set-Cookie: session=one; token=two",
                "Set-Cookie: [REDACTED]",
                &["session=one", "token=two"][..],
            ),
        ] {
            let message = IncomingMessage::parse(json!({
                "id": 7,
                "error": {"code": -32000, "message": message}
            }))
            .unwrap();

            match message {
                IncomingMessage::Error { diagnostic, .. } => {
                    assert_eq!(diagnostic.message.as_deref(), Some(expected));
                    let debug = format!("{diagnostic:?}");
                    for secret in secrets {
                        assert!(!debug.contains(secret));
                    }
                }
                _ => panic!("expected a remote error"),
            }
        }
    }

    #[test]
    fn remote_error_redacts_markers_split_by_terminal_controls() {
        for (message, expected, secret) in [
            (
                "pass\u{001b}[31mword=hunter2",
                "password=[REDACTED]",
                "hunter2",
            ),
            (
                "author\u{001b}[31mization: Basic authorization-secret",
                "authorization: [REDACTED]",
                "authorization-secret",
            ),
            (
                "co\u{001b}[31mokie: first=cookie-secret; second=another-secret",
                "cookie: [REDACTED]",
                "cookie-secret",
            ),
            (
                "Be\u{001b}[31marer bearer-secret",
                "Bearer [REDACTED]",
                "bearer-secret",
            ),
        ] {
            let message = IncomingMessage::parse(json!({
                "id": 7,
                "error": {"code": -32000, "message": message}
            }))
            .unwrap();

            match message {
                IncomingMessage::Error { diagnostic, .. } => {
                    assert_eq!(diagnostic.message.as_deref(), Some(expected));
                    assert!(!format!("{diagnostic:?}").contains(secret));
                }
                _ => panic!("expected a remote error"),
            }
        }
    }

    #[test]
    fn remote_error_handles_multibyte_text_around_every_redaction_path() {
        for (message, expected, secret) in [
            (
                "前前前前前 password=hunter2 后缀",
                "前前前前前 password=[REDACTED] 后缀",
                "hunter2",
            ),
            (
                "前前前前前 Authorization: Basic authorization-secret",
                "前前前前前 Authorization: [REDACTED]",
                "authorization-secret",
            ),
            (
                "前前前前前 Cookie: first=cookie-secret; second=another-secret",
                "前前前前前 Cookie: [REDACTED]",
                "cookie-secret",
            ),
            (
                "前前前前前 Bearer bearer-secret 后缀",
                "前前前前前 Bearer [REDACTED] 后缀",
                "bearer-secret",
            ),
            (
                "前前前前前 {\"token\": \"json-secret\"} 后缀",
                "前前前前前 {\"token\": \"[REDACTED]\"} 后缀",
                "json-secret",
            ),
        ] {
            let message = IncomingMessage::parse(json!({
                "id": 7,
                "error": {"code": -32000, "message": message}
            }))
            .unwrap();

            match message {
                IncomingMessage::Error { diagnostic, .. } => {
                    assert_eq!(diagnostic.message.as_deref(), Some(expected));
                    assert!(!format!("{diagnostic:?}").contains(secret));
                }
                _ => panic!("expected a remote error"),
            }
        }
    }

    #[test]
    fn remote_error_bounds_sanitized_text_to_2048_characters() {
        let message = IncomingMessage::parse(json!({
            "id": 7,
            "error": {
                "code": -32000,
                "message": format!("{} password=hunter2", "x".repeat(2_100)),
                "data": {"action": "y".repeat(2_100)}
            }
        }))
        .unwrap();

        match message {
            IncomingMessage::Error { diagnostic, .. } => {
                assert_eq!(diagnostic.message.unwrap().chars().count(), 2_048);
                assert_eq!(diagnostic.action.unwrap().chars().count(), 2_048);
            }
            _ => panic!("expected a remote error"),
        }
    }

    #[test]
    fn remote_error_keeps_real_catalyst_credential_codes() {
        for expected in [
            "CATALYST_CREDENTIAL_MISSING",
            "CATALYST_CREDENTIAL_REJECTED",
            "CATALYST_CREDENTIAL_STORE_UNAVAILABLE",
            "CATALYST_CREDENTIAL_VALIDATION_FAILED",
        ] {
            let message = IncomingMessage::parse(json!({
                "id": 7,
                "error": {"code": -32000, "data": {"code": expected}}
            }))
            .unwrap();
            match message {
                IncomingMessage::Error { diagnostic, .. } => {
                    assert_eq!(diagnostic.code.as_deref(), Some(expected));
                }
                _ => panic!("expected a remote error"),
            }
        }
    }

    #[test]
    fn native_turn_lifecycle_errors_map_only_to_safe_stable_codes() {
        for (error, expected) in [
            (
                json!({"code": -32600, "message": "no active turn to steer"}),
                "turn_no_active",
            ),
            (
                json!({"code": -32600, "message": "no active turn to interrupt"}),
                "turn_no_active",
            ),
            (
                json!({
                    "code": -32600,
                    "message": "expected active turn id `turn-old` but found `turn-new`"
                }),
                "turn_active_changed",
            ),
            (
                json!({
                    "code": -32600,
                    "message": "cannot steer a compact turn",
                    "data": {
                        "codexErrorInfo": {
                            "type": "activeTurnNotSteerable",
                            "turnKind": "compact"
                        }
                    }
                }),
                "active_turn_not_steerable",
            ),
        ] {
            let message = IncomingMessage::parse(json!({
                "id": 7,
                "error": error,
            }))
            .unwrap();
            match message {
                IncomingMessage::Error { diagnostic, .. } => {
                    assert_eq!(diagnostic.code.as_deref(), Some(expected));
                }
                _ => panic!("expected a remote error"),
            }
        }
    }

    #[test]
    fn similar_turn_errors_do_not_gain_a_stable_code() {
        for error in [
            json!({"code": -32600, "message": "no active turn to steer now"}),
            json!({"code": -32600, "message": "expected turn mismatch"}),
            json!({
                "code": -32600,
                "message": "cannot steer",
                "data": {"codexErrorInfo": {"type": "somethingElse"}}
            }),
        ] {
            let message = IncomingMessage::parse(json!({"id": 7, "error": error})).unwrap();
            match message {
                IncomingMessage::Error { diagnostic, .. } => assert!(diagnostic.code.is_none()),
                _ => panic!("expected a remote error"),
            }
        }
    }
}

//! Shared JSON-field validation with Qwen's existing unsupported-request diagnostics.

use catalyst_provider_core::error::CatalystError;
use catalyst_provider_core::error::CatalystResult;
use catalyst_provider_core::error::DIRECT_RESPONSES_REQUEST_UNSUPPORTED;
use serde_json::Map;
use serde_json::Value;

pub(super) fn reject_unknown(
    object: &Map<String, Value>,
    allowed: &[&str],
    prefix: &str,
) -> CatalystResult<()> {
    if let Some(field) = object
        .keys()
        .find(|field| !allowed.contains(&field.as_str()))
    {
        let path = if prefix.is_empty() {
            field.to_string()
        } else {
            format!("{prefix}.{field}")
        };
        return Err(unsupported(&path, "is not supported"));
    }
    Ok(())
}

pub(super) fn object(value: Value, path: &str) -> CatalystResult<Map<String, Value>> {
    value
        .as_object()
        .cloned()
        .ok_or_else(|| unsupported(path, "must be a JSON object"))
}

pub(super) fn reject_if_non_null(root: &Map<String, Value>, field: &str) -> CatalystResult<()> {
    if root.get(field).is_some_and(|value| !value.is_null()) {
        return Err(unsupported(field, "is not supported"));
    }
    Ok(())
}

pub(super) fn strip_false_or_reject_true(
    root: &mut Map<String, Value>,
    field: &str,
) -> CatalystResult<()> {
    strip_false_or_reject_true_path(root, field, "")
}

fn strip_false_or_reject_true_path(
    root: &mut Map<String, Value>,
    field: &str,
    prefix: &str,
) -> CatalystResult<()> {
    if let Some(value) = root.remove(field)
        && !value.is_null()
        && value != Value::Bool(false)
    {
        let path = if prefix.is_empty() {
            field.to_string()
        } else {
            format!("{prefix}.{field}")
        };
        return Err(unsupported(&path, "true is not supported"));
    }
    Ok(())
}

pub(super) fn strip_object_or_null(
    root: &mut Map<String, Value>,
    field: &str,
) -> CatalystResult<()> {
    if let Some(value) = root.remove(field)
        && !value.is_null()
        && !value.is_object()
    {
        return Err(unsupported(field, "must be an object"));
    }
    Ok(())
}

pub(super) fn validate_optional_string(
    root: &Map<String, Value>,
    field: &str,
) -> CatalystResult<()> {
    if root.get(field).is_some_and(|value| !value.is_string()) {
        return Err(unsupported(field, "must be a string"));
    }
    Ok(())
}

pub(super) fn unsupported(path: &str, reason: &str) -> CatalystError {
    CatalystError::new(
        DIRECT_RESPONSES_REQUEST_UNSUPPORTED,
        format!("Qwen request is not supported: {path} {reason}."),
        Some("Adjust the request or choose another model.".to_string()),
    )
}

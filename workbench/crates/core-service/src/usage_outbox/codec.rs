use catalyst_codex_runtime_client::{UsageClientPlatform, UsageEvent};

use super::store::UsageOutboxError;

pub(super) fn to_i64_opt(value: Option<u64>) -> Result<Option<i64>, UsageOutboxError> {
    value.map(to_i64).transpose()
}

fn row_u64_opt(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<Option<u64>> {
    row.get::<_, Option<i64>>(index)?
        .map(|value| u64::try_from(value).map_err(|_| invalid_sql_value()))
        .transpose()
}

pub(super) fn row_event(row: &rusqlite::Row<'_>) -> rusqlite::Result<UsageEvent> {
    Ok(UsageEvent {
        event_id: row.get(0)?,
        schema_version: row.get(1)?,
        occurred_at: row.get(2)?,
        installation_id: row.get(3)?,
        client_platform: match row.get::<_, String>(4)?.as_str() {
            "windows-x64" => UsageClientPlatform::WindowsX64,
            "macos-arm64" => UsageClientPlatform::MacosArm64,
            _ => return Err(invalid_sql_value()),
        },
        desktop_version: row.get(5)?,
        provider_id: row.get(6)?,
        requested_model_id: row.get(7)?,
        effective_model_id: row.get(8)?,
        input_tokens: row_u64(row, 9)?,
        cached_input_tokens: row_u64(row, 10)?,
        uncached_input_tokens: row_u64(row, 11)?,
        output_tokens: row_u64(row, 12)?,
        reasoning_output_tokens: row_u64(row, 13)?,
        call_count: row_u64_opt(row, 14)?,
        max_call_input_tokens: row_u64_opt(row, 15)?,
        max_active_context_tokens: row_u64_opt(row, 16)?,
        cache_reset_count: row_u64_opt(row, 17)?,
        max_call_gap_ms: row_u64_opt(row, 18)?,
        cache_detail_available: row_bool_opt(row, 19)?,
        reasoning_detail_available: row_bool_opt(row, 20)?,
    })
}

fn row_bool_opt(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<Option<bool>> {
    row.get::<_, Option<i64>>(index)?
        .map(|value| match value {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(invalid_sql_value()),
        })
        .transpose()
}

pub(super) fn validate_event(event: &UsageEvent) -> Result<(), UsageOutboxError> {
    chrono::DateTime::parse_from_rfc3339(&event.occurred_at)
        .map_err(|_| UsageOutboxError::InvalidData)?;
    let shape_present = event.call_count.is_some()
        && event.max_call_input_tokens.is_some()
        && event.max_active_context_tokens.is_some()
        && event.cache_reset_count.is_some()
        && event.max_call_gap_ms.is_some();
    let shape_absent = event.call_count.is_none()
        && event.max_call_input_tokens.is_none()
        && event.max_active_context_tokens.is_none()
        && event.cache_reset_count.is_none()
        && event.max_call_gap_ms.is_none();
    let availability_present =
        event.cache_detail_available.is_some() && event.reasoning_detail_available.is_some();
    let availability_absent =
        event.cache_detail_available.is_none() && event.reasoning_detail_available.is_none();
    let valid_shape = match event.schema_version {
        1 => shape_absent && availability_absent,
        2 => shape_present && availability_absent,
        3 => shape_present && availability_present,
        _ => false,
    };
    if !valid_shape
        || !uuid_like(&event.event_id)
        || !uuid_like(&event.installation_id)
        || event.cached_input_tokens > event.input_tokens
        || event.uncached_input_tokens != event.input_tokens - event.cached_input_tokens
        || !identifier(&event.provider_id, 64)
        || !identifier(&event.requested_model_id, 128)
        || !identifier(&event.effective_model_id, 128)
        || semver::Version::parse(&event.desktop_version).is_err()
        || [
            event.input_tokens,
            event.cached_input_tokens,
            event.uncached_input_tokens,
            event.output_tokens,
            event.reasoning_output_tokens,
        ]
        .into_iter()
        .any(|value| value > i64::MAX as u64)
    {
        return Err(UsageOutboxError::InvalidData);
    }
    Ok(())
}

pub(super) fn batch_bytes(events: &[UsageEvent]) -> Result<usize, UsageOutboxError> {
    Ok(serde_json::to_vec(&serde_json::json!({"events": events}))?.len())
}

pub(super) fn platform_name(platform: UsageClientPlatform) -> &'static str {
    match platform {
        UsageClientPlatform::WindowsX64 => "windows-x64",
        UsageClientPlatform::MacosArm64 => "macos-arm64",
    }
}

pub(super) fn to_i64(value: u64) -> Result<i64, UsageOutboxError> {
    i64::try_from(value).map_err(|_| UsageOutboxError::InvalidData)
}

pub(super) fn from_i64(value: i64) -> Result<u64, UsageOutboxError> {
    u64::try_from(value).map_err(|_| UsageOutboxError::InvalidData)
}

fn invalid_sql_value() -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        4,
        rusqlite::types::Type::Text,
        Box::new(UsageOutboxError::InvalidData),
    )
}

fn row_u64(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<u64> {
    let value = row.get::<_, i64>(index)?;
    u64::try_from(value).map_err(|_| {
        rusqlite::Error::FromSqlConversionFailure(
            index,
            rusqlite::types::Type::Integer,
            Box::new(UsageOutboxError::InvalidData),
        )
    })
}

pub(super) fn uuid_like(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if [8, 13, 18, 23].contains(&index) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

fn identifier(value: &str, maximum: usize) -> bool {
    !value.is_empty()
        && value.len() <= maximum
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:/-".contains(&byte))
}

use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};

pub const USAGE_SCHEMA_VERSION: u16 = 3;
pub const MAX_USAGE_EVENTS_PER_BATCH: usize = 100;
pub const MAX_USAGE_BATCH_BYTES: usize = 256 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ClientPlatform {
    WindowsX64,
    MacosArm64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ModelUsageEvent {
    pub schema_version: u16,
    pub event_id: String,
    pub occurred_at: String,
    pub installation_id: String,
    pub client_platform: ClientPlatform,
    pub desktop_version: String,
    pub provider_id: String,
    pub requested_model_id: String,
    pub effective_model_id: String,
    pub input_tokens: u64,
    pub cached_input_tokens: u64,
    pub uncached_input_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_output_tokens: u64,
    /// Shape of the turn, present only on schema 2. A turn's token totals cannot say
    /// whether its spend came from a few large calls or many small ones, whether the
    /// context was rewritten part-way, or whether any single call crossed a vendor's
    /// long-context tier -- and each changes what the turn cost. Optional rather than
    /// defaulted: a schema-1 turn has an unknown shape, not a shape of all zeroes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_call_input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_active_context_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_reset_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_call_gap_ms: Option<u64>,
    /// Whether the provider response exposes the corresponding token detail. These
    /// are schema-3 fields: false means unavailable, not a measured zero.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_detail_available: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_detail_available: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct UsageEventsBatchRequest {
    pub events: Vec<ModelUsageEvent>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct UsageEventRejection {
    pub event_id: String,
    pub code: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct UsageEventsBatchResponse {
    pub accepted: Vec<String>,
    pub duplicate: Vec<String>,
    pub rejected: Vec<UsageEventRejection>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct UsageValidationError;

impl ModelUsageEvent {
    pub fn validate(&self, now: DateTime<Utc>) -> Result<(), UsageValidationError> {
        let occurred_at = DateTime::parse_from_rfc3339(&self.occurred_at)
            .map_err(|_| UsageValidationError)?
            .with_timezone(&Utc);
        let shape_present = self.call_count.is_some()
            && self.max_call_input_tokens.is_some()
            && self.max_active_context_tokens.is_some()
            && self.cache_reset_count.is_some()
            && self.max_call_gap_ms.is_some();
        let shape_absent = self.call_count.is_none()
            && self.max_call_input_tokens.is_none()
            && self.max_active_context_tokens.is_none()
            && self.cache_reset_count.is_none()
            && self.max_call_gap_ms.is_none();
        let availability_present =
            self.cache_detail_available.is_some() && self.reasoning_detail_available.is_some();
        let availability_absent =
            self.cache_detail_available.is_none() && self.reasoning_detail_available.is_none();
        let valid_shape = match self.schema_version {
            1 => shape_absent && availability_absent,
            2 => shape_present && availability_absent,
            USAGE_SCHEMA_VERSION => shape_present && availability_present,
            _ => false,
        };
        if !valid_shape
            || !uuid_like(&self.event_id)
            || !uuid_like(&self.installation_id)
            || semver::Version::parse(&self.desktop_version).is_err()
            || !identifier(&self.provider_id, 64)
            || !identifier(&self.requested_model_id, 128)
            || !identifier(&self.effective_model_id, 128)
            || self.cached_input_tokens > self.input_tokens
            || self.uncached_input_tokens != self.input_tokens - self.cached_input_tokens
            || occurred_at > now + Duration::minutes(5)
            || occurred_at < now - Duration::days(30)
        {
            return Err(UsageValidationError);
        }
        Ok(())
    }
}

impl UsageEventsBatchRequest {
    pub fn validate(&self, now: DateTime<Utc>) -> Result<(), UsageValidationError> {
        if self.events.is_empty() || self.events.len() > MAX_USAGE_EVENTS_PER_BATCH {
            return Err(UsageValidationError);
        }
        let mut event_ids = std::collections::HashSet::with_capacity(self.events.len());
        for event in &self.events {
            event.validate(now)?;
            if !event_ids.insert(event.event_id.as_str()) {
                return Err(UsageValidationError);
            }
        }
        Ok(())
    }
}

fn identifier(value: &str, maximum: usize) -> bool {
    !value.is_empty()
        && value.len() <= maximum
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:/-".contains(&byte))
}

fn uuid_like(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if [8, 13, 18, 23].contains(&index) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

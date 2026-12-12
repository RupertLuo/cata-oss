use serde::{Deserialize, Serialize};

use crate::{CodexRuntimeSession, SessionError};

pub const MAX_USAGE_EVENTS_PER_BATCH: usize = 100;
pub const MAX_USAGE_BATCH_BYTES: usize = 256 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum UsageClientPlatform {
    WindowsX64,
    MacosArm64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UsageEvent {
    pub schema_version: u16,
    pub event_id: String,
    pub occurred_at: String,
    pub installation_id: String,
    pub client_platform: UsageClientPlatform,
    pub desktop_version: String,
    pub provider_id: String,
    pub requested_model_id: String,
    pub effective_model_id: String,
    pub input_tokens: u64,
    pub cached_input_tokens: u64,
    pub uncached_input_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_output_tokens: u64,
    /// Shape of the turn — present on schema 2, absent on schema 1.
    ///
    /// A turn's totals cannot say whether the spend came from a few huge calls or many small ones,
    /// whether the context was rewritten part-way, or whether any single call crossed a vendor's
    /// long-context tier, and those decide what the turn cost and why. Skipped when absent rather
    /// than sent as zero: the server stores NULL for "this client could not describe the shape",
    /// and a zero would claim the turn made no calls at all.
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_detail_available: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_detail_available: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UsageEventRejection {
    pub event_id: String,
    pub code: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UsageSubmitResponse {
    pub accepted: Vec<String>,
    pub duplicate: Vec<String>,
    pub rejected: Vec<UsageEventRejection>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UsageSubmitParams<'a> {
    events: &'a [UsageEvent],
}

impl CodexRuntimeSession {
    pub async fn submit_usage_events(
        &self,
        events: Vec<UsageEvent>,
    ) -> Result<UsageSubmitResponse, SessionError> {
        if events.is_empty() || events.len() > MAX_USAGE_EVENTS_PER_BATCH {
            return Err(SessionError::InvalidResponse);
        }
        let params = UsageSubmitParams { events: &events };
        let value = serde_json::to_value(&params).map_err(|_| SessionError::InvalidResponse)?;
        if serde_json::to_vec(&value)
            .map_err(|_| SessionError::InvalidResponse)?
            .len()
            > MAX_USAGE_BATCH_BYTES
        {
            return Err(SessionError::InvalidResponse);
        }
        let response = self
            .client
            .request("catalyst/usage/events/submit", value)
            .await?;
        serde_json::from_value(response).map_err(|_| SessionError::InvalidResponse)
    }
}

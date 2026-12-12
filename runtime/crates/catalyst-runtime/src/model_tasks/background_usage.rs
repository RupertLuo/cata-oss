//! Shared usage contract for auxiliary model tasks; durable delivery belongs to the host.
use serde_json::Value;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BackgroundUsageDraft {
    pub provider_id: String,
    pub requested_model_id: String,
    pub effective_model_id: String,
    pub input_tokens: u64,
    pub cached_input_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_output_tokens: u64,
    pub call_count: u64,
    pub max_call_input_tokens: u64,
    pub max_active_context_tokens: u64,
    pub cache_reset_count: u64,
    pub max_call_gap_ms: u64,
    pub cache_detail_available: bool,
    pub reasoning_detail_available: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct BackgroundUsageRecordError;

pub trait BackgroundUsageRecorder: std::fmt::Debug + Send + Sync {
    fn record(&self, draft: BackgroundUsageDraft) -> Result<(), BackgroundUsageRecordError>;
}

pub(super) fn usage_draft(response: &Value, model: &str) -> Option<BackgroundUsageDraft> {
    let usage = response.get("usage")?;
    let input_tokens = usage.get("input_tokens")?.as_u64()?;
    let output_tokens = usage.get("output_tokens")?.as_u64()?;
    Some(BackgroundUsageDraft {
        provider_id: model.split_once('/')?.0.to_string(),
        requested_model_id: model.to_string(),
        effective_model_id: model.to_string(),
        input_tokens,
        cached_input_tokens: 0,
        output_tokens,
        reasoning_output_tokens: 0,
        call_count: 1,
        max_call_input_tokens: input_tokens,
        max_active_context_tokens: input_tokens,
        cache_reset_count: 0,
        max_call_gap_ms: 0,
        cache_detail_available: false,
        reasoning_detail_available: false,
    })
}

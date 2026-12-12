//! Product request capabilities and budgets consumed by native Codex orchestration.
//! Runtime selects policy values; Codex owns incremental state, retry execution and cancellation.
use crate::provider_registry::{ProviderRegistry, ProviderTransport};
use codex_core::ModelRuntimePolicy;
use std::collections::HashMap;

pub fn build_model_runtime_policies(
    registry: &ProviderRegistry,
) -> HashMap<String, ModelRuntimePolicy> {
    registry
        .active_models()
        .map(|model| {
            let provider = registry
                .provider(&model.provider_id)
                .expect("registry validation guarantees a model provider");
            let direct_policy_id = match &provider.transport {
                ProviderTransport::DirectResponses { policy_id } => Some(policy_id.as_str()),
                ProviderTransport::Adapter { .. } => None,
            };
            let policy = match direct_policy_id {
                Some(crate::qwen::POLICY_ID) => ModelRuntimePolicy {
                    supports_http_incremental_requests: true,
                    relocates_tool_output_images: true,
                    max_request_body_bytes: Some(crate::qwen::QWEN_MAX_REQUEST_BODY_BYTES as u64),
                    supports_parallel_tool_calls: Some(false),
                },
                Some(crate::deepseek::POLICY_ID) => ModelRuntimePolicy {
                    max_request_body_bytes: Some(crate::deepseek::MAX_REQUEST_BODY_BYTES as u64),
                    ..Default::default()
                },
                _ => ModelRuntimePolicy::default(),
            };
            (model.id.to_string(), policy)
        })
        .collect()
}

/// Reconnect attempts for a dropped model stream.
///
/// Core sleeps `200ms * 2^(n-1)` before attempt `n`, so `N` attempts span
/// `200ms * (2^N - 1)`: the stock 5 covers only ~6s. Connection failures on the routes Catalyst
/// reaches are bursty rather than independent — a measured ~10% per-connection failure rate arrives
/// in multi-second clusters — so every attempt inside a 6s window tends to fail together and the
/// turn dies with nothing to show. 7 stretches the window to ~25s, which rides out those bursts.
/// Raising it further mostly makes a genuine outage take longer to report: attempt 8 alone would
/// add 25s.
pub(super) const STREAM_MAX_RETRIES: u64 = 7;

/// Per-tool-output truncation budget, in tokens.
///
/// This is the last line of defence against a single tool output overflowing the
/// context window on its own, so it MUST stay well below that window. It used to
/// be `context_window` itself, which made the clamp a no-op: the consumer in
/// `context_manager::history` multiplies the policy by 1.2 before applying it, so
/// one output was allowed to be 120% of the entire window. A single unpaginated
/// `market_data.query` (5.5k rows, ~840 KB) sailed through untouched and wedged
/// the session — every later request, including compaction, was over the window
/// and died as `responseStreamDisconnected`.
///
/// Sized against what well-behaved tools already emit so this only catches the
/// outliers: `exec_command` self-limits to 10k tokens (~40 KB) and a single
/// `catalyst_web` page to 100 KB, both of which fit under the smallest budget
/// here once the 1.2 serialization multiplier is applied.
///
/// Note the budget is spent in bytes at ~4 bytes/token, which under-counts CJK
/// (a Chinese character is 3 bytes but roughly 1 token), so the effective
/// allowance on Chinese content is ~3x looser than the nominal figure. Keep
/// these numbers conservative to absorb that.
const TOOL_OUTPUT_TOKENS_MIN: i64 = 16_000;
const TOOL_OUTPUT_TOKENS_MAX: i64 = 48_000;
const TOOL_OUTPUT_CONTEXT_WINDOW_DIVISOR: i64 = 8;

/// Cap one tool output at 1/8 of the window, bounded so neither a small nor a
/// very large window produces an absurd budget.
pub(super) fn tool_output_truncation_limit(context_window: i64) -> i64 {
    (context_window / TOOL_OUTPUT_CONTEXT_WINDOW_DIVISOR)
        .clamp(TOOL_OUTPUT_TOKENS_MIN, TOOL_OUTPUT_TOKENS_MAX)
}

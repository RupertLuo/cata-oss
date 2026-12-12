use std::collections::BTreeMap;

use super::catalog::{CanonicalModelCatalog, ModelIdentity, UsageDetailCapabilities};
use super::event::{
    ModelUsageAccountingStats, ModelUsageEventDraft, ModelUsageIdentity, TokenUsageCounters,
    TokenUsageObservation, TurnShape,
};

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
struct UsageTotals {
    input_tokens: u64,
    cached_input_tokens: u64,
    output_tokens: u64,
    reasoning_output_tokens: u64,
}

impl UsageTotals {
    fn from_counters(counters: TokenUsageCounters) -> Self {
        Self {
            input_tokens: nonnegative(counters.input_tokens),
            cached_input_tokens: nonnegative(counters.cached_input_tokens),
            output_tokens: nonnegative(counters.output_tokens),
            reasoning_output_tokens: nonnegative(counters.reasoning_output_tokens),
        }
    }

    fn add(self, other: Self) -> Self {
        Self {
            input_tokens: self.input_tokens.saturating_add(other.input_tokens),
            cached_input_tokens: self
                .cached_input_tokens
                .saturating_add(other.cached_input_tokens),
            output_tokens: self.output_tokens.saturating_add(other.output_tokens),
            reasoning_output_tokens: self
                .reasoning_output_tokens
                .saturating_add(other.reasoning_output_tokens),
        }
    }

    fn sub(self, other: Self) -> Self {
        Self {
            input_tokens: self.input_tokens.saturating_sub(other.input_tokens),
            cached_input_tokens: self
                .cached_input_tokens
                .saturating_sub(other.cached_input_tokens),
            output_tokens: self.output_tokens.saturating_sub(other.output_tokens),
            reasoning_output_tokens: self
                .reasoning_output_tokens
                .saturating_sub(other.reasoning_output_tokens),
        }
    }

    /// True when any component sits below `reference`.
    fn regressed_from(self, reference: Self) -> bool {
        self.input_tokens < reference.input_tokens
            || self.cached_input_tokens < reference.cached_input_tokens
            || self.output_tokens < reference.output_tokens
            || self.reasoning_output_tokens < reference.reasoning_output_tokens
    }
}

/// A turn's usage is the distance its thread's cumulative counters travel while the
/// turn is open, mirroring how the runtime bills a turn internally.
///
/// The baseline cannot be read off `turn/started` — the cumulative counters are only
/// carried by usage notifications, and the first one for a turn already includes that
/// turn's first model call. So the baseline is recovered from that first notification
/// by backing its own call out of the cumulative value. That keeps a turn
/// self-contained: no cross-turn state to seed, and nothing to get wrong when a
/// resumed thread replays historical totals before the turn opens.
#[derive(Clone, Debug)]
struct ActiveTurnUsage {
    /// Absent while the thread has not said which model it is on.
    ///
    /// `thread/started` carries the model as an optional field and does not always fill it, so a
    /// turn can begin before anything knows. Registering without one and filling it in when
    /// `thread/settings/updated` arrives keeps the turn's usage; refusing to register lost it, and
    /// lost it silently — the only warning came at completion and blamed the turn rather than the
    /// missing model.
    requested: Option<ModelIdentity>,
    effective: Option<ModelIdentity>,
    /// Cumulative counters as of the start of the open accounting segment.
    baseline: Option<UsageTotals>,
    /// Usage banked from segments already closed by a cumulative-counter reset.
    settled: UsageTotals,
    /// Cumulative counters at the most recent observation.
    latest: UsageTotals,
    observed: bool,
    shape: TurnShape,
    /// Wall-clock of the previous observation, for measuring the gap to the next one.
    last_observed_at_ms: Option<u64>,
}

impl ActiveTurnUsage {
    fn billable(&self) -> UsageTotals {
        match self.baseline {
            Some(baseline) => self.settled.add(self.latest.sub(baseline)),
            None => self.settled,
        }
    }
}

pub struct ModelUsageAccumulator {
    identity: Option<ModelUsageIdentity>,
    catalog: CanonicalModelCatalog,
    threads: BTreeMap<String, ModelIdentity>,
    turns: BTreeMap<(String, String), ActiveTurnUsage>,
    finalized: Vec<ModelUsageEventDraft>,
    stats: ModelUsageAccountingStats,
}

impl ModelUsageAccumulator {
    pub fn new(identity: ModelUsageIdentity) -> Self {
        Self {
            identity: Some(identity),
            catalog: CanonicalModelCatalog::default(),
            threads: BTreeMap::new(),
            turns: BTreeMap::new(),
            finalized: Vec::new(),
            stats: ModelUsageAccountingStats::default(),
        }
    }

    pub fn disabled() -> Self {
        Self {
            identity: None,
            catalog: CanonicalModelCatalog::default(),
            threads: BTreeMap::new(),
            turns: BTreeMap::new(),
            finalized: Vec::new(),
            stats: ModelUsageAccountingStats::default(),
        }
    }

    pub fn stats(&self) -> ModelUsageAccountingStats {
        self.stats
    }

    pub fn register_catalog(&mut self, catalog: CanonicalModelCatalog) {
        self.catalog = catalog;
    }

    pub fn thread_started(
        &mut self,
        thread_id: impl Into<String>,
        provider_id: impl Into<String>,
        model_id: impl Into<String>,
    ) {
        self.threads.insert(
            thread_id.into(),
            ModelIdentity {
                provider_id: provider_id.into(),
                model_id: model_id.into(),
            },
        );
    }

    pub fn thread_model_updated(
        &mut self,
        thread_id: &str,
        provider_id: impl Into<String>,
        model_id: impl Into<String>,
    ) {
        let identity = ModelIdentity {
            provider_id: provider_id.into(),
            model_id: model_id.into(),
        };
        self.threads.insert(thread_id.to_string(), identity.clone());
        for ((active_thread_id, _), turn) in &mut self.turns {
            if active_thread_id == thread_id {
                // A turn that started before the model was known has neither; one that started
                // after has a requested model and is being told what it actually ran on.
                turn.requested.get_or_insert_with(|| identity.clone());
                turn.effective = Some(identity.clone());
            }
        }
    }

    pub fn turn_started(&mut self, thread_id: &str, turn_id: &str) {
        let model = self.threads.get(thread_id).cloned();
        self.turns
            .entry((thread_id.into(), turn_id.into()))
            .or_insert(ActiveTurnUsage {
                requested: model.clone(),
                effective: model,
                baseline: None,
                settled: UsageTotals::default(),
                latest: UsageTotals::default(),
                observed: false,
                shape: TurnShape::default(),
                last_observed_at_ms: None,
            });
    }

    pub fn observe(&mut self, thread_id: &str, turn_id: &str, usage: TokenUsageObservation) {
        let Some(turn) = self.turns.get_mut(&(thread_id.into(), turn_id.into())) else {
            return;
        };
        turn.shape.call_count += 1;
        turn.shape.max_call_input_tokens = turn
            .shape
            .max_call_input_tokens
            .max(nonnegative(usage.call.input_tokens));
        turn.shape.max_active_context_tokens = turn
            .shape
            .max_active_context_tokens
            .max(usage.active_context_tokens.map_or(0, nonnegative));
        if let (Some(previous_at), Some(now)) = (turn.last_observed_at_ms, usage.observed_at_ms) {
            turn.shape.max_call_gap_ms = turn
                .shape
                .max_call_gap_ms
                .max(now.saturating_sub(previous_at));
        }
        if usage.observed_at_ms.is_some() {
            turn.last_observed_at_ms = usage.observed_at_ms;
        }
        let cumulative = UsageTotals::from_counters(usage.cumulative);
        // Back this call out of the running total to recover where the segment began.
        // Saturating, so a runtime reporting a `call` larger than its own `cumulative`
        // floors the baseline at zero instead of wrapping.
        let opening = cumulative.sub(UsageTotals::from_counters(usage.call));
        let previous = turn.latest;
        match turn.baseline {
            None => turn.baseline = Some(opening),
            // The running total only moves backwards when a compaction rewrites it.
            // Bank what the closed segment earned and restart against the new series.
            Some(baseline) if cumulative.regressed_from(previous) => {
                turn.settled = turn.settled.add(previous.sub(baseline));
                turn.baseline = Some(opening);
                // This branch already knows the context was rewritten; recording it is
                // what turns "the totals look odd" into "it compacted eleven times".
                turn.shape.cache_reset_count += 1;
            }
            Some(_) => {}
        }
        turn.latest = cumulative;
        turn.observed = true;
    }

    pub fn turn_completed(&mut self, thread_id: &str, turn_id: &str) -> bool {
        let Some(turn) = self.turns.remove(&(thread_id.into(), turn_id.into())) else {
            self.stats.dropped_untracked_turn += 1;
            tracing::warn!(
                thread_id,
                turn_id,
                dropped = self.stats.dropped_turns(),
                "usage drop: turn was never registered"
            );
            return false;
        };
        let Some(identity) = &self.identity else {
            self.stats.dropped_no_identity += 1;
            tracing::warn!(
                turn_id,
                dropped = self.stats.dropped_turns(),
                "usage drop: no session identity"
            );
            return false;
        };
        if !turn.observed {
            self.stats.dropped_no_usage_observed += 1;
            tracing::warn!(
                turn_id,
                dropped = self.stats.dropped_turns(),
                "usage drop: runtime reported no token usage for the turn"
            );
            return false;
        }
        // Falls back to whatever the thread is on now: a turn that began before the model was
        // announced still ran on one, and by the time it completes the thread has been told.
        let thread_model = self.threads.get(thread_id).cloned();
        let requested_identity = turn.requested.clone().or_else(|| thread_model.clone());
        let effective_identity = turn.effective.clone().or(thread_model);
        let (Some(requested_identity), Some(effective_identity)) =
            (requested_identity, effective_identity)
        else {
            self.stats.dropped_model_unknown += 1;
            tracing::warn!(
                thread_id,
                turn_id,
                dropped = self.stats.dropped_turns(),
                "usage drop: the thread never reported which model it was on"
            );
            return false;
        };
        let (Some(requested), Some(effective)) = (
            self.catalog.resolve(&requested_identity),
            self.catalog.resolve(&effective_identity),
        ) else {
            self.stats.dropped_model_not_in_catalog += 1;
            tracing::warn!(
                requested = %format_args!("{}/{}", requested_identity.provider_id, requested_identity.model_id),
                effective = %format_args!("{}/{}", effective_identity.provider_id, effective_identity.model_id),
                catalog_size = self.catalog.pairs.len(),
                dropped = self.stats.dropped_turns(),
                "usage drop: model is absent from the provider catalog"
            );
            return false;
        };
        let totals = turn.billable();
        let detail_capabilities = UsageDetailCapabilities::for_provider(&effective.provider_id);
        let cached_input_tokens = totals.cached_input_tokens.min(totals.input_tokens);
        self.stats.accounted_turns += 1;
        tracing::info!(
            turn_id,
            model = %format_args!("{}/{}", effective.provider_id, effective.model_id),
            input_tokens = totals.input_tokens,
            cached_input_tokens,
            uncached_input_tokens = totals.input_tokens.saturating_sub(cached_input_tokens),
            output_tokens = totals.output_tokens,
            reasoning_output_tokens = totals.reasoning_output_tokens,
            "turn usage finalized"
        );
        self.finalized.push(ModelUsageEventDraft {
            event_id: None,
            occurred_at: chrono::Utc::now().to_rfc3339(),
            installation_id: identity.installation_id.clone(),
            client_platform: identity.client_platform,
            desktop_version: identity.desktop_version.clone(),
            provider_id: effective.provider_id,
            requested_model_id: requested.model_id,
            effective_model_id: effective.model_id,
            input_tokens: totals.input_tokens,
            cached_input_tokens,
            uncached_input_tokens: totals.input_tokens.saturating_sub(cached_input_tokens),
            output_tokens: totals.output_tokens,
            reasoning_output_tokens: totals.reasoning_output_tokens,
            cache_detail_available: detail_capabilities.cache,
            reasoning_detail_available: detail_capabilities.reasoning,
            shape: turn.shape,
        });
        true
    }

    pub fn drain_finalized(&mut self) -> Vec<ModelUsageEventDraft> {
        std::mem::take(&mut self.finalized)
    }

    pub fn clear_session(&mut self) {
        self.catalog = CanonicalModelCatalog::default();
        self.threads.clear();
        self.turns.clear();
        self.finalized.clear();
        // `stats` deliberately survives: an account switch is one of the moments that
        // produces drops, and resetting the tally here would erase the evidence.
    }

    pub(crate) fn restore_finalized(&mut self, mut drafts: Vec<ModelUsageEventDraft>) {
        drafts.append(&mut self.finalized);
        self.finalized = drafts;
    }

    pub(crate) fn has_finalized(&self) -> bool {
        !self.finalized.is_empty()
    }
}

fn nonnegative(value: i64) -> u64 {
    u64::try_from(value).unwrap_or(0)
}

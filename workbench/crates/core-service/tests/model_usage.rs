use catalyst_core_service::{
    CanonicalModelCatalog, ModelUsageAccumulator, ModelUsageIdentity, TokenUsageCounters,
    TokenUsageObservation, UsageClientPlatform,
};
use catalyst_protocol::{
    CredentialStatus, ModelProviderSnapshot, ModelSnapshot, ProviderListResponse,
};

fn identity() -> ModelUsageIdentity {
    ModelUsageIdentity {
        installation_id: "11111111-1111-4111-8111-111111111111".into(),
        client_platform: UsageClientPlatform::WindowsX64,
        desktop_version: "0.1.4".into(),
    }
}

fn catalog() -> CanonicalModelCatalog {
    CanonicalModelCatalog::from_provider_list(&ProviderListResponse {
        default_model: "deepseek-chat".into(),
        model_providers: vec![ModelProviderSnapshot {
            id: "deepseek".into(),
            display_name: "DeepSeek".into(),
            selectable: true,
            credential_status: CredentialStatus::Managed,
            models: vec![
                ModelSnapshot {
                    id: "deepseek-chat".into(),
                    display_name: "DeepSeek Chat".into(),
                    supported_reasoning_efforts: Vec::new(),
                    default_reasoning_effort: None,
                },
                ModelSnapshot {
                    id: "deepseek-reasoner".into(),
                    display_name: "DeepSeek Reasoner".into(),
                    supported_reasoning_efforts: Vec::new(),
                    default_reasoning_effort: None,
                },
            ],
        }],
        search_services: Vec::new(),
    })
}

fn counters(input: i64, cached: i64, output: i64, reasoning: i64) -> TokenUsageCounters {
    TokenUsageCounters {
        input_tokens: input,
        cached_input_tokens: cached,
        output_tokens: output,
        reasoning_output_tokens: reasoning,
    }
}

/// One model call: what it burned, and the thread total it rolled into.
fn observation(call: TokenUsageCounters, cumulative: TokenUsageCounters) -> TokenUsageObservation {
    TokenUsageObservation {
        call,
        cumulative,
        active_context_tokens: None,
        observed_at_ms: None,
    }
}

/// The opening call on a fresh thread, where the running total is just this call.
fn first_call(input: i64, cached: i64, output: i64, reasoning: i64) -> TokenUsageObservation {
    let call = counters(input, cached, output, reasoning);
    observation(call, call)
}

#[test]
fn every_model_call_in_a_turn_is_billed_and_the_turn_finishes_once() {
    // Three calls in one turn. Each resends the whole conversation, so each one is
    // billed in full even though the input counts overlap heavily — the turn owes
    // 100 + 150 + 180, not the 180 of its largest call.
    let mut accumulator = ModelUsageAccumulator::new(identity());
    accumulator.register_catalog(catalog());
    accumulator.thread_started("thread-secret", "deepseek", "deepseek-chat");
    accumulator.turn_started("thread-secret", "turn-secret");

    // The thread already carried 500/100/60/10 from an earlier turn; that must not
    // land on this one.
    accumulator.observe(
        "thread-secret",
        "turn-secret",
        observation(counters(100, 20, 10, 2), counters(600, 120, 70, 12)),
    );
    accumulator.observe(
        "thread-secret",
        "turn-secret",
        observation(counters(150, 30, 20, 3), counters(750, 150, 90, 15)),
    );
    accumulator.observe(
        "thread-secret",
        "turn-secret",
        observation(counters(180, 40, 5, 1), counters(930, 190, 95, 16)),
    );
    accumulator.thread_model_updated("thread-secret", "deepseek", "deepseek-reasoner");

    assert!(accumulator.turn_completed("thread-secret", "turn-secret"));
    assert!(!accumulator.turn_completed("thread-secret", "turn-secret"));
    let events = accumulator.drain_finalized();
    assert_eq!(events.len(), 1);
    let event = &events[0];
    assert_eq!(event.provider_id, "deepseek");
    assert_eq!(event.requested_model_id, "deepseek-chat");
    assert_eq!(event.effective_model_id, "deepseek-reasoner");
    assert_eq!(event.input_tokens, 430);
    assert_eq!(event.cached_input_tokens, 90);
    assert_eq!(event.uncached_input_tokens, 340);
    assert_eq!(event.output_tokens, 35);
    assert_eq!(event.reasoning_output_tokens, 6);
    assert!(!event.cache_detail_available);
    assert!(!event.reasoning_detail_available);
    assert_eq!(event.installation_id, identity().installation_id);

    let encoded = serde_json::to_string(event).unwrap();
    for forbidden in ["thread-secret", "turn-secret", "prompt", "content", "path"] {
        assert!(!encoded.contains(forbidden));
    }
}

#[test]
fn qwen_events_declare_cache_and_reasoning_details_available() {
    let mut accumulator = ModelUsageAccumulator::new(identity());
    accumulator.register_catalog(CanonicalModelCatalog::from_provider_list(
        &ProviderListResponse {
            default_model: "qwen/qwen3.8-max".into(),
            model_providers: vec![ModelProviderSnapshot {
                id: "qwen".into(),
                display_name: "Qwen".into(),
                selectable: true,
                credential_status: CredentialStatus::Managed,
                models: vec![ModelSnapshot {
                    id: "qwen/qwen3.8-max".into(),
                    display_name: "Qwen 3.8 Max".into(),
                    supported_reasoning_efforts: Vec::new(),
                    default_reasoning_effort: None,
                }],
            }],
            search_services: Vec::new(),
        },
    ));
    accumulator.thread_started("thread", "qwen", "qwen/qwen3.8-max");
    accumulator.turn_started("thread", "turn");
    accumulator.observe("thread", "turn", first_call(100, 40, 10, 2));
    assert!(accumulator.turn_completed("thread", "turn"));

    let event = &accumulator.drain_finalized()[0];
    assert!(event.cache_detail_available);
    assert!(event.reasoning_detail_available);
}

#[test]
fn a_notification_replayed_without_a_new_model_call_is_not_billed_twice() {
    // Rate-limit refreshes re-emit the same usage payload. Reading the cumulative
    // series makes that naturally idempotent.
    let mut accumulator = ModelUsageAccumulator::new(identity());
    accumulator.register_catalog(catalog());
    accumulator.thread_started("thread", "deepseek", "deepseek-chat");
    accumulator.turn_started("thread", "turn");

    let call = observation(counters(100, 20, 10, 2), counters(100, 20, 10, 2));
    accumulator.observe("thread", "turn", call);
    accumulator.observe("thread", "turn", call);

    assert!(accumulator.turn_completed("thread", "turn"));
    let event = &accumulator.drain_finalized()[0];
    assert_eq!(event.input_tokens, 100);
    assert_eq!(event.output_tokens, 10);
}

#[test]
fn a_compaction_resetting_the_cumulative_counters_banks_the_usage_it_replaces() {
    // Compaction rewrites the thread's running total to the context-window size and
    // zeroes the components. Usage earned before that point still has to be billed.
    let mut accumulator = ModelUsageAccumulator::new(identity());
    accumulator.register_catalog(catalog());
    accumulator.thread_started("thread", "deepseek", "deepseek-chat");
    accumulator.turn_started("thread", "turn");

    accumulator.observe(
        "thread",
        "turn",
        observation(counters(100, 20, 10, 2), counters(100, 20, 10, 2)),
    );
    // Reset: the new series restarts from this call alone.
    accumulator.observe(
        "thread",
        "turn",
        observation(counters(40, 10, 5, 1), counters(40, 10, 5, 1)),
    );
    accumulator.observe(
        "thread",
        "turn",
        observation(counters(60, 15, 7, 2), counters(100, 25, 12, 3)),
    );

    assert!(accumulator.turn_completed("thread", "turn"));
    let event = &accumulator.drain_finalized()[0];
    assert_eq!(event.input_tokens, 200);
    assert_eq!(event.cached_input_tokens, 45);
    assert_eq!(event.uncached_input_tokens, 155);
    assert_eq!(event.output_tokens, 22);
    assert_eq!(event.reasoning_output_tokens, 5);
}

#[test]
fn gateway_provider_resolves_through_the_unique_catalog_model_id() {
    // Threads report the managed gateway as the provider while the catalog
    // groups models by vendor; the unique model id resolves to the canonical
    // vendor pair so the event is attributed to "deepseek", not the gateway.
    let mut accumulator = ModelUsageAccumulator::new(identity());
    accumulator.register_catalog(catalog());
    accumulator.thread_started("thread", "catalyst", "deepseek-chat");
    accumulator.turn_started("thread", "turn");
    accumulator.observe("thread", "turn", first_call(10, 0, 5, 0));

    assert!(accumulator.turn_completed("thread", "turn"));
    let drafts = accumulator.drain_finalized();
    assert_eq!(drafts.len(), 1);
    assert_eq!(drafts[0].provider_id, "deepseek");
    assert_eq!(drafts[0].effective_model_id, "deepseek-chat");
}

#[test]
fn a_turn_started_before_its_model_is_known_is_billed_after_the_model_arrives() {
    let mut accumulator = ModelUsageAccumulator::new(identity());
    accumulator.register_catalog(catalog());
    accumulator.turn_started("thread", "turn");
    accumulator.observe("thread", "turn", first_call(10, 2, 5, 1));

    accumulator.thread_model_updated("thread", "deepseek", "deepseek-chat");

    assert!(accumulator.turn_completed("thread", "turn"));
    let events = accumulator.drain_finalized();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].requested_model_id, "deepseek-chat");
    assert_eq!(events[0].effective_model_id, "deepseek-chat");
    assert_eq!(events[0].input_tokens, 10);
}

#[test]
fn a_tracked_turn_whose_model_never_arrives_has_its_own_drop_reason() {
    let mut accumulator = ModelUsageAccumulator::new(identity());
    accumulator.register_catalog(catalog());
    accumulator.turn_started("thread", "turn");
    accumulator.observe("thread", "turn", first_call(10, 0, 5, 0));

    assert!(!accumulator.turn_completed("thread", "turn"));
    let stats = accumulator.stats();
    assert_eq!(stats.dropped_model_unknown, 1);
    assert_eq!(stats.dropped_untracked_turn, 0);
}

#[test]
fn unknown_or_ambiguous_model_ids_are_still_dropped() {
    let mut accumulator = ModelUsageAccumulator::new(identity());
    accumulator.register_catalog(catalog());
    accumulator.thread_started("thread", "forged-provider", "no-such-model");
    accumulator.turn_started("thread", "turn");
    accumulator.observe("thread", "turn", first_call(10, 0, 5, 0));

    assert!(!accumulator.turn_completed("thread", "turn"));
    assert!(accumulator.drain_finalized().is_empty());
}

#[test]
fn each_way_a_turn_can_go_unbilled_is_counted_separately() {
    // Drops are silent revenue loss, so every reason keeps its own tally and the
    // totals outlive a session switch.
    let mut accumulator = ModelUsageAccumulator::new(identity());
    accumulator.register_catalog(catalog());

    // Registered, observed, resolvable: billed.
    accumulator.thread_started("thread", "deepseek", "deepseek-chat");
    accumulator.turn_started("thread", "billed");
    accumulator.observe("thread", "billed", first_call(10, 0, 5, 0));
    assert!(accumulator.turn_completed("thread", "billed"));

    // Never registered — what a resumed thread used to look like.
    assert!(!accumulator.turn_completed("unknown-thread", "turn"));

    // Registered but the runtime reported no usage.
    accumulator.turn_started("thread", "silent");
    assert!(!accumulator.turn_completed("thread", "silent"));

    // Observed, but the model is not in the catalog.
    accumulator.thread_started("hidden", "deepseek", "hidden-model");
    accumulator.turn_started("hidden", "turn");
    accumulator.observe("hidden", "turn", first_call(10, 0, 5, 0));
    assert!(!accumulator.turn_completed("hidden", "turn"));

    let stats = accumulator.stats();
    assert_eq!(stats.accounted_turns, 1);
    assert_eq!(stats.dropped_untracked_turn, 1);
    assert_eq!(stats.dropped_no_usage_observed, 1);
    assert_eq!(stats.dropped_model_not_in_catalog, 1);
    assert_eq!(stats.dropped_no_identity, 0);
    assert_eq!(stats.dropped_turns(), 3);

    accumulator.clear_session();
    assert_eq!(accumulator.stats(), stats);
}

#[test]
fn generated_installation_ids_are_random_uuid_v4_values_without_host_material() {
    let first = catalyst_core_service::generate_installation_id().unwrap();
    let second = catalyst_core_service::generate_installation_id().unwrap();
    assert_ne!(first, second);
    assert_eq!(first.len(), 36);
    assert_eq!(&first[14..15], "4");
    assert!(matches!(&first[19..20], "8" | "9" | "a" | "b"));
    assert!(!first.contains('\\'));
    assert!(!first.contains('@'));
}

#[test]
fn clearing_a_session_drops_old_turn_state_but_preserves_the_installation_identity() {
    let mut accumulator = ModelUsageAccumulator::new(identity());
    accumulator.register_catalog(catalog());
    accumulator.thread_started("old-thread", "deepseek", "deepseek-chat");
    accumulator.turn_started("old-thread", "old-turn");
    accumulator.observe("old-thread", "old-turn", first_call(10, 2, 3, 1));
    accumulator.clear_session();

    assert!(!accumulator.turn_completed("old-thread", "old-turn"));
    assert!(accumulator.drain_finalized().is_empty());

    accumulator.register_catalog(catalog());
    accumulator.thread_started("new-thread", "deepseek", "deepseek-chat");
    accumulator.turn_started("new-thread", "new-turn");
    accumulator.observe("new-thread", "new-turn", first_call(20, 5, 7, 2));
    assert!(accumulator.turn_completed("new-thread", "new-turn"));
    assert_eq!(
        accumulator.drain_finalized()[0].installation_id,
        identity().installation_id
    );
}

/// A turn's totals cannot distinguish one huge call from many small ones, a context
/// rewritten part-way, or a call that crossed a vendor's long-context tier — and each
/// changes what the turn cost. These are the numbers that make those visible.
#[test]
fn records_the_shape_of_the_turn_alongside_its_totals() {
    let mut accumulator = ModelUsageAccumulator::new(identity());
    accumulator.register_catalog(catalog());
    accumulator.thread_model_updated("thread-1", "deepseek", "deepseek-chat");
    accumulator.turn_started("thread-1", "turn-1");

    // Three calls: the middle one is the largest and reports the widest context.
    accumulator.observe(
        "thread-1",
        "turn-1",
        TokenUsageObservation {
            call: counters(100, 0, 10, 0),
            cumulative: counters(100, 0, 10, 0),
            active_context_tokens: Some(110),
            observed_at_ms: Some(1_000),
        },
    );
    accumulator.observe(
        "thread-1",
        "turn-1",
        TokenUsageObservation {
            call: counters(900, 100, 20, 0),
            cumulative: counters(1_000, 100, 30, 0),
            active_context_tokens: Some(1_030),
            observed_at_ms: Some(3_500), // 2.5s after the first
        },
    );
    accumulator.observe(
        "thread-1",
        "turn-1",
        TokenUsageObservation {
            call: counters(200, 50, 5, 0),
            cumulative: counters(1_200, 150, 35, 0),
            active_context_tokens: Some(500),
            observed_at_ms: Some(4_000), // 0.5s after the second
        },
    );
    assert!(accumulator.turn_completed("thread-1", "turn-1"));

    let drafts = accumulator.drain_finalized();
    let shape = drafts[0].shape;
    assert_eq!(shape.call_count, 3);
    assert_eq!(
        shape.max_call_input_tokens, 900,
        "the largest single call, not the sum"
    );
    assert_eq!(shape.max_active_context_tokens, 1_030);
    assert_eq!(
        shape.max_call_gap_ms, 2_500,
        "the longest pause, not the last one"
    );
    assert_eq!(shape.cache_reset_count, 0);
}

#[test]
fn counts_a_context_rewrite_that_throws_away_the_prefix_cache() {
    // The runtime's cumulative counters only move backwards when the context is
    // rewritten. That is also the moment the provider's prefix cache stops matching, so
    // the count explains a hit rate that totals alone make look inexplicable.
    let mut accumulator = ModelUsageAccumulator::new(identity());
    accumulator.register_catalog(catalog());
    accumulator.thread_model_updated("thread-1", "deepseek", "deepseek-chat");
    accumulator.turn_started("thread-1", "turn-1");

    accumulator.observe("thread-1", "turn-1", first_call(1_000, 0, 100, 0));
    accumulator.observe(
        "thread-1",
        "turn-1",
        observation(counters(1_200, 0, 120, 0), counters(2_200, 0, 220, 0)),
    );
    // Compaction: the running total restarts well below where it was.
    accumulator.observe(
        "thread-1",
        "turn-1",
        observation(counters(300, 0, 30, 0), counters(300, 0, 30, 0)),
    );
    accumulator.observe(
        "thread-1",
        "turn-1",
        observation(counters(400, 0, 40, 0), counters(700, 0, 70, 0)),
    );
    assert!(accumulator.turn_completed("thread-1", "turn-1"));

    let drafts = accumulator.drain_finalized();
    assert_eq!(drafts[0].shape.cache_reset_count, 1);
    assert_eq!(drafts[0].shape.call_count, 4);
}

#[test]
fn leaves_shape_unmeasured_rather_than_zero_when_the_runtime_reports_nothing() {
    // A missing context reading or clock must not become a zero that reads like a real
    // measurement of zero — that would make a turn look like it never grew or never paused.
    let mut accumulator = ModelUsageAccumulator::new(identity());
    accumulator.register_catalog(catalog());
    accumulator.thread_model_updated("thread-1", "deepseek", "deepseek-chat");
    accumulator.turn_started("thread-1", "turn-1");
    accumulator.observe("thread-1", "turn-1", first_call(100, 0, 10, 0));
    accumulator.observe(
        "thread-1",
        "turn-1",
        observation(counters(200, 0, 20, 0), counters(300, 0, 30, 0)),
    );
    assert!(accumulator.turn_completed("thread-1", "turn-1"));

    let shape = accumulator.drain_finalized()[0].shape;
    assert_eq!(shape.call_count, 2, "calls are still counted");
    assert_eq!(
        shape.max_call_input_tokens, 200,
        "token sizes still come from the call"
    );
    assert_eq!(shape.max_active_context_tokens, 0, "no reading taken");
    assert_eq!(shape.max_call_gap_ms, 0, "no clock, so no gap claimed");
}

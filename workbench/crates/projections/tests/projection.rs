use catalyst_projections::{
    ItemKind, ItemState, ProjectionError, ProjectionStore, TurnState, WebSearchActionKind,
};
use catalyst_protocol::{
    CollabAgentStateSnapshot, ConversationNotification, FileChangeKindSnapshot, FileUpdateSnapshot,
    ItemBody, ItemExecutionStatus, ItemSnapshot, ThreadSnapshot, TurnSnapshot, TurnStatus,
    WebSearchActionSnapshot,
};

fn thread(id: &str) -> ThreadSnapshot {
    ThreadSnapshot {
        id: id.to_string(),
        name: None,
        preview: "hello".to_string(),
        ephemeral: true,
        model_provider: "deepseek".to_string(),
        model: None,
        cwd: r"D:\workspace".to_string(),
        thread_source: None,
        updated_at: None,
        recency_at: None,
        turns: Vec::new(),
    }
}

#[test]
fn native_question_answers_survive_projection_replacement_without_secret_values() {
    let fixtures: serde_json::Value = serde_json::from_str(include_str!(
        "../../protocol/tests/fixtures/user-input-history.json"
    ))
    .unwrap();
    for fixture in fixtures.as_array().unwrap() {
        let snapshot: ItemSnapshot = serde_json::from_value(fixture["wire"].clone()).unwrap();
        let mut source = thread("thread-qa");
        let mut completed = turn("turn-qa", TurnStatus::Completed);
        completed.items.push(snapshot);
        source.turns.push(completed);
        let mut store = ProjectionStore::default();
        store.replace_thread(source.clone());
        // Rehydration uses the same native item identity and must not duplicate its display.
        store.replace_thread(source);
        let thread = store.thread("thread-qa").unwrap();
        assert_eq!(thread.turns[0].items.len(), 1);
        let item = &thread.turns[0].items[0];
        assert_eq!(serde_json::to_value(item.kind).unwrap(), fixture["kind"]);
        assert_eq!(
            serde_json::to_value(&item.details).unwrap(),
            fixture["details"]
        );
        assert!(
            !serde_json::to_string(item)
                .unwrap()
                .contains("consumer-secret-sentinel")
        );
    }
}

#[test]
fn thread_name_updates_only_the_named_thread_and_preserve_turns() {
    let mut first = thread("thread-1");
    first.turns.push(turn("turn-1", TurnStatus::Completed));
    let mut store = ProjectionStore::default();
    store.replace_thread(first);
    store.replace_thread(thread("thread-2"));

    store
        .apply(ConversationNotification::ThreadNameUpdated {
            thread_id: "thread-1".to_string(),
            name: Some("Research".to_string()),
        })
        .unwrap();

    let first = store.thread("thread-1").unwrap();
    assert_eq!(first.name.as_deref(), Some("Research"));
    assert_eq!(first.turns[0].id, "turn-1");
    assert_eq!(store.thread("thread-2").unwrap().name, None);
}

#[test]
fn authoritative_thread_replacement_clears_unavailable_recency() {
    let mut initial = thread("thread-1");
    initial.recency_at = Some(1_754_000_010);
    let mut store = ProjectionStore::default();
    store.replace_thread(initial);

    store.replace_thread(thread("thread-1"));

    assert_eq!(store.thread("thread-1").unwrap().recency_at, None);
}

#[test]
fn thread_started_updates_recency() {
    let mut initial = thread("thread-1");
    initial.recency_at = Some(1_754_000_010);
    let mut store = ProjectionStore::default();
    store.replace_thread(initial);

    let mut started = thread("thread-1");
    started.recency_at = Some(1_754_000_020);
    store
        .apply(ConversationNotification::ThreadStarted { thread: started })
        .unwrap();

    assert_eq!(
        store.thread("thread-1").unwrap().recency_at,
        Some(1_754_000_020)
    );
}

#[test]
fn thread_settings_event_replaces_the_exact_model_and_provider() {
    let mut store = ProjectionStore::default();
    store.replace_thread(thread("thread-1"));

    store
        .apply(ConversationNotification::ThreadSettingsUpdated {
            thread_id: "thread-1".to_string(),
            model: "deepseek/deepseek-v4-pro".to_string(),
            model_provider: "catalyst".to_string(),
            reasoning_effort: Some("xhigh".to_string()),
        })
        .unwrap();

    let projected = store.thread("thread-1").unwrap();
    assert_eq!(projected.model.as_deref(), Some("deepseek/deepseek-v4-pro"));
    assert_eq!(projected.model_provider, "catalyst");
    assert_eq!(projected.reasoning_effort.as_deref(), Some("xhigh"));
}

#[test]
fn authoritative_read_without_settings_preserves_the_known_exact_model() {
    let mut store = ProjectionStore::default();
    let mut initial = thread("thread-1");
    initial.model = Some("deepseek/deepseek-v4-pro".to_string());
    initial.model_provider = "catalyst".to_string();
    store.replace_thread(initial);
    store
        .update_thread_settings(
            "thread-1",
            "deepseek/deepseek-v4-pro".to_string(),
            "catalyst".to_string(),
            Some("xhigh".to_string()),
        )
        .unwrap();

    let mut read = thread("thread-1");
    read.preview = "fresh native read".to_string();
    store.replace_thread(read);

    let projected = store.thread("thread-1").unwrap();
    assert_eq!(projected.preview, "fresh native read");
    assert_eq!(projected.model.as_deref(), Some("deepseek/deepseek-v4-pro"));
    assert_eq!(projected.reasoning_effort.as_deref(), Some("xhigh"));
}

#[test]
fn explicit_reasoning_effort_survives_authoritative_snapshot_replacement() {
    let mut store = ProjectionStore::default();
    store.replace_thread(thread("thread-1"));
    store
        .update_thread_reasoning_effort("thread-1", "xhigh".to_string())
        .unwrap();

    store.replace_thread(thread("thread-1"));

    assert_eq!(
        store
            .thread("thread-1")
            .unwrap()
            .reasoning_effort
            .as_deref(),
        Some("xhigh")
    );
}

#[test]
fn authoritative_and_incremental_reads_preserve_thread_source() {
    let mut store = ProjectionStore::default();
    let mut initial = thread("thread-1");
    initial.thread_source = Some("catalyst:quickstart:industry-report".to_string());
    store.replace_thread(initial);

    assert_eq!(
        store.thread("thread-1").unwrap().thread_source.as_deref(),
        Some("catalyst:quickstart:industry-report")
    );

    store
        .apply(ConversationNotification::ThreadStarted {
            thread: thread("thread-1"),
        })
        .unwrap();

    assert_eq!(
        store.thread("thread-1").unwrap().thread_source.as_deref(),
        Some("catalyst:quickstart:industry-report")
    );
}

fn turn(id: &str, status: TurnStatus) -> TurnSnapshot {
    TurnSnapshot {
        id: id.to_string(),
        items: Vec::new(),
        status,
        error: None,
        started_at: None,
        completed_at: None,
        duration_ms: None,
    }
}

fn item(id: &str, body: ItemBody) -> ItemSnapshot {
    ItemSnapshot {
        id: id.to_string(),
        body,
    }
}

#[test]
fn lifecycle_events_are_idempotent_by_native_ids() {
    let mut store = ProjectionStore::default();
    let thread_started = ConversationNotification::ThreadStarted {
        thread: thread("thread-1"),
    };
    let turn_started = ConversationNotification::TurnStarted {
        thread_id: "thread-1".to_string(),
        turn: turn("turn-1", TurnStatus::InProgress),
    };
    let item_started = ConversationNotification::ItemStarted {
        thread_id: "thread-1".to_string(),
        turn_id: "turn-1".to_string(),
        item: item(
            "item-1",
            ItemBody::AgentMessage {
                text: String::new(),
            },
        ),
    };

    for event in [thread_started.clone(), thread_started] {
        store.apply(event).unwrap();
    }
    for event in [turn_started.clone(), turn_started] {
        store.apply(event).unwrap();
    }
    for event in [item_started.clone(), item_started] {
        store.apply(event).unwrap();
    }
    let completed = ConversationNotification::ItemCompleted {
        thread_id: "thread-1".to_string(),
        turn_id: "turn-1".to_string(),
        item: item(
            "item-1",
            ItemBody::AgentMessage {
                text: "final".to_string(),
            },
        ),
    };
    store.apply(completed.clone()).unwrap();
    store.apply(completed).unwrap();

    let view = store.thread("thread-1").unwrap();
    assert_eq!(store.thread_ids(), &["thread-1"]);
    assert_eq!(view.turns.len(), 1);
    assert_eq!(view.turns[0].items.len(), 1);
    assert_eq!(view.turns[0].items[0].text.as_deref(), Some("final"));
    assert_eq!(view.turns[0].items[0].state, ItemState::Completed);
}

#[test]
fn non_retryable_error_fails_a_stuck_in_progress_turn() {
    let mut store = ProjectionStore::default();
    store
        .apply(ConversationNotification::ThreadStarted {
            thread: thread("thread-1"),
        })
        .unwrap();
    store
        .apply(ConversationNotification::TurnStarted {
            thread_id: "thread-1".to_string(),
            turn: turn("turn-1", TurnStatus::InProgress),
        })
        .unwrap();

    // A retryable stream error is transient — the turn keeps running.
    store
        .apply(ConversationNotification::TurnError {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            message: "transient".to_string(),
            will_retry: true,
        })
        .unwrap();
    assert_eq!(
        store.thread("thread-1").unwrap().turns[0].state,
        TurnState::InProgress
    );

    // A non-retryable error terminates the otherwise-stuck turn as Failed with its message.
    store
        .apply(ConversationNotification::TurnError {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            message: "boom".to_string(),
            will_retry: false,
        })
        .unwrap();
    let view = store.thread("thread-1").unwrap();
    assert_eq!(view.turns[0].state, TurnState::Failed);
    assert_eq!(view.turns[0].error_message.as_deref(), Some("boom"));
}

#[test]
fn late_error_does_not_override_a_settled_turn() {
    let mut store = ProjectionStore::default();
    store
        .apply(ConversationNotification::ThreadStarted {
            thread: thread("thread-1"),
        })
        .unwrap();
    store
        .apply(ConversationNotification::TurnStarted {
            thread_id: "thread-1".to_string(),
            turn: turn("turn-1", TurnStatus::InProgress),
        })
        .unwrap();
    store
        .apply(ConversationNotification::TurnCompleted {
            thread_id: "thread-1".to_string(),
            turn: turn("turn-1", TurnStatus::Completed),
        })
        .unwrap();
    // A late error must not re-fail a turn already settled by turn/completed.
    store
        .apply(ConversationNotification::TurnError {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            message: "late".to_string(),
            will_retry: false,
        })
        .unwrap();
    assert_eq!(
        store.thread("thread-1").unwrap().turns[0].state,
        TurnState::Completed
    );
}

#[test]
fn reasoning_summary_and_content_are_projected_without_filtering() {
    let mut store = ProjectionStore::default();
    store
        .apply(ConversationNotification::ThreadStarted {
            thread: thread("thread-1"),
        })
        .unwrap();
    store
        .apply(ConversationNotification::TurnStarted {
            thread_id: "thread-1".to_string(),
            turn: turn("turn-1", TurnStatus::InProgress),
        })
        .unwrap();
    store
        .apply(ConversationNotification::ItemStarted {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item: item(
                "reasoning-1",
                ItemBody::Reasoning {
                    summary: Vec::new(),
                    content: Vec::new(),
                },
            ),
        })
        .unwrap();
    store
        .apply(ConversationNotification::ReasoningSummaryDelta {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item_id: "reasoning-1".to_string(),
            delta: "visible summary".to_string(),
            summary_index: 0,
        })
        .unwrap();
    store
        .apply(ConversationNotification::ReasoningContentDelta {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item_id: "reasoning-1".to_string(),
            delta: "visible detail".to_string(),
            content_index: 1,
        })
        .unwrap();

    let streamed = &store.thread("thread-1").unwrap().turns[0].items[0];
    assert_eq!(streamed.reasoning_summary, ["visible summary"]);
    assert_eq!(streamed.reasoning_content, ["", "visible detail"]);

    store
        .apply(ConversationNotification::ItemCompleted {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item: item(
                "reasoning-1",
                ItemBody::Reasoning {
                    summary: vec!["authoritative summary".to_string()],
                    content: vec!["authoritative detail".to_string()],
                },
            ),
        })
        .unwrap();
    let completed = &store.thread("thread-1").unwrap().turns[0].items[0];
    assert_eq!(completed.reasoning_summary, ["authoritative summary"]);
    assert_eq!(completed.reasoning_content, ["authoritative detail"]);
}

#[test]
fn events_cannot_cross_thread_or_turn_boundaries() {
    let mut store = ProjectionStore::default();
    for id in ["thread-1", "thread-2"] {
        store
            .apply(ConversationNotification::ThreadStarted { thread: thread(id) })
            .unwrap();
    }
    store
        .apply(ConversationNotification::TurnStarted {
            thread_id: "thread-1".to_string(),
            turn: turn("turn-1", TurnStatus::InProgress),
        })
        .unwrap();
    assert_eq!(
        store
            .apply(ConversationNotification::AgentMessageDelta {
                thread_id: "thread-2".to_string(),
                turn_id: "turn-1".to_string(),
                item_id: "item-1".to_string(),
                delta: "must not leak".to_string(),
            })
            .unwrap_err(),
        ProjectionError::MissingTurn
    );
    assert!(store.thread("thread-2").unwrap().turns.is_empty());
}

#[test]
fn unknown_items_are_safe_and_snapshots_rebuild_authoritative_state() {
    let mut snapshot = thread("thread-1");
    snapshot.turns.push(TurnSnapshot {
        id: "turn-1".to_string(),
        items: vec![item(
            "future-1",
            ItemBody::Unknown {
                diagnostic_code: "unsupported_item_type".to_string(),
            },
        )],
        status: TurnStatus::Completed,
        error: None,
        started_at: None,
        completed_at: None,
        duration_ms: None,
    });
    let mut store = ProjectionStore::default();
    store.replace_thread(snapshot);

    let view = store.thread("thread-1").unwrap();
    assert_eq!(view.turns[0].state, TurnState::Completed);
    assert_eq!(view.turns[0].items[0].kind, ItemKind::Unknown);
    assert_eq!(
        view.turns[0].items[0].diagnostic_code.as_deref(),
        Some("unsupported_item_type")
    );
    assert!(serde_json::to_string(&view).unwrap().find("raw").is_none());
}

#[test]
fn authoritative_turn_timing_is_projected() {
    let mut snapshot = thread("thread-1");
    let mut completed = turn("turn-1", TurnStatus::Completed);
    completed.started_at = Some(1_700_000_000);
    completed.completed_at = Some(1_700_000_006);
    completed.duration_ms = Some(6_123);
    snapshot.turns.push(completed);

    let mut store = ProjectionStore::default();
    store.replace_thread(snapshot);
    let turn = &store.thread("thread-1").unwrap().turns[0];
    assert_eq!(turn.started_at, Some(1_700_000_000));
    assert_eq!(turn.completed_at, Some(1_700_000_006));
    assert_eq!(turn.duration_ms, Some(6_123));
}

#[test]
fn common_codexia_items_keep_typed_public_metadata() {
    let mut snapshot = thread("thread-1");
    let mut completed = turn("turn-1", TurnStatus::Completed);
    completed.items = vec![
        item(
            "plan-1",
            ItemBody::Plan {
                text: "Inspect".to_string(),
            },
        ),
        item(
            "image-1",
            ItemBody::ImageView {
                path: "D:/shot.png".to_string(),
            },
        ),
        item("sleep-1", ItemBody::Sleep { duration_ms: 1_500 }),
        item("compact-1", ItemBody::ContextCompaction),
    ];
    snapshot.turns.push(completed);

    let mut store = ProjectionStore::default();
    store.replace_thread(snapshot);
    let items = &store.thread("thread-1").unwrap().turns[0].items;
    assert_eq!(items[0].kind, ItemKind::Plan);
    assert_eq!(items[0].text.as_deref(), Some("Inspect"));
    assert_eq!(items[1].kind, ItemKind::ImageView);
    assert_eq!(items[1].text.as_deref(), Some("D:/shot.png"));
    assert_eq!(items[2].kind, ItemKind::Sleep);
    assert_eq!(items[2].duration_ms, Some(1_500));
    assert_eq!(items[3].kind, ItemKind::ContextCompaction);
}

#[test]
fn web_search_lifecycle_projects_query_action_and_state() {
    let mut store = ProjectionStore::default();
    store
        .apply(ConversationNotification::ThreadStarted {
            thread: thread("thread-1"),
        })
        .unwrap();
    store
        .apply(ConversationNotification::TurnStarted {
            thread_id: "thread-1".to_string(),
            turn: turn("turn-1", TurnStatus::InProgress),
        })
        .unwrap();

    let search = item(
        "search-1",
        ItemBody::WebSearch {
            query: "NVIDIA annual report".to_string(),
            action: Some(WebSearchActionSnapshot::Search {
                query: Some("NVIDIA annual report".to_string()),
                queries: vec!["NVIDIA 10-K".to_string()],
            }),
        },
    );
    store
        .apply(ConversationNotification::ItemStarted {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item: search.clone(),
        })
        .unwrap();

    let streaming = &store.thread("thread-1").unwrap().turns[0].items[0];
    assert_eq!(streaming.kind, ItemKind::WebSearch);
    assert_eq!(streaming.state, ItemState::Streaming);
    assert_eq!(streaming.text.as_deref(), Some("NVIDIA annual report"));
    assert_eq!(
        streaming.web_search_action,
        Some(WebSearchActionKind::Search)
    );
    assert_eq!(streaming.web_search_queries, ["NVIDIA 10-K"]);

    store
        .apply(ConversationNotification::ItemCompleted {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item: search,
        })
        .unwrap();
    assert_eq!(
        store.thread("thread-1").unwrap().turns[0].items[0].state,
        ItemState::Completed
    );
}

#[test]
fn native_tool_items_project_complete_safe_public_metadata() {
    let mut snapshot = thread("thread-1");
    let mut completed = turn("turn-1", TurnStatus::Completed);
    completed.items = vec![
        item(
            "hook-1",
            ItemBody::HookPrompt {
                text: "Run checks".to_string(),
                hook_run_ids: vec!["hook-run-1".to_string()],
            },
        ),
        item(
            "command-1",
            ItemBody::CommandExecution {
                command: "cargo test".to_string(),
                cwd: "D:/workspace".to_string(),
                process_id: Some("process-1".to_string()),
                source: "agent".to_string(),
                status: ItemExecutionStatus::Failed,
                command_actions: vec!["search TODO in src".to_string()],
                aggregated_output: Some("one failure".to_string()),
                exit_code: Some(101),
                duration_ms: Some(2500),
            },
        ),
        item(
            "file-1",
            ItemBody::FileChange {
                status: ItemExecutionStatus::Completed,
                changes: vec![FileUpdateSnapshot {
                    path: "src/lib.rs".to_string(),
                    kind: FileChangeKindSnapshot::Update,
                    diff: "+change".to_string(),
                    move_path: None,
                }],
            },
        ),
        item(
            "mcp-1",
            ItemBody::McpToolCall {
                server: "drive".to_string(),
                tool: "search".to_string(),
                status: ItemExecutionStatus::Failed,
                arguments: Some("{\n  \"query\": \"report\"\n}".to_string()),
                plugin_id: Some("plugin-drive".to_string()),
                resource_uri: Some("drive://reports".to_string()),
                app_name: Some("Drive".to_string()),
                action_name: Some("Search files".to_string()),
                result: Some("partial".to_string()),
                error: Some("request failed".to_string()),
                duration_ms: Some(420),
            },
        ),
        item(
            "dynamic-1",
            ItemBody::DynamicToolCall {
                namespace: Some("workspace".to_string()),
                tool: "inspect".to_string(),
                status: ItemExecutionStatus::Completed,
                arguments: Some("path".to_string()),
                result: Some("inspection complete".to_string()),
                success: Some(true),
                duration_ms: Some(19),
            },
        ),
        item(
            "collab-1",
            ItemBody::CollabAgentToolCall {
                tool: "spawnAgent".to_string(),
                status: ItemExecutionStatus::Completed,
                sender_thread_id: "thread-1".to_string(),
                receiver_thread_ids: vec!["thread-child".to_string()],
                prompt: Some("Review the change".to_string()),
                model: Some("deepseek/deepseek-v4-pro".to_string()),
                reasoning_effort: Some("high".to_string()),
                agent_states: vec![CollabAgentStateSnapshot {
                    thread_id: "thread-child".to_string(),
                    status: "completed".to_string(),
                    message: Some("No findings".to_string()),
                }],
            },
        ),
        item(
            "subagent-1",
            ItemBody::SubAgentActivity {
                kind: "interacted".to_string(),
                agent_thread_id: "thread-child".to_string(),
                agent_path: "/root/reviewer".to_string(),
            },
        ),
    ];
    snapshot.turns.push(completed);

    let mut store = ProjectionStore::default();
    store.replace_thread(snapshot);
    let items = &store.thread("thread-1").unwrap().turns[0].items;

    assert_eq!(items[0].kind, ItemKind::HookPrompt);
    assert_eq!(items[0].text.as_deref(), Some("Run checks"));
    assert_eq!(items[1].activity_status.as_deref(), Some("failed"));
    assert_eq!(items[1].input_summary.as_deref(), Some("cargo test"));
    assert_eq!(items[1].output.as_deref(), Some("one failure"));
    assert_eq!(
        items[1].error_message.as_deref(),
        Some("Command failed with exit code 101")
    );
    assert!(
        items[1]
            .details
            .iter()
            .any(|detail| detail.label == "Process" && detail.value == "process-1")
    );
    assert_eq!(items[2].file_changes[0].path, "src/lib.rs");
    assert_eq!(items[2].file_changes[0].kind, "update");
    assert_eq!(items[3].kind, ItemKind::McpToolCall);
    assert_eq!(items[3].tool_namespace.as_deref(), Some("drive"));
    assert_eq!(
        items[3].input_summary.as_deref(),
        Some("{\n  \"query\": \"report\"\n}")
    );
    assert_eq!(items[3].error_message.as_deref(), Some("request failed"));
    assert!(
        items[3]
            .details
            .iter()
            .any(|detail| detail.label == "Plugin" && detail.value == "plugin-drive")
    );
    assert_eq!(items[4].kind, ItemKind::DynamicToolCall);
    assert_eq!(items[4].output.as_deref(), Some("inspection complete"));
    assert_eq!(items[5].kind, ItemKind::CollabAgentToolCall);
    assert_eq!(items[5].input_summary.as_deref(), Some("Review the change"));
    assert!(
        items[5]
            .details
            .iter()
            .any(|detail| detail.label == "Agent thread-child"
                && detail.value == "completed · No findings")
    );
    assert_eq!(items[6].kind, ItemKind::SubAgentActivity);
    assert_eq!(items[6].activity_status.as_deref(), Some("interacted"));
}

#[test]
fn native_item_notifications_update_live_cards_then_authoritative_completion_wins() {
    let mut store = ProjectionStore::default();
    store
        .apply(ConversationNotification::ThreadStarted {
            thread: thread("thread-1"),
        })
        .unwrap();
    store
        .apply(ConversationNotification::TurnStarted {
            thread_id: "thread-1".to_string(),
            turn: turn("turn-1", TurnStatus::InProgress),
        })
        .unwrap();
    for started in [
        item(
            "plan-1",
            ItemBody::Plan {
                text: String::new(),
            },
        ),
        item(
            "command-1",
            ItemBody::CommandExecution {
                command: "cargo test".to_string(),
                cwd: "D:/workspace".to_string(),
                process_id: None,
                source: "agent".to_string(),
                status: ItemExecutionStatus::InProgress,
                command_actions: Vec::new(),
                aggregated_output: None,
                exit_code: None,
                duration_ms: None,
            },
        ),
        item(
            "file-1",
            ItemBody::FileChange {
                changes: Vec::new(),
                status: ItemExecutionStatus::InProgress,
            },
        ),
        item(
            "mcp-1",
            ItemBody::McpToolCall {
                server: "drive".to_string(),
                tool: "search".to_string(),
                status: ItemExecutionStatus::InProgress,
                arguments: None,
                plugin_id: None,
                resource_uri: None,
                app_name: None,
                action_name: None,
                result: None,
                error: None,
                duration_ms: None,
            },
        ),
    ] {
        store
            .apply(ConversationNotification::ItemStarted {
                thread_id: "thread-1".to_string(),
                turn_id: "turn-1".to_string(),
                item: started,
            })
            .unwrap();
    }

    for update in [
        ConversationNotification::PlanDelta {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item_id: "plan-1".to_string(),
            delta: "Inspect".to_string(),
        },
        ConversationNotification::CommandOutputDelta {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item_id: "command-1".to_string(),
            delta: "running\n".to_string(),
        },
        ConversationNotification::TerminalInteraction {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item_id: "command-1".to_string(),
            process_id: "process-1".to_string(),
        },
        ConversationNotification::FilePatchUpdated {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item_id: "file-1".to_string(),
            changes: vec![FileUpdateSnapshot {
                path: "src/lib.rs".to_string(),
                kind: FileChangeKindSnapshot::Update,
                diff: "+live".to_string(),
                move_path: None,
            }],
        },
        ConversationNotification::McpProgress {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item_id: "mcp-1".to_string(),
            message: "Connecting".to_string(),
        },
    ] {
        store.apply(update).unwrap();
    }

    let live = &store.thread("thread-1").unwrap().turns[0].items;
    assert_eq!(live[0].text.as_deref(), Some("Inspect"));
    assert_eq!(live[1].output.as_deref(), Some("running\n"));
    assert_eq!(live[1].terminal_interaction_count, 1);
    assert!(
        live[1]
            .details
            .iter()
            .any(|detail| detail.label == "Process" && detail.value == "process-1")
    );
    assert_eq!(live[2].file_changes[0].diff, "+live");
    assert_eq!(live[3].progress_messages, ["Connecting"]);

    store
        .apply(ConversationNotification::ItemCompleted {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item: item(
                "command-1",
                ItemBody::CommandExecution {
                    command: "cargo test".to_string(),
                    cwd: "D:/workspace".to_string(),
                    process_id: Some("process-final".to_string()),
                    source: "agent".to_string(),
                    status: ItemExecutionStatus::Completed,
                    command_actions: Vec::new(),
                    aggregated_output: Some("finished\n".to_string()),
                    exit_code: Some(0),
                    duration_ms: Some(20),
                },
            ),
        })
        .unwrap();
    store
        .apply(ConversationNotification::ItemCompleted {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item: item(
                "mcp-1",
                ItemBody::McpToolCall {
                    server: "drive".to_string(),
                    tool: "search".to_string(),
                    status: ItemExecutionStatus::Completed,
                    arguments: None,
                    plugin_id: None,
                    resource_uri: None,
                    app_name: None,
                    action_name: None,
                    result: Some("done".to_string()),
                    error: None,
                    duration_ms: Some(30),
                },
            ),
        })
        .unwrap();
    let completed_tools = &store.thread("thread-1").unwrap().turns[0].items;
    assert_eq!(completed_tools[1].terminal_interaction_count, 1);
    assert_eq!(completed_tools[1].output.as_deref(), Some("finished\n"));
    assert!(
        completed_tools[1]
            .details
            .iter()
            .any(|detail| detail.label == "Process" && detail.value == "process-final")
    );
    assert!(
        !completed_tools[1]
            .details
            .iter()
            .any(|detail| detail.label == "Process" && detail.value == "process-1")
    );
    assert_eq!(completed_tools[3].progress_messages, ["Connecting"]);

    store
        .apply(ConversationNotification::ItemCompleted {
            thread_id: "thread-1".to_string(),
            turn_id: "turn-1".to_string(),
            item: item(
                "plan-1",
                ItemBody::Plan {
                    text: "Authoritative plan".to_string(),
                },
            ),
        })
        .unwrap();
    assert_eq!(
        store.thread("thread-1").unwrap().turns[0].items[0]
            .text
            .as_deref(),
        Some("Authoritative plan")
    );
}

#[test]
fn authoritative_completion_reconciles_message_ids_without_duplicate_cards() {
    let mut store = ProjectionStore::default();
    store
        .apply(ConversationNotification::ThreadStarted {
            thread: thread("thread-1"),
        })
        .unwrap();
    store
        .apply(ConversationNotification::TurnStarted {
            thread_id: "thread-1".to_string(),
            turn: turn("turn-1", TurnStatus::InProgress),
        })
        .unwrap();
    for live in [
        item(
            "live-user",
            ItemBody::UserMessage {
                text: "Explain this".to_string(),
            },
        ),
        item(
            "live-agent",
            ItemBody::AgentMessage {
                text: "The answer".to_string(),
            },
        ),
    ] {
        store
            .apply(ConversationNotification::ItemStarted {
                thread_id: "thread-1".to_string(),
                turn_id: "turn-1".to_string(),
                item: live,
            })
            .unwrap();
    }

    let mut completed = turn("turn-1", TurnStatus::Completed);
    completed.items = vec![
        item(
            "item-1",
            ItemBody::UserMessage {
                text: "Explain this".to_string(),
            },
        ),
        item(
            "item-2",
            ItemBody::AgentMessage {
                text: "The answer".to_string(),
            },
        ),
    ];
    store
        .apply(ConversationNotification::TurnCompleted {
            thread_id: "thread-1".to_string(),
            turn: completed,
        })
        .unwrap();

    let items = &store.thread("thread-1").unwrap().turns[0].items;
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].id, "item-1");
    assert_eq!(items[1].id, "item-2");
}

#[test]
fn removing_a_thread_clears_lookup_and_order() {
    let mut store = ProjectionStore::default();
    store.replace_thread(thread("thread-1"));
    assert!(store.remove_thread("thread-1"));
    assert!(store.thread("thread-1").is_none());
    assert!(store.thread_ids().is_empty());
    assert!(!store.remove_thread("thread-1"));
}

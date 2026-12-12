// Combines cached conversation cards with the authoritative Runtime projection.
// This module owns only reconciliation rules; cache I/O and write admission stay in the parent.

use catalyst_projections::{ThreadView, TurnState};

pub(crate) fn merge_cached_projection(
    mut authoritative: ThreadView,
    cached: ThreadView,
) -> ThreadView {
    if authoritative.id != cached.id {
        return authoritative;
    }
    if authoritative.reasoning_effort.is_none() {
        authoritative.reasoning_effort = cached.reasoning_effort.clone();
    }
    for turn in &mut authoritative.turns {
        let Some(cached_turn) = cached
            .turns
            .iter()
            .find(|candidate| candidate.id == turn.id)
        else {
            continue;
        };
        if let Some(cached_input) = &cached_turn.input {
            if let Some(authoritative_input) = &mut turn.input {
                authoritative_input.client_request_id = cached_input.client_request_id.clone();
            } else {
                turn.input = Some(cached_input.clone());
            }
        }
        if cached_turn.items.is_empty() {
            continue;
        }
        let mut merged = cached_turn.items.clone();
        let authoritative_ids = turn
            .items
            .iter()
            .map(|item| item.id.as_str())
            .collect::<std::collections::BTreeSet<_>>();
        for authoritative_item in &turn.items {
            if let Some(index) = merged
                .iter()
                .position(|candidate| candidate.id == authoritative_item.id)
            {
                merged[index] = authoritative_item.clone();
            } else if let Some(index) = merged.iter().position(|candidate| {
                !authoritative_ids.contains(candidate.id.as_str())
                    && same_message(candidate, authoritative_item)
            }) {
                merged[index] = authoritative_item.clone();
            } else {
                merged.push(authoritative_item.clone());
            }
        }
        if is_terminal(turn.state) {
            for item in &mut merged {
                item.state = catalyst_projections::ItemState::Completed;
            }
        }
        turn.items = merged;
    }
    authoritative
}

fn same_message(
    left: &catalyst_projections::ItemView,
    right: &catalyst_projections::ItemView,
) -> bool {
    matches!(
        left.kind,
        catalyst_projections::ItemKind::UserMessage | catalyst_projections::ItemKind::AgentMessage
    ) && left.kind == right.kind
        && left.text.as_deref().is_some_and(|text| !text.is_empty())
        && left.text == right.text
}

fn is_terminal(state: TurnState) -> bool {
    matches!(
        state,
        TurnState::Completed | TurnState::Interrupted | TurnState::Failed
    )
}

#[cfg(test)]
mod tests {
    use catalyst_projections::{
        ItemKind, ItemState, ItemView, ThreadView, TurnInputView, TurnState, TurnView,
    };

    use super::merge_cached_projection;

    fn item(id: &str, kind: ItemKind) -> ItemView {
        ItemView {
            id: id.to_string(),
            kind,
            state: ItemState::Completed,
            text: None,
            reasoning_summary: Vec::new(),
            reasoning_content: Vec::new(),
            command: None,
            cwd: None,
            output: None,
            exit_code: None,
            input_summary: None,
            error_message: None,
            details: Vec::new(),
            file_changes: Vec::new(),
            progress_messages: Vec::new(),
            terminal_interaction_count: 0,
            tool_namespace: None,
            tool_name: None,
            tool_success: None,
            web_search_action: None,
            web_search_queries: Vec::new(),
            web_search_url: None,
            web_search_pattern: None,
            duration_ms: None,
            activity_status: None,
            saved_path: None,
            result_available: None,
            diagnostic_code: None,
        }
    }

    fn message(id: &str, kind: ItemKind, text: &str) -> ItemView {
        let mut message = item(id, kind);
        message.text = Some(text.to_string());
        message
    }

    fn thread(state: TurnState, items: Vec<ItemView>) -> ThreadView {
        ThreadView {
            id: "thread-1".to_string(),
            name: None,
            preview: "hello".to_string(),
            ephemeral: false,
            model_provider: "catalyst".to_string(),
            model: Some("model".to_string()),
            reasoning_effort: None,
            cwd: "/workspace".to_string(),
            thread_source: None,
            updated_at: None,
            recency_at: None,
            turns: vec![TurnView {
                input: None,
                id: "turn-1".to_string(),
                state,
                items,
                started_at: Some(1),
                completed_at: Some(2),
                duration_ms: Some(1),
                error_message: None,
            }],
        }
    }

    #[test]
    fn cached_terminal_items_fill_an_incomplete_authoritative_history() {
        let cached = thread(
            TurnState::Interrupted,
            vec![
                item("reasoning", ItemKind::Reasoning),
                item("command", ItemKind::CommandExecution),
            ],
        );
        let authoritative = thread(
            TurnState::Interrupted,
            vec![item("message", ItemKind::UserMessage)],
        );

        let merged = merge_cached_projection(authoritative, cached);

        assert_eq!(merged.turns[0].items[0].kind, ItemKind::Reasoning);
        assert_eq!(merged.turns[0].items[1].kind, ItemKind::CommandExecution);
    }

    #[test]
    fn cached_external_request_id_survives_authoritative_projection_reload() {
        let mut cached = thread(TurnState::Completed, Vec::new());
        cached.turns[0].input = Some(TurnInputView {
            client_request_id: "external-request".to_owned(),
            attachments: Vec::new(),
        });
        let mut authoritative = thread(TurnState::Completed, Vec::new());
        authoritative.turns[0].input = Some(TurnInputView {
            client_request_id: "account-scoped-request".to_owned(),
            attachments: Vec::new(),
        });

        let merged = merge_cached_projection(authoritative, cached);

        assert_eq!(
            merged.turns[0].input.as_ref().unwrap().client_request_id,
            "external-request"
        );
    }

    #[test]
    fn cache_fills_cards_omitted_from_an_active_turn() {
        let cached = thread(
            TurnState::InProgress,
            vec![item("command", ItemKind::CommandExecution)],
        );
        let authoritative = thread(
            TurnState::InProgress,
            vec![item("message", ItemKind::UserMessage)],
        );

        let merged = merge_cached_projection(authoritative, cached);

        assert_eq!(merged.turns[0].state, TurnState::InProgress);
        assert_eq!(merged.turns[0].items[0].kind, ItemKind::CommandExecution);
        assert_eq!(merged.turns[0].items[1].kind, ItemKind::UserMessage);
    }

    #[test]
    fn cache_does_not_restore_live_message_aliases_beside_authoritative_messages() {
        let cached = thread(
            TurnState::Completed,
            vec![
                message("live-user", ItemKind::UserMessage, "Explain this"),
                message("live-agent", ItemKind::AgentMessage, "The answer"),
            ],
        );
        let authoritative = thread(
            TurnState::Completed,
            vec![
                message("item-1", ItemKind::UserMessage, "Explain this"),
                message("item-2", ItemKind::AgentMessage, "The answer"),
            ],
        );

        let merged = merge_cached_projection(authoritative, cached);

        assert_eq!(merged.turns[0].items.len(), 2);
        assert_eq!(merged.turns[0].items[0].id, "item-1");
        assert_eq!(merged.turns[0].items[1].id, "item-2");
    }
}

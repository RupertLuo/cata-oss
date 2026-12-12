use std::collections::BTreeMap;

use catalyst_protocol::ConversationNotification;
use catalyst_protocol::FileChangeKindSnapshot;
use catalyst_protocol::ItemBody;
use catalyst_protocol::ItemExecutionStatus;
use catalyst_protocol::ItemSnapshot;
use catalyst_protocol::ThreadSnapshot;
use catalyst_protocol::TurnSnapshot;
use catalyst_protocol::TurnStatus;
use catalyst_protocol::WebSearchActionSnapshot;
use thiserror::Error;

use crate::FileChangeView;
use crate::ItemDetailView;
use crate::ItemKind;
use crate::ItemState;
use crate::ItemView;
use crate::ThreadView;
use crate::TurnState;
use crate::TurnView;
use crate::WebSearchActionKind;

#[derive(Default)]
pub struct ProjectionStore {
    threads: BTreeMap<String, ThreadRecord>,
    thread_order: Vec<String>,
}

struct ThreadRecord {
    id: String,
    name: Option<String>,
    preview: String,
    ephemeral: bool,
    model_provider: String,
    model: Option<String>,
    reasoning_effort: Option<String>,
    cwd: String,
    thread_source: Option<String>,
    updated_at: Option<i64>,
    recency_at: Option<i64>,
    turns: BTreeMap<String, TurnRecord>,
    turn_order: Vec<String>,
}

struct TurnRecord {
    id: String,
    state: TurnState,
    error_message: Option<String>,
    started_at: Option<i64>,
    completed_at: Option<i64>,
    duration_ms: Option<i64>,
    input: Option<crate::model::TurnInputView>,
    items: BTreeMap<String, ItemView>,
    item_order: Vec<String>,
}

impl ProjectionStore {
    pub fn apply(&mut self, event: ConversationNotification) -> Result<(), ProjectionError> {
        match event {
            ConversationNotification::ThreadStarted { thread } => {
                self.upsert_thread(thread);
            }
            ConversationNotification::ThreadSettingsUpdated {
                thread_id,
                model,
                model_provider,
                reasoning_effort,
            } => {
                self.update_thread_settings(&thread_id, model, model_provider, reasoning_effort)?;
            }
            ConversationNotification::TurnStarted { thread_id, turn } => {
                self.upsert_turn(&thread_id, turn, false)?;
            }
            ConversationNotification::ItemStarted {
                thread_id,
                turn_id,
                item,
            } => {
                let turn = self.turn_mut(&thread_id, &turn_id)?;
                if !turn.items.contains_key(&item.id) {
                    let id = item.id.clone();
                    turn.items
                        .insert(id.clone(), item_view(item, ItemState::Streaming));
                    turn.item_order.push(id);
                }
            }
            ConversationNotification::AgentMessageDelta {
                thread_id,
                turn_id,
                item_id,
                delta,
            } => {
                let item = self.item_mut(&thread_id, &turn_id, &item_id)?;
                if item.kind != ItemKind::AgentMessage {
                    return Err(ProjectionError::UnexpectedItemKind);
                }
                item.text.get_or_insert_with(String::new).push_str(&delta);
            }
            ConversationNotification::PlanDelta {
                thread_id,
                turn_id,
                item_id,
                delta,
            } => {
                let item = self.item_mut(&thread_id, &turn_id, &item_id)?;
                if item.kind != ItemKind::Plan {
                    return Err(ProjectionError::UnexpectedItemKind);
                }
                item.text.get_or_insert_with(String::new).push_str(&delta);
            }
            ConversationNotification::CommandOutputDelta {
                thread_id,
                turn_id,
                item_id,
                delta,
            } => {
                let item = self.item_mut(&thread_id, &turn_id, &item_id)?;
                if item.kind != ItemKind::CommandExecution {
                    return Err(ProjectionError::UnexpectedItemKind);
                }
                item.output.get_or_insert_with(String::new).push_str(&delta);
            }
            ConversationNotification::TerminalInteraction {
                thread_id,
                turn_id,
                item_id,
                process_id,
            } => {
                let item = self.item_mut(&thread_id, &turn_id, &item_id)?;
                if item.kind != ItemKind::CommandExecution {
                    return Err(ProjectionError::UnexpectedItemKind);
                }
                item.terminal_interaction_count = item.terminal_interaction_count.saturating_add(1);
                set_detail(&mut item.details, "Process", process_id);
            }
            ConversationNotification::FilePatchUpdated {
                thread_id,
                turn_id,
                item_id,
                changes,
            } => {
                let item = self.item_mut(&thread_id, &turn_id, &item_id)?;
                if item.kind != ItemKind::FileChange {
                    return Err(ProjectionError::UnexpectedItemKind);
                }
                item.file_changes = changes.into_iter().map(file_change_view).collect();
                item.input_summary = Some(file_change_summary(item.file_changes.len()));
            }
            ConversationNotification::McpProgress {
                thread_id,
                turn_id,
                item_id,
                message,
            } => {
                let item = self.item_mut(&thread_id, &turn_id, &item_id)?;
                if item.kind != ItemKind::McpToolCall {
                    return Err(ProjectionError::UnexpectedItemKind);
                }
                item.progress_messages.push(message);
            }
            ConversationNotification::ReasoningSummaryDelta {
                thread_id,
                turn_id,
                item_id,
                delta,
                summary_index,
            } => {
                let item = self.item_mut(&thread_id, &turn_id, &item_id)?;
                if item.kind != ItemKind::Reasoning {
                    return Err(ProjectionError::UnexpectedItemKind);
                }
                append_indexed(&mut item.reasoning_summary, summary_index, &delta);
            }
            ConversationNotification::ReasoningContentDelta {
                thread_id,
                turn_id,
                item_id,
                delta,
                content_index,
            } => {
                let item = self.item_mut(&thread_id, &turn_id, &item_id)?;
                if item.kind != ItemKind::Reasoning {
                    return Err(ProjectionError::UnexpectedItemKind);
                }
                append_indexed(&mut item.reasoning_content, content_index, &delta);
            }
            ConversationNotification::ItemCompleted {
                thread_id,
                turn_id,
                item,
            } => {
                let turn = self.turn_mut(&thread_id, &turn_id)?;
                upsert_item(turn, item, ItemState::Completed, true);
            }
            ConversationNotification::TurnCompleted { thread_id, turn } => {
                self.upsert_turn(&thread_id, turn, true)?;
            }
            ConversationNotification::TurnError {
                thread_id,
                turn_id,
                message,
                will_retry,
            } => {
                // A retryable stream error is a transient notice — ignore it. A non-retryable error is
                // terminal; some codex paths emit only this (no turn/completed), so fail the still-
                // running turn here instead of leaving it stuck InProgress. Idempotent — a turn already
                // settled by turn/completed is left untouched.
                if !will_retry
                    && let Ok(turn) = self.turn_mut(&thread_id, &turn_id)
                    && matches!(turn.state, TurnState::InProgress)
                {
                    turn.state = TurnState::Failed;
                    if turn.error_message.is_none() {
                        turn.error_message = Some(message);
                    }
                }
            }
            ConversationNotification::ThreadNameUpdated { thread_id, name } => {
                self.threads
                    .get_mut(&thread_id)
                    .ok_or(ProjectionError::MissingThread)?
                    .name = name;
            }
            ConversationNotification::ThreadCompacted { .. }
            | ConversationNotification::TokenUsageUpdated { .. }
            | ConversationNotification::ThreadArchived { .. }
            | ConversationNotification::ThreadUnarchived { .. } => {}
        }
        Ok(())
    }

    pub fn replace_thread(&mut self, mut snapshot: ThreadSnapshot) {
        let id = snapshot.id.clone();
        let reasoning_effort = self
            .threads
            .get(&id)
            .and_then(|thread| thread.reasoning_effort.clone());
        if snapshot.model.is_none() {
            snapshot.model = self
                .threads
                .get(&id)
                .and_then(|thread| thread.model.clone());
        }
        if snapshot.thread_source.is_none() {
            snapshot.thread_source = self
                .threads
                .get(&id)
                .and_then(|thread| thread.thread_source.clone());
        }
        if snapshot.updated_at.is_none() {
            snapshot.updated_at = self.threads.get(&id).and_then(|thread| thread.updated_at);
        }
        let is_new = !self.threads.contains_key(&id);
        let mut record = ThreadRecord::from(snapshot);
        record.reasoning_effort = reasoning_effort;
        self.threads.insert(id.clone(), record);
        if is_new {
            self.thread_order.push(id);
        }
    }

    pub fn replace_view(&mut self, thread: ThreadView) {
        let id = thread.id.clone();
        let is_new = !self.threads.contains_key(&id);
        self.threads.insert(id.clone(), ThreadRecord::from(thread));
        if is_new {
            self.thread_order.push(id);
        }
    }

    pub fn set_turn_input(
        &mut self,
        thread_id: &str,
        turn_id: &str,
        input: crate::model::TurnInputView,
    ) -> Result<(), ProjectionError> {
        let turn = self.turn_mut(thread_id, turn_id)?;
        turn.input = Some(input);
        Ok(())
    }

    pub fn thread(&self, id: &str) -> Option<ThreadView> {
        self.threads.get(id).map(ThreadRecord::view)
    }

    pub fn thread_metadata(&self, id: &str) -> Option<ThreadView> {
        self.threads.get(id).map(ThreadRecord::metadata_view)
    }

    pub fn thread_source(&self, id: &str) -> Option<&str> {
        self.threads.get(id)?.thread_source.as_deref()
    }

    pub fn thread_ids(&self) -> &[String] {
        &self.thread_order
    }

    pub fn remove_thread(&mut self, id: &str) -> bool {
        if self.threads.remove(id).is_none() {
            return false;
        }
        self.thread_order.retain(|candidate| candidate != id);
        true
    }

    pub fn update_thread_model(
        &mut self,
        thread_id: &str,
        model: String,
        model_provider: String,
    ) -> Result<(), ProjectionError> {
        self.update_thread_settings(thread_id, model, model_provider, None)
    }

    pub fn update_thread_reasoning_effort(
        &mut self,
        thread_id: &str,
        reasoning_effort: String,
    ) -> Result<(), ProjectionError> {
        self.threads
            .get_mut(thread_id)
            .ok_or(ProjectionError::MissingThread)?
            .reasoning_effort = Some(reasoning_effort);
        Ok(())
    }

    pub fn update_thread_settings(
        &mut self,
        thread_id: &str,
        model: String,
        model_provider: String,
        reasoning_effort: Option<String>,
    ) -> Result<(), ProjectionError> {
        let thread = self
            .threads
            .get_mut(thread_id)
            .ok_or(ProjectionError::MissingThread)?;
        thread.model = Some(model);
        thread.model_provider = model_provider;
        if reasoning_effort.is_some() {
            thread.reasoning_effort = reasoning_effort;
        }
        Ok(())
    }

    fn upsert_thread(&mut self, snapshot: ThreadSnapshot) {
        if let Some(thread) = self.threads.get_mut(&snapshot.id) {
            thread.name = snapshot.name;
            thread.preview = snapshot.preview;
            thread.ephemeral = snapshot.ephemeral;
            thread.model_provider = snapshot.model_provider;
            if snapshot.model.is_some() {
                thread.model = snapshot.model;
            }
            thread.cwd = snapshot.cwd;
            if snapshot.thread_source.is_some() {
                thread.thread_source = snapshot.thread_source;
            }
            if snapshot.updated_at.is_some() {
                thread.updated_at = snapshot.updated_at;
            }
            thread.recency_at = snapshot.recency_at;
            for turn in snapshot.turns {
                upsert_turn_record(thread, turn, false);
            }
        } else {
            self.replace_thread(snapshot);
        }
    }

    fn upsert_turn(
        &mut self,
        thread_id: &str,
        snapshot: TurnSnapshot,
        authoritative: bool,
    ) -> Result<(), ProjectionError> {
        let thread = self
            .threads
            .get_mut(thread_id)
            .ok_or(ProjectionError::MissingThread)?;
        upsert_turn_record(thread, snapshot, authoritative);
        Ok(())
    }

    fn turn_mut(
        &mut self,
        thread_id: &str,
        turn_id: &str,
    ) -> Result<&mut TurnRecord, ProjectionError> {
        self.threads
            .get_mut(thread_id)
            .ok_or(ProjectionError::MissingThread)?
            .turns
            .get_mut(turn_id)
            .ok_or(ProjectionError::MissingTurn)
    }

    fn item_mut(
        &mut self,
        thread_id: &str,
        turn_id: &str,
        item_id: &str,
    ) -> Result<&mut ItemView, ProjectionError> {
        self.turn_mut(thread_id, turn_id)?
            .items
            .get_mut(item_id)
            .ok_or(ProjectionError::MissingItem)
    }
}

impl From<ThreadSnapshot> for ThreadRecord {
    fn from(snapshot: ThreadSnapshot) -> Self {
        let mut record = Self {
            id: snapshot.id,
            name: snapshot.name,
            preview: snapshot.preview,
            ephemeral: snapshot.ephemeral,
            model_provider: snapshot.model_provider,
            model: snapshot.model,
            reasoning_effort: None,
            cwd: snapshot.cwd,
            thread_source: snapshot.thread_source,
            updated_at: snapshot.updated_at,
            recency_at: snapshot.recency_at,
            turns: BTreeMap::new(),
            turn_order: Vec::new(),
        };
        for turn in snapshot.turns {
            upsert_turn_record(&mut record, turn, true);
        }
        record
    }
}

impl ThreadRecord {
    fn metadata_view(&self) -> ThreadView {
        ThreadView {
            id: self.id.clone(),
            name: self.name.clone(),
            preview: self.preview.clone(),
            ephemeral: self.ephemeral,
            model_provider: self.model_provider.clone(),
            model: self.model.clone(),
            reasoning_effort: self.reasoning_effort.clone(),
            cwd: self.cwd.clone(),
            thread_source: self.thread_source.clone(),
            updated_at: self.updated_at,
            recency_at: self.recency_at,
            turns: Vec::new(),
        }
    }

    fn view(&self) -> ThreadView {
        let mut view = self.metadata_view();
        view.turns = self
            .turn_order
            .iter()
            .filter_map(|id| self.turns.get(id))
            .map(TurnRecord::view)
            .collect();
        view
    }
}

impl From<ThreadView> for ThreadRecord {
    fn from(view: ThreadView) -> Self {
        let mut turns = BTreeMap::new();
        let mut turn_order = Vec::with_capacity(view.turns.len());
        for turn in view.turns {
            turn_order.push(turn.id.clone());
            turns.insert(turn.id.clone(), TurnRecord::from(turn));
        }
        Self {
            id: view.id,
            name: view.name,
            preview: view.preview,
            ephemeral: view.ephemeral,
            model_provider: view.model_provider,
            model: view.model,
            reasoning_effort: view.reasoning_effort,
            cwd: view.cwd,
            thread_source: view.thread_source,
            updated_at: view.updated_at,
            recency_at: view.recency_at,
            turns,
            turn_order,
        }
    }
}

impl From<TurnView> for TurnRecord {
    fn from(view: TurnView) -> Self {
        let mut items = BTreeMap::new();
        let mut item_order = Vec::with_capacity(view.items.len());
        for item in view.items {
            item_order.push(item.id.clone());
            items.insert(item.id.clone(), item);
        }
        Self {
            id: view.id,
            state: view.state,
            error_message: view.error_message,
            started_at: view.started_at,
            completed_at: view.completed_at,
            duration_ms: view.duration_ms,
            input: view.input,
            items,
            item_order,
        }
    }
}

impl TurnRecord {
    fn new(snapshot: TurnSnapshot, authoritative: bool) -> Self {
        let mut record = Self {
            id: snapshot.id,
            state: turn_state(snapshot.status),
            error_message: snapshot.error.map(|error| error.message),
            started_at: snapshot.started_at,
            completed_at: snapshot.completed_at,
            duration_ms: snapshot.duration_ms,
            input: None,
            items: BTreeMap::new(),
            item_order: Vec::new(),
        };
        for item in snapshot.items {
            upsert_item(
                &mut record,
                item,
                if authoritative {
                    ItemState::Completed
                } else {
                    ItemState::Streaming
                },
                true,
            );
        }
        record
    }

    fn view(&self) -> TurnView {
        TurnView {
            id: self.id.clone(),
            state: self.state,
            items: self
                .item_order
                .iter()
                .filter_map(|id| self.items.get(id).cloned())
                .collect(),
            input: self.input.clone(),
            started_at: self.started_at,
            completed_at: self.completed_at,
            duration_ms: self.duration_ms,
            error_message: self.error_message.clone(),
        }
    }
}

fn upsert_turn_record(thread: &mut ThreadRecord, snapshot: TurnSnapshot, authoritative: bool) {
    let id = snapshot.id.clone();
    if let Some(turn) = thread.turns.get_mut(&id) {
        turn.state = turn_state(snapshot.status);
        turn.error_message = snapshot.error.map(|error| error.message);
        turn.started_at = snapshot.started_at.or(turn.started_at);
        turn.completed_at = snapshot.completed_at.or(turn.completed_at);
        turn.duration_ms = snapshot.duration_ms.or(turn.duration_ms);
        if authoritative {
            reconcile_authoritative_message_ids(turn, &snapshot.items);
        }
        for item in snapshot.items {
            upsert_item(
                turn,
                item,
                if authoritative {
                    ItemState::Completed
                } else {
                    ItemState::Streaming
                },
                authoritative,
            );
        }
    } else {
        thread
            .turns
            .insert(id.clone(), TurnRecord::new(snapshot, authoritative));
        thread.turn_order.push(id);
    }
}

fn reconcile_authoritative_message_ids(turn: &mut TurnRecord, authoritative: &[ItemSnapshot]) {
    let authoritative_ids = authoritative
        .iter()
        .map(|item| item.id.as_str())
        .collect::<std::collections::BTreeSet<_>>();
    for item in authoritative {
        if turn.items.contains_key(&item.id) {
            continue;
        }
        let Some(alias) = turn.item_order.iter().find_map(|candidate_id| {
            if authoritative_ids.contains(candidate_id.as_str()) {
                return None;
            }
            turn.items
                .get(candidate_id)
                .filter(|candidate| same_message_snapshot(candidate, item))
                .map(|_| candidate_id.clone())
        }) else {
            continue;
        };
        turn.items.remove(&alias);
        if let Some(position) = turn.item_order.iter().position(|id| id == &alias) {
            turn.item_order[position] = item.id.clone();
        }
    }
}

fn same_message_snapshot(candidate: &ItemView, authoritative: &ItemSnapshot) -> bool {
    match (&candidate.kind, &authoritative.body) {
        (ItemKind::UserMessage, ItemBody::UserMessage { text })
        | (ItemKind::AgentMessage, ItemBody::AgentMessage { text }) => {
            !text.is_empty() && candidate.text.as_deref() == Some(text)
        }
        _ => false,
    }
}

fn upsert_item(turn: &mut TurnRecord, snapshot: ItemSnapshot, state: ItemState, replace: bool) {
    let id = snapshot.id.clone();
    if replace || !turn.items.contains_key(&id) {
        let mut next = item_view(snapshot, state);
        if let Some(previous) = turn.items.get(&id)
            && previous.kind == next.kind
        {
            next.progress_messages = previous.progress_messages.clone();
            next.terminal_interaction_count = previous.terminal_interaction_count;
            if next.kind == ItemKind::CommandExecution
                && !next.details.iter().any(|detail| detail.label == "Process")
                && let Some(process) = previous
                    .details
                    .iter()
                    .find(|detail| detail.label == "Process")
            {
                set_detail(&mut next.details, "Process", process.value.clone());
            }
        }
        turn.items.insert(id.clone(), next);
    }
    if !turn.item_order.contains(&id) {
        turn.item_order.push(id);
    }
}

fn item_view(snapshot: ItemSnapshot, state: ItemState) -> ItemView {
    let mut view = ItemView {
        id: snapshot.id,
        kind: ItemKind::Unknown,
        state,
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
    };
    match snapshot.body {
        ItemBody::UserInput { answers } => {
            view.kind = ItemKind::UserInput;
            view.details = answers
                .into_iter()
                .map(|(label, value)| ItemDetailView { label, value })
                .collect();
        }
        ItemBody::UserMessage { text } => {
            view.kind = ItemKind::UserMessage;
            view.text = Some(text);
        }
        ItemBody::HookPrompt { text, hook_run_ids } => {
            view.kind = ItemKind::HookPrompt;
            view.text = Some(text);
            for hook_run_id in hook_run_ids {
                view.details.push(ItemDetailView {
                    label: "Hook run".to_string(),
                    value: hook_run_id,
                });
            }
        }
        ItemBody::AgentMessage { text } => {
            view.kind = ItemKind::AgentMessage;
            view.text = Some(text);
        }
        ItemBody::Reasoning { summary, content } => {
            view.kind = ItemKind::Reasoning;
            view.reasoning_summary = summary;
            view.reasoning_content = content;
        }
        ItemBody::CommandExecution {
            command,
            cwd,
            process_id,
            source,
            status,
            command_actions,
            aggregated_output,
            exit_code,
            duration_ms,
        } => {
            view.kind = ItemKind::CommandExecution;
            view.input_summary = Some(command.clone());
            view.command = Some(command);
            view.cwd = Some(cwd.clone());
            view.output = aggregated_output;
            view.exit_code = exit_code;
            view.duration_ms = duration_ms;
            view.activity_status = Some(execution_status_name(status).to_string());
            view.error_message = command_error(status, exit_code);
            view.details.push(ItemDetailView {
                label: "Working directory".to_string(),
                value: cwd,
            });
            view.details.push(ItemDetailView {
                label: "Source".to_string(),
                value: source,
            });
            if let Some(process_id) = process_id {
                view.details.push(ItemDetailView {
                    label: "Process".to_string(),
                    value: process_id,
                });
            }
            for action in command_actions {
                view.details.push(ItemDetailView {
                    label: "Action".to_string(),
                    value: action,
                });
            }
        }
        ItemBody::FileChange { changes, status } => {
            view.kind = ItemKind::FileChange;
            view.activity_status = Some(execution_status_name(status).to_string());
            view.file_changes = changes.into_iter().map(file_change_view).collect();
            view.input_summary = Some(file_change_summary(view.file_changes.len()));
            view.error_message = status_error(status, "File change");
        }
        ItemBody::McpToolCall {
            server,
            tool,
            status,
            arguments,
            plugin_id,
            resource_uri,
            app_name,
            action_name,
            result,
            error,
            duration_ms,
        } => {
            view.kind = ItemKind::McpToolCall;
            view.tool_namespace = Some(server.clone());
            view.tool_name = Some(tool.clone());
            view.activity_status = Some(execution_status_name(status).to_string());
            view.input_summary = arguments;
            view.output = result;
            view.error_message = error.or_else(|| status_error(status, "Tool call"));
            view.duration_ms = duration_ms;
            view.details.push(ItemDetailView {
                label: "Server".to_string(),
                value: server,
            });
            view.details.push(ItemDetailView {
                label: "Tool".to_string(),
                value: tool,
            });
            push_optional_detail(&mut view.details, "Plugin", plugin_id);
            push_optional_detail(&mut view.details, "Resource", resource_uri);
            push_optional_detail(&mut view.details, "App", app_name);
            push_optional_detail(&mut view.details, "Action", action_name);
        }
        ItemBody::DynamicToolCall {
            namespace,
            tool,
            status,
            arguments,
            result,
            success,
            duration_ms,
        } => {
            view.kind = ItemKind::DynamicToolCall;
            view.tool_namespace = namespace.clone();
            view.tool_name = Some(tool.clone());
            view.tool_success = success;
            view.activity_status = Some(execution_status_name(status).to_string());
            view.input_summary = arguments;
            view.output = result;
            view.duration_ms = duration_ms;
            view.error_message = if success == Some(false) {
                Some("Tool call reported failure".to_string())
            } else {
                status_error(status, "Tool call")
            };
            push_optional_detail(&mut view.details, "Namespace", namespace);
            view.details.push(ItemDetailView {
                label: "Tool".to_string(),
                value: tool,
            });
        }
        ItemBody::CollabAgentToolCall {
            tool,
            status,
            sender_thread_id,
            receiver_thread_ids,
            prompt,
            model,
            reasoning_effort,
            agent_states,
        } => {
            view.kind = ItemKind::CollabAgentToolCall;
            view.tool_name = Some(tool);
            view.activity_status = Some(execution_status_name(status).to_string());
            view.input_summary = prompt;
            view.error_message = status_error(status, "Collaboration tool");
            view.details.push(ItemDetailView {
                label: "Sender".to_string(),
                value: sender_thread_id,
            });
            if !receiver_thread_ids.is_empty() {
                view.details.push(ItemDetailView {
                    label: "Receivers".to_string(),
                    value: receiver_thread_ids.join(", "),
                });
            }
            push_optional_detail(&mut view.details, "Model", model);
            push_optional_detail(&mut view.details, "Reasoning effort", reasoning_effort);
            for agent in agent_states {
                let value = agent
                    .message
                    .map(|message| format!("{} · {message}", agent.status))
                    .unwrap_or(agent.status);
                view.details.push(ItemDetailView {
                    label: format!("Agent {}", agent.thread_id),
                    value,
                });
            }
        }
        ItemBody::SubAgentActivity {
            kind,
            agent_thread_id,
            agent_path,
        } => {
            view.kind = ItemKind::SubAgentActivity;
            view.text = Some(agent_path);
            view.activity_status = Some(kind);
            view.details.push(ItemDetailView {
                label: "Agent thread".to_string(),
                value: agent_thread_id,
            });
        }
        ItemBody::WebSearch { query, action } => {
            view.kind = ItemKind::WebSearch;
            view.text = Some(query);
            match action {
                Some(WebSearchActionSnapshot::Search { query, queries }) => {
                    view.web_search_action = Some(WebSearchActionKind::Search);
                    view.web_search_queries = if queries.is_empty() {
                        query.into_iter().collect()
                    } else {
                        queries
                    };
                }
                Some(WebSearchActionSnapshot::OpenPage { url }) => {
                    view.web_search_action = Some(WebSearchActionKind::OpenPage);
                    view.web_search_url = url;
                }
                Some(WebSearchActionSnapshot::FindInPage { url, pattern }) => {
                    view.web_search_action = Some(WebSearchActionKind::FindInPage);
                    view.web_search_url = url;
                    view.web_search_pattern = pattern;
                }
                Some(WebSearchActionSnapshot::Other) => {
                    view.web_search_action = Some(WebSearchActionKind::Other);
                }
                None => {}
            }
        }
        ItemBody::Plan { text } => {
            view.kind = ItemKind::Plan;
            view.text = Some(text);
        }
        ItemBody::ImageView { path } => {
            view.kind = ItemKind::ImageView;
            view.text = Some(path);
        }
        ItemBody::Sleep { duration_ms } => {
            view.kind = ItemKind::Sleep;
            view.duration_ms = Some(duration_ms);
        }
        ItemBody::ImageGeneration {
            status,
            revised_prompt,
            saved_path,
            result_available,
        } => {
            view.kind = ItemKind::ImageGeneration;
            view.text = revised_prompt;
            view.activity_status = Some(status);
            view.saved_path = saved_path;
            view.result_available = Some(result_available);
        }
        ItemBody::EnteredReviewMode { review } => {
            view.kind = ItemKind::ReviewMode;
            view.text = Some(review);
            view.activity_status = Some("entered".to_string());
        }
        ItemBody::ExitedReviewMode { review } => {
            view.kind = ItemKind::ReviewMode;
            view.text = Some(review);
            view.activity_status = Some("exited".to_string());
        }
        ItemBody::ContextCompaction => {
            view.kind = ItemKind::ContextCompaction;
        }
        ItemBody::Unknown { diagnostic_code } => {
            view.diagnostic_code = Some(diagnostic_code);
        }
    }
    view
}

fn execution_status_name(status: ItemExecutionStatus) -> &'static str {
    match status {
        ItemExecutionStatus::InProgress => "inProgress",
        ItemExecutionStatus::Completed => "completed",
        ItemExecutionStatus::Failed => "failed",
        ItemExecutionStatus::Declined => "declined",
        ItemExecutionStatus::Unknown => "unknown",
    }
}

fn status_error(status: ItemExecutionStatus, subject: &str) -> Option<String> {
    match status {
        ItemExecutionStatus::Failed => Some(format!("{subject} failed")),
        ItemExecutionStatus::Declined => Some(format!("{subject} was declined")),
        _ => None,
    }
}

fn command_error(status: ItemExecutionStatus, exit_code: Option<i64>) -> Option<String> {
    match (status, exit_code) {
        (ItemExecutionStatus::Failed, Some(exit_code)) => {
            Some(format!("Command failed with exit code {exit_code}"))
        }
        (ItemExecutionStatus::Failed, None) => Some("Command failed".to_string()),
        (ItemExecutionStatus::Declined, _) => Some("Command was declined".to_string()),
        _ => None,
    }
}

fn file_change_view(change: catalyst_protocol::FileUpdateSnapshot) -> FileChangeView {
    FileChangeView {
        path: change.path,
        kind: match change.kind {
            FileChangeKindSnapshot::Add => "add",
            FileChangeKindSnapshot::Delete => "delete",
            FileChangeKindSnapshot::Update => "update",
            FileChangeKindSnapshot::Unknown => "unknown",
        }
        .to_string(),
        diff: change.diff,
        move_path: change.move_path,
    }
}

fn file_change_summary(count: usize) -> String {
    match count {
        1 => "1 file".to_string(),
        count => format!("{count} files"),
    }
}

fn push_optional_detail(details: &mut Vec<ItemDetailView>, label: &str, value: Option<String>) {
    if let Some(value) = value {
        details.push(ItemDetailView {
            label: label.to_string(),
            value,
        });
    }
}

fn set_detail(details: &mut Vec<ItemDetailView>, label: &str, value: String) {
    if let Some(detail) = details.iter_mut().find(|detail| detail.label == label) {
        detail.value = value;
    } else {
        details.push(ItemDetailView {
            label: label.to_string(),
            value,
        });
    }
}

fn turn_state(status: TurnStatus) -> TurnState {
    match status {
        TurnStatus::Completed => TurnState::Completed,
        TurnStatus::Interrupted => TurnState::Interrupted,
        TurnStatus::Failed => TurnState::Failed,
        TurnStatus::InProgress => TurnState::InProgress,
    }
}

fn append_indexed(parts: &mut Vec<String>, index: usize, delta: &str) {
    if parts.len() <= index {
        parts.resize(index + 1, String::new());
    }
    parts[index].push_str(delta);
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum ProjectionError {
    #[error("conversation projection thread is missing")]
    MissingThread,
    #[error("conversation projection turn is missing")]
    MissingTurn,
    #[error("conversation projection item is missing")]
    MissingItem,
    #[error("conversation projection item kind does not accept this event")]
    UnexpectedItemKind,
}

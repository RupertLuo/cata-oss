// Boundary: Local Backend Runtime-to-Local-API event projection; filters internal threads and publishes
// typed product/runtime events without owning product workflow or durable state.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::Arc;
use std::time::Duration;

use catalyst_local_api::{ApiState, ProductState};
use tokio::sync::OwnedMutexGuard;
use tokio::sync::{broadcast, oneshot};
use tokio::task::JoinHandle;
use tokio::time::MissedTickBehavior;

use crate::{
    CodexConversationRuntime, ConversationUpdate, LocalBackendCommandPort, RuntimeState,
    map_interaction_resource, map_thread_resource,
};

pub struct EventBridge {
    shutdown: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<()>>,
}

impl EventBridge {
    pub fn spawn(runtime: CodexConversationRuntime, state: ApiState) -> Self {
        Self::spawn_inner(runtime, state, None)
    }

    pub fn spawn_with_owner_guard(
        runtime: CodexConversationRuntime,
        state: ApiState,
        command_port: Arc<LocalBackendCommandPort>,
    ) -> Self {
        Self::spawn_inner(runtime, state, Some(command_port))
    }

    fn spawn_inner(
        runtime: CodexConversationRuntime,
        state: ApiState,
        command_port: Option<Arc<LocalBackendCommandPort>>,
    ) -> Self {
        let mut updates = runtime.subscribe_updates();
        let (shutdown, mut shutdown_requested) = oneshot::channel();
        let task = tokio::spawn(async move {
            let mut hidden_threads = BTreeSet::new();
            let mut pending_threads = BTreeMap::new();
            let mut pending_updates = VecDeque::new();
            let mut publication_gap = false;
            let mut updates_closed = false;
            let mut frame = tokio::time::interval(Duration::from_millis(16));
            frame.set_missed_tick_behavior(MissedTickBehavior::Delay);
            'bridge: loop {
                tokio::select! {
                    biased;
                    _ = &mut shutdown_requested => break,
                    _ = frame.tick(), if publication_gap || !pending_threads.is_empty() || !pending_updates.is_empty() => {
                        let lease = account_event_publication_lease(
                            command_port.as_deref(),
                            &state,
                        );
                        tokio::pin!(lease);
                        let lease = loop {
                            tokio::select! {
                                biased;
                                _ = &mut shutdown_requested => break 'bridge,
                                lease = &mut lease => break lease,
                                update = updates.recv(), if !updates_closed => match update {
                                    Ok(update) => {
                                        if !publication_gap {
                                            pending_updates.push_back(update);
                                        }
                                    }
                                    Err(broadcast::error::RecvError::Lagged(_)) => {
                                        pending_updates.clear();
                                        pending_threads.clear();
                                        publication_gap = true;
                                    }
                                    Err(broadcast::error::RecvError::Closed) => {
                                        updates_closed = true;
                                    }
                                },
                            }
                        };
                        let Ok(lease) = lease else {
                            pending_updates.clear();
                            pending_threads.clear();
                            publication_gap = true;
                            continue;
                        };
                        if publication_gap {
                            pending_updates.clear();
                            pending_threads.clear();
                            state.publish_event(
                                "runtime.resyncRequired",
                                serde_json::json!({"reason": "event_publication_gap"}),
                            );
                            publication_gap = false;
                        } else {
                            while let Some(update) = pending_updates.pop_front() {
                                match update {
                                ConversationUpdate::ThreadChanged { thread_id } => {
                                    if hidden_thread(&runtime, &thread_id, &mut hidden_threads, command_port.as_deref()) {
                                        pending_threads.remove(&thread_id);
                                    } else {
                                        queue_thread_publication(
                                            &mut pending_threads,
                                            thread_id,
                                            ThreadPublicationMode::Full,
                                        );
                                    }
                                }
                                ConversationUpdate::TerminalCheckpoint { thread_id, turn_id } => {
                                    if hidden_thread(&runtime, &thread_id, &mut hidden_threads, command_port.as_deref()) {
                                        pending_threads.remove(&thread_id);
                                    } else {
                                        queue_thread_publication(
                                            &mut pending_threads,
                                            thread_id,
                                            ThreadPublicationMode::TerminalIdentity { turn_id },
                                        );
                                    }
                                }
                                ConversationUpdate::ThreadArchived { thread_id } => {
                                    pending_threads.remove(&thread_id);
                                    if hidden_thread(&runtime, &thread_id, &mut hidden_threads, command_port.as_deref()) {
                                        hidden_threads.remove(&thread_id);
                                    } else {
                                        state.publish_event(
                                            "thread.archived",
                                            serde_json::json!({"threadId": thread_id}),
                                        );
                                    }
                                }
                                ConversationUpdate::ThreadUnarchived { thread_id } => {
                                    pending_threads.remove(&thread_id);
                                    if !hidden_thread(&runtime, &thread_id, &mut hidden_threads, command_port.as_deref()) {
                                        state.publish_event(
                                            "thread.unarchived",
                                            serde_json::json!({"threadId": thread_id}),
                                        );
                                    }
                                }
                                ConversationUpdate::CompactionChanged { thread_id, compacting } => {
                                    if !hidden_thread(&runtime, &thread_id, &mut hidden_threads, command_port.as_deref()) {
                                        state.publish_event(
                                            "thread.compactionChanged",
                                            serde_json::json!({
                                                "threadId": thread_id,
                                                "compacting": compacting,
                                            }),
                                        );
                                    }
                                }
                                ConversationUpdate::ContextUsageChanged { thread_id, usage } => {
                                    if !hidden_thread(&runtime, &thread_id, &mut hidden_threads, command_port.as_deref()) {
                                        state.publish_event(
                                            "thread.contextUsageUpdated",
                                            serde_json::json!({
                                                "threadId": thread_id,
                                                "usage": usage,
                                            }),
                                        );
                                    }
                                }
                                ConversationUpdate::AccountUsageChanged {
                                    account_epoch,
                                    usage,
                                } => {
                                    state.publish_event(
                                        "account.usageUpdated",
                                        serde_json::json!({
                                            "accountEpoch": account_epoch,
                                            "usage": usage,
                                        }),
                                    );
                                }
                                ConversationUpdate::ChatNotification { method, params } => {
                                    // Forward the raw Agent Runtime chat notification straight to the frontend,
                                    // uncoalesced — mirrors the official desktop's per-notification broadcast.
                                    // The frontend folds it incrementally; no snapshot is produced here.
                                    let hidden = params
                                        .get("threadId")
                                        .and_then(serde_json::Value::as_str)
                                        .is_some_and(|thread_id| {
                                            hidden_thread(&runtime, thread_id, &mut hidden_threads, command_port.as_deref())
                                        })
                                        || command_port.as_ref().is_some_and(|port| {
                                            !port.workspace_event_visible_to_active_owner(&method, &params)
                                        });
                                    if !hidden {
                                        state.publish_event(method, params);
                                    }
                                }
                                ConversationUpdate::ResyncRequired { thread_id } => {
                                    if !thread_id.is_empty()
                                        && hidden_thread(&runtime, &thread_id, &mut hidden_threads, command_port.as_deref())
                                    {
                                        pending_threads.remove(&thread_id);
                                    } else {
                                        if thread_id.is_empty() {
                                            pending_threads.clear();
                                        } else {
                                            pending_threads.remove(&thread_id);
                                        }
                                        state.publish_event(
                                            "runtime.resyncRequired",
                                            serde_json::json!({
                                                "reason": "projection_gap",
                                                "threadId": thread_id,
                                            }),
                                        );
                                    }
                                }
                                ConversationUpdate::InteractionsChanged => {
                                    publish_pending_threads(&runtime, &state, &mut pending_threads, command_port.as_deref());
                                    let data = runtime
                                        .pending_interactions()
                                        .into_iter()
                                        .filter(|interaction| command_port.as_ref().is_none_or(|port| {
                                            port.thread_visible_to_active_owner(&interaction.thread_id)
                                        }))
                                        .map(map_interaction_resource)
                                        .collect::<Vec<_>>();
                                    state.publish_event(
                                        "interaction.updated",
                                        serde_json::json!({"data": data}),
                                    );
                                }
                                ConversationUpdate::StateChanged(runtime_state) => {
                                    publish_pending_threads(&runtime, &state, &mut pending_threads, command_port.as_deref());
                                    let product_state = match runtime_state {
                                        RuntimeState::Ready => ProductState::Ready,
                                        RuntimeState::Degraded => ProductState::Degraded,
                                    };
                                    state.apply_product_state(product_state);
                                }
                                }
                            }
                            publish_pending_threads(&runtime, &state, &mut pending_threads, command_port.as_deref());
                        }
                        drop(lease);
                        if updates_closed {
                            break;
                        }
                    },
                    update = updates.recv(), if !updates_closed => match update {
                        Ok(update) => pending_updates.push_back(update),
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            pending_updates.clear();
                            pending_threads.clear();
                            publication_gap = true;
                        }
                        Err(broadcast::error::RecvError::Closed) => {
                            pending_updates.clear();
                            pending_threads.clear();
                            break 'bridge;
                        }
                    },
                }
            }
        });
        Self {
            shutdown: Some(shutdown),
            task: Some(task),
        }
    }

    /// Stops publication and joins the bridge task. Composition shutdown must call this before
    /// tearing down the Runtime whose updates this bridge consumes.
    pub async fn shutdown(mut self) {
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

async fn account_event_publication_lease(
    command_port: Option<&LocalBackendCommandPort>,
    state: &ApiState,
) -> Result<Option<OwnedMutexGuard<()>>, ()> {
    match command_port {
        Some(port) => port
            .account_event_publication_lease(state)
            .await
            .map(Some)
            .ok_or(()),
        None => Ok(None),
    }
}

fn publish_pending_threads(
    runtime: &CodexConversationRuntime,
    state: &ApiState,
    pending_threads: &mut BTreeMap<String, ThreadPublicationMode>,
    command_port: Option<&LocalBackendCommandPort>,
) {
    for (thread_id, mode) in std::mem::take(pending_threads) {
        if runtime.thread_is_internal(&thread_id)
            || command_port.is_some_and(|port| !port.thread_visible_to_active_owner(&thread_id))
        {
            continue;
        }
        match mode {
            ThreadPublicationMode::Full => {
                let Some(thread) = runtime.snapshot(&thread_id) else {
                    continue;
                };
                let payload = serde_json::to_value(map_thread_resource(thread))
                    .unwrap_or_else(|_| serde_json::json!({}));
                state.publish_event("thread.updated", payload);
            }
            ThreadPublicationMode::TerminalIdentity { turn_id } => {
                state.publish_event(
                    "thread.updated",
                    serde_json::json!({"threadId": thread_id, "turnId": turn_id}),
                );
            }
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum ThreadPublicationMode {
    TerminalIdentity { turn_id: String },
    Full,
}

fn queue_thread_publication(
    pending_threads: &mut BTreeMap<String, ThreadPublicationMode>,
    thread_id: String,
    mode: ThreadPublicationMode,
) {
    pending_threads
        .entry(thread_id)
        .and_modify(|pending| {
            if mode == ThreadPublicationMode::Full {
                *pending = mode.clone();
            }
        })
        .or_insert(mode);
}

fn hidden_thread(
    runtime: &CodexConversationRuntime,
    thread_id: &str,
    hidden_threads: &mut BTreeSet<String>,
    command_port: Option<&LocalBackendCommandPort>,
) -> bool {
    if command_port.is_some_and(|port| !port.thread_visible_to_active_owner(thread_id)) {
        return true;
    }
    if hidden_threads.contains(thread_id) {
        return true;
    }
    let hidden = runtime.thread_is_internal(thread_id);
    if hidden {
        hidden_threads.insert(thread_id.to_owned());
    }
    hidden
}

impl Drop for EventBridge {
    fn drop(&mut self) {
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_thread_publication_wins_over_terminal_identity_in_one_frame() {
        let mut pending = BTreeMap::new();
        queue_thread_publication(
            &mut pending,
            "thread-1".to_owned(),
            ThreadPublicationMode::TerminalIdentity {
                turn_id: "turn-1".to_owned(),
            },
        );
        queue_thread_publication(
            &mut pending,
            "thread-1".to_owned(),
            ThreadPublicationMode::Full,
        );
        queue_thread_publication(
            &mut pending,
            "thread-1".to_owned(),
            ThreadPublicationMode::TerminalIdentity {
                turn_id: "turn-1".to_owned(),
            },
        );

        assert_eq!(pending["thread-1"], ThreadPublicationMode::Full);
    }
}

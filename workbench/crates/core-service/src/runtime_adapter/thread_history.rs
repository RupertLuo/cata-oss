//! Loads bounded history pages and merges them with the latest conversation projection.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::Ordering;

use catalyst_codex_runtime_client::SessionError;
use catalyst_projections::{ProjectionStore, ThreadView, TurnState, TurnView};
use catalyst_protocol::TurnSnapshot;

use super::thread_load_state::HistoryCursorError;
use super::{
    CodexConversationRuntime, RuntimeError, RuntimeThreadHistoryPage, map_turn_input, write_lock,
};

impl CodexConversationRuntime {
    pub async fn read_thread_history(
        &self,
        thread_id: &str,
        cursor: Option<String>,
        limit: u32,
    ) -> Result<RuntimeThreadHistoryPage, RuntimeError> {
        self.require_ready()?;
        if thread_id.is_empty() || thread_id.len() > 512 || !(1..=100).contains(&limit) {
            return Err(RuntimeError::HistoryRequestInvalid);
        }
        if cursor
            .as_ref()
            .is_some_and(|value| value.is_empty() || value.len() > 4096)
        {
            return Err(RuntimeError::HistoryCursorInvalid);
        }
        let _thread_guard = self.thread_load_state.lock_thread(thread_id).await;
        let request_epoch = self.account_epoch.load(Ordering::Acquire);
        let upstream_cursor = match cursor.as_deref() {
            Some(handle) => Some(
                self.thread_load_state
                    .reserve_history_cursor(thread_id, request_epoch, handle)
                    .ok_or(RuntimeError::HistoryCursorInvalid)?,
            ),
            None => None,
        };

        let captured = self.snapshot(thread_id);
        // Reading history never loads the thread in the Agent Runtime. `thread/resume` also spawns
        // a session, starts the configured MCP servers, rebuilds the config, and replays the whole
        // rollout; a read needs none of that. Loading stays deferred to `ensure_thread_loaded`,
        // which every mutation path already calls before it touches the thread.
        let page = match self
            .session
            .list_thread_turns(thread_id, upstream_cursor.clone(), limit)
            .await
        {
            Ok(page) => page,
            Err(error) => {
                let mapped = map_history_page_error(error, cursor.is_some());
                if matches!(mapped, RuntimeError::HistoryCursorInvalid)
                    && let Some(handle) = cursor.as_deref()
                {
                    self.thread_load_state.invalidate_history_cursor(handle);
                }
                return Err(mapped);
            }
        };
        let mut page_turns = page.data;
        page_turns.reverse();
        let page_turn_ids = page_turns
            .iter()
            .map(|turn| turn.id.clone())
            .collect::<BTreeSet<_>>();
        if page_turns.len() > limit as usize || page_turn_ids.len() != page_turns.len() {
            return Err(RuntimeError::ProjectionUnavailable);
        }
        let existing = self.snapshot(thread_id);
        if cursor.is_none()
            && existing.as_ref().is_some_and(|thread| {
                thread.turns.iter().any(|turn| {
                    turn.state == TurnState::InProgress && !page_turn_ids.contains(turn.id.as_str())
                })
            })
        {
            return Err(RuntimeError::ProjectionUnavailable);
        }
        if page.next_cursor.as_ref().is_some_and(|next| {
            next.is_empty() || next.len() > 4096 || upstream_cursor.as_ref() == Some(next)
        }) {
            return Err(RuntimeError::ProjectionUnavailable);
        }

        let mut page_views = page_turns
            .into_iter()
            .map(turn_snapshot_view)
            .collect::<Result<Vec<_>, _>>()?;
        self.hydrate_history_page_inputs(thread_id, &mut page_views)
            .await?;
        if self.account_epoch.load(Ordering::Acquire) != request_epoch {
            return Err(RuntimeError::HistoryCursorInvalid);
        }
        // Thread-list hydration owns projected metadata, so a first page normally merges into an
        // existing projection. Only a thread this process has never projected needs the metadata
        // read, and that read returns no turns.
        let metadata = if cursor.is_none() && captured.is_none() && existing.is_none() {
            Some(self.session.read_thread_metadata(thread_id).await?)
        } else {
            None
        };
        let (thread, response_turns) = if cursor.is_some() {
            (
                self.metadata_snapshot(thread_id)
                    .ok_or(RuntimeError::UnknownThread)?,
                page_views.clone(),
            )
        } else {
            let mut projections = write_lock(&self.projections);
            // Recheck inside the projection critical section: an account epoch that advanced while
            // the page was in flight must not have its cleared projection revived by this write.
            if self.account_epoch.load(Ordering::Acquire) != request_epoch {
                return Err(RuntimeError::HistoryCursorInvalid);
            }
            let current = projections.thread(thread_id);
            let merged = merge_latest_history_page(captured, current, metadata, &page_views, true)?;
            projections.replace_view(merged);
            let thread = projections
                .thread(thread_id)
                .ok_or(RuntimeError::ProjectionUnavailable)?;
            let response_turns = thread
                .turns
                .iter()
                .filter(|turn| page_turn_ids.contains(turn.id.as_str()))
                .cloned()
                .collect();
            drop(projections);
            self.thread_load_state.bump_projection(thread_id);
            (thread, response_turns)
        };
        if self.account_epoch.load(Ordering::Acquire) != request_epoch {
            return Err(RuntimeError::HistoryCursorInvalid);
        }
        let next_cursor = self
            .thread_load_state
            .replace_history_cursor(
                thread_id,
                request_epoch,
                cursor.as_deref(),
                page.next_cursor,
            )
            .map_err(|error| match error {
                HistoryCursorError::Invalid => RuntimeError::HistoryCursorInvalid,
                HistoryCursorError::Unavailable => RuntimeError::ProjectionUnavailable,
            })?;
        let active_turn_id = self
            .snapshot(thread_id)
            .into_iter()
            .flat_map(|thread| thread.turns)
            .rfind(|turn| turn.state == TurnState::InProgress)
            .map(|turn| turn.id.clone());
        Ok(RuntimeThreadHistoryPage {
            thread,
            turns: response_turns,
            next_cursor,
            active_turn_id,
        })
    }

    async fn hydrate_history_page_inputs(
        &self,
        thread_id: &str,
        page: &mut [TurnView],
    ) -> Result<(), RuntimeError> {
        if page.is_empty() {
            return Ok(());
        }
        let requested = page
            .iter()
            .map(|turn| turn.id.clone())
            .collect::<BTreeSet<_>>();
        let projected_request_ids = self
            .snapshot(thread_id)
            .into_iter()
            .flat_map(|thread| thread.turns)
            .filter(|turn| requested.contains(&turn.id))
            .filter_map(|turn| turn.input.map(|input| (turn.id, input.client_request_id)))
            .collect::<BTreeMap<_, _>>();
        let response = self
            .session
            .list_turn_inputs(thread_id, requested.iter().cloned().collect())
            .await?;
        let mut returned = BTreeSet::new();
        // A fork copies its source's turn ids, and `catalyst/turn-inputs/list` answers those from
        // the ancestor's stored snapshot, so `input.thread_id` names the source rather than the
        // Thread asked about. Only the turn ids are ours to police.
        if response.inputs.iter().any(|input| {
            !requested.contains(&input.turn_id) || !returned.insert(input.turn_id.clone())
        }) {
            return Err(RuntimeError::ProjectionUnavailable);
        }
        for input in response.inputs {
            let turn_id = input.turn_id.clone();
            let mut mapped = map_turn_input(input);
            if let Some(projected) = projected_request_ids.get(&turn_id) {
                mapped.client_request_id = projected.clone();
            }
            let turn = page
                .iter_mut()
                .find(|turn| turn.id == turn_id)
                .ok_or(RuntimeError::ProjectionUnavailable)?;
            turn.input = Some(mapped);
        }
        Ok(())
    }
}

pub(super) fn turn_snapshot_view(turn: TurnSnapshot) -> Result<TurnView, RuntimeError> {
    let mut projections = ProjectionStore::default();
    projections.replace_thread(catalyst_protocol::ThreadSnapshot {
        id: "history-page".to_owned(),
        name: None,
        preview: String::new(),
        ephemeral: false,
        model_provider: String::new(),
        model: None,
        cwd: String::new(),
        thread_source: None,
        updated_at: None,
        recency_at: None,
        turns: vec![turn],
    });
    projections
        .thread("history-page")
        .and_then(|thread| thread.turns.into_iter().next())
        .ok_or(RuntimeError::ProjectionUnavailable)
}

pub(super) fn merge_latest_history_page(
    captured: Option<ThreadView>,
    current: Option<ThreadView>,
    metadata: Option<catalyst_protocol::ThreadSnapshot>,
    page: &[TurnView],
    generation_changed: bool,
) -> Result<ThreadView, RuntimeError> {
    let mut base = if let Some(metadata) = metadata {
        let mut projections = ProjectionStore::default();
        projections.replace_thread(metadata);
        projections
            .thread_ids()
            .first()
            .and_then(|id| projections.thread(id))
            .ok_or(RuntimeError::ProjectionUnavailable)?
    } else {
        current
            .clone()
            .or_else(|| captured.clone())
            .ok_or(RuntimeError::UnknownThread)?
    };
    let captured_turns = captured
        .into_iter()
        .flat_map(|thread| thread.turns)
        .map(|turn| (turn.id.clone(), turn))
        .collect::<BTreeMap<_, _>>();
    let page_ids = page
        .iter()
        .map(|turn| turn.id.as_str())
        .collect::<BTreeSet<_>>();
    // A page answers with one window of the conversation. Whatever the projection already holds
    // before that window are earlier pages, so keep them: otherwise a conversation would shrink
    // back to the newest window whenever it is refreshed or the thread is loaded for a new turn.
    let mut earlier_turns = current.map(|thread| thread.turns).unwrap_or_default();
    let window_start = earlier_turns
        .iter()
        .position(|turn| page_ids.contains(turn.id.as_str()))
        .unwrap_or(earlier_turns.len());
    let within_window = earlier_turns.split_off(window_start);
    let preserved_turns = within_window
        .into_iter()
        .filter(|turn| generation_changed && captured_turns.get(&turn.id) != Some(turn))
        .collect::<Vec<_>>();
    let preserved_by_id = preserved_turns
        .iter()
        .map(|turn| (turn.id.as_str(), turn))
        .collect::<BTreeMap<_, _>>();
    let mut turns = earlier_turns;
    turns.extend(page.iter().map(|turn| {
        preserved_by_id
            .get(turn.id.as_str())
            .copied()
            .unwrap_or(turn)
            .clone()
    }));
    turns.extend(
        preserved_turns
            .into_iter()
            .filter(|turn| !page_ids.contains(turn.id.as_str())),
    );
    base.turns = turns;
    Ok(base)
}

fn map_history_page_error(error: SessionError, had_cursor: bool) -> RuntimeError {
    if had_cursor
        && matches!(
            error,
            SessionError::Transport(catalyst_codex_runtime_client::ClientError::Remote {
                rpc_code: -32602,
                ..
            })
        )
    {
        RuntimeError::HistoryCursorInvalid
    } else {
        RuntimeError::Session(error)
    }
}

#[cfg(test)]
mod tests {
    use catalyst_projections::ThreadView;
    use catalyst_protocol::{TurnSnapshot, TurnStatus};

    use super::{merge_latest_history_page, turn_snapshot_view};

    fn thread(preview: &str, reasoning_effort: Option<&str>) -> ThreadView {
        ThreadView {
            id: "thread-1".to_string(),
            name: None,
            preview: preview.to_string(),
            ephemeral: false,
            model_provider: "catalyst".to_string(),
            model: Some("model".to_string()),
            reasoning_effort: reasoning_effort.map(str::to_string),
            cwd: "/workspace".to_string(),
            thread_source: None,
            updated_at: None,
            recency_at: None,
            turns: Vec::new(),
        }
    }

    #[test]
    fn a_newest_window_keeps_earlier_pages_that_are_already_projected() {
        let completed = |id: &str| {
            turn_snapshot_view(TurnSnapshot {
                id: id.to_owned(),
                items: Vec::new(),
                status: TurnStatus::Completed,
                error: None,
                started_at: None,
                completed_at: None,
                duration_ms: None,
            })
            .unwrap()
        };
        let mut current = thread("latest", None);
        current.turns = vec![
            completed("turn-1"),
            completed("turn-2"),
            completed("turn-3"),
        ];
        // A resume or a first-page refresh answers with the newest window only.
        let page = vec![completed("turn-3")];

        let merged = merge_latest_history_page(None, Some(current), None, &page, false).unwrap();

        assert_eq!(
            merged
                .turns
                .iter()
                .map(|turn| turn.id.as_str())
                .collect::<Vec<_>>(),
            vec!["turn-1", "turn-2", "turn-3"],
            "earlier pages stay ahead of the window instead of being truncated"
        );
    }

    #[test]
    fn latest_history_does_not_overwrite_a_turn_completed_during_the_request() {
        let mut captured = thread("latest", None);
        captured.turns = vec![
            turn_snapshot_view(TurnSnapshot {
                id: "turn-live".to_owned(),
                items: Vec::new(),
                status: TurnStatus::InProgress,
                error: None,
                started_at: None,
                completed_at: None,
                duration_ms: None,
            })
            .unwrap(),
        ];
        let mut current = captured.clone();
        current.turns[0].state = catalyst_projections::TurnState::Completed;
        let page = vec![
            turn_snapshot_view(TurnSnapshot {
                id: "turn-live".to_owned(),
                items: Vec::new(),
                status: TurnStatus::InProgress,
                error: None,
                started_at: None,
                completed_at: None,
                duration_ms: None,
            })
            .unwrap(),
        ];

        let merged =
            merge_latest_history_page(Some(captured), Some(current), None, &page, true).unwrap();
        assert_eq!(
            merged
                .turns
                .iter()
                .map(|turn| turn.id.as_str())
                .collect::<Vec<_>>(),
            vec!["turn-live"]
        );
        assert_eq!(
            merged.turns[0].state,
            catalyst_projections::TurnState::Completed
        );
    }
}

//! Process-local thread loading, projection generations, and account-bound history cursors.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};

use tokio::sync::{
    Mutex as AsyncMutex, OwnedMutexGuard, RwLock as AsyncRwLock, RwLockReadGuard as AsyncReadGuard,
};

#[derive(Debug)]
pub(super) enum HistoryCursorError {
    Invalid,
    Unavailable,
}

// Projection membership is durable UI state, while Agent Runtime thread loading is
// process-local. Keep the latter separate so a listed thread is never mistaken
// for one that can already accept live mutations.
#[derive(Default)]
pub(super) struct ThreadLoadState {
    loaded: RwLock<BTreeSet<String>>,
    history_cursors: RwLock<BTreeMap<String, HistoryCursorOwner>>,
    history_cursor_sequence: AtomicU64,
    projection_generations: RwLock<BTreeMap<String, u64>>,
    // Thread work is serialized per thread, not process-wide, so opening or paging one
    // conversation never queues behind another. Account-epoch transitions take the global side
    // because they clear every thread's loaded state, cursors, and generations at once.
    epoch_gate: AsyncRwLock<()>,
    thread_gates: RwLock<BTreeMap<String, Arc<AsyncMutex<()>>>>,
}

/// Exclusive section for one thread, held for the lifetime of the guard.
///
/// Ordering is always global-shared first, then per-thread, so an epoch transition can never
/// deadlock against a thread section.
pub(super) struct ThreadSection<'a> {
    _epoch: AsyncReadGuard<'a, ()>,
    _thread: OwnedMutexGuard<()>,
}

struct HistoryCursorOwner {
    thread_id: String,
    account_epoch: u64,
    upstream_cursor: String,
    sequence: u64,
}

const MAX_HISTORY_CURSORS: usize = 2_048;

impl ThreadLoadState {
    /// Enters the exclusive section for one thread.
    pub(super) async fn lock_thread(&self, thread_id: &str) -> ThreadSection<'_> {
        let epoch = self.epoch_gate.read().await;
        let gate = Arc::clone(
            write_lock(&self.thread_gates)
                .entry(thread_id.to_owned())
                .or_default(),
        );
        ThreadSection {
            _epoch: epoch,
            _thread: gate.lock_owned().await,
        }
    }

    /// Excludes every thread section, for account-epoch transitions and shutdown.
    pub(super) async fn lock_all(&self) -> tokio::sync::RwLockWriteGuard<'_, ()> {
        self.epoch_gate.write().await
    }

    pub(super) fn contains(&self, thread_id: &str) -> bool {
        read_lock(&self.loaded).contains(thread_id)
    }

    pub(super) fn mark_loaded(&self, thread_id: impl Into<String>) {
        write_lock(&self.loaded).insert(thread_id.into());
    }

    pub(super) fn remove(&self, thread_id: &str) {
        write_lock(&self.loaded).remove(thread_id);
        write_lock(&self.history_cursors).retain(|_, owner| owner.thread_id != thread_id);
        write_lock(&self.projection_generations).remove(thread_id);
    }

    pub(super) fn clear(&self) {
        write_lock(&self.loaded).clear();
        write_lock(&self.history_cursors).clear();
        write_lock(&self.projection_generations).clear();
        // Only reachable while `lock_all` is held, so no section owns a gate that is dropped here.
        write_lock(&self.thread_gates).clear();
    }

    pub(super) fn reserve_history_cursor(
        &self,
        thread_id: &str,
        account_epoch: u64,
        handle: &str,
    ) -> Option<String> {
        let cursors = read_lock(&self.history_cursors);
        let owner = cursors.get(handle)?;
        if owner.thread_id != thread_id || owner.account_epoch != account_epoch {
            return None;
        }
        Some(owner.upstream_cursor.clone())
    }

    pub(super) fn invalidate_history_cursor(&self, handle: &str) {
        write_lock(&self.history_cursors).remove(handle);
    }

    pub(super) fn replace_history_cursor(
        &self,
        thread_id: &str,
        account_epoch: u64,
        consumed_handle: Option<&str>,
        upstream_cursor: Option<String>,
    ) -> Result<Option<String>, HistoryCursorError> {
        let next = upstream_cursor
            .map(|upstream_cursor| {
                let mut random = [0_u8; 24];
                getrandom::fill(&mut random).map_err(|_| HistoryCursorError::Unavailable)?;
                Ok::<_, HistoryCursorError>((hex::encode(random), upstream_cursor))
            })
            .transpose()?;
        let mut cursors = write_lock(&self.history_cursors);
        if let Some(handle) = consumed_handle {
            if cursors.get(handle).is_none_or(|owner| {
                owner.thread_id != thread_id || owner.account_epoch != account_epoch
            }) {
                return Err(HistoryCursorError::Invalid);
            }
            cursors.remove(handle);
        }
        cursors.retain(|_, owner| owner.thread_id != thread_id);
        let Some((handle, upstream_cursor)) = next else {
            return Ok(None);
        };
        while cursors.len() >= MAX_HISTORY_CURSORS {
            let Some(oldest) = cursors
                .iter()
                .min_by_key(|(_, owner)| owner.sequence)
                .map(|(handle, _)| handle.clone())
            else {
                break;
            };
            cursors.remove(&oldest);
        }
        let sequence = self.history_cursor_sequence.fetch_add(1, Ordering::Relaxed);
        cursors.insert(
            handle.clone(),
            HistoryCursorOwner {
                thread_id: thread_id.to_owned(),
                account_epoch,
                upstream_cursor,
                sequence,
            },
        );
        Ok(Some(handle))
    }

    pub(super) fn projection_generation(&self, thread_id: &str) -> u64 {
        read_lock(&self.projection_generations)
            .get(thread_id)
            .copied()
            .unwrap_or(0)
    }

    pub(super) fn bump_projection(&self, thread_id: &str) {
        let mut generations = write_lock(&self.projection_generations);
        let generation = generations.entry(thread_id.to_owned()).or_default();
        *generation = generation.wrapping_add(1);
    }
}

fn read_lock<T>(lock: &RwLock<T>) -> std::sync::RwLockReadGuard<'_, T> {
    lock.read().unwrap_or_else(|error| error.into_inner())
}

fn write_lock<T>(lock: &RwLock<T>) -> std::sync::RwLockWriteGuard<'_, T> {
    lock.write().unwrap_or_else(|error| error.into_inner())
}

#[cfg(test)]
mod tests {
    use super::ThreadLoadState;

    #[test]
    fn cursor_reservation_is_retryable_and_success_atomically_installs_successor() {
        let state = ThreadLoadState::default();
        let handle = state
            .replace_history_cursor("thread-1", 7, None, Some("upstream-1".to_owned()))
            .unwrap()
            .unwrap();
        assert_eq!(
            state
                .reserve_history_cursor("thread-1", 7, &handle)
                .as_deref(),
            Some("upstream-1")
        );
        assert!(
            state
                .reserve_history_cursor("thread-2", 7, &handle)
                .is_none()
        );
        assert!(
            state
                .reserve_history_cursor("thread-1", 8, &handle)
                .is_none()
        );
        assert_eq!(
            state
                .reserve_history_cursor("thread-1", 7, &handle)
                .as_deref(),
            Some("upstream-1"),
            "reservation remains valid after a transient failure"
        );
        let successor = state
            .replace_history_cursor("thread-1", 7, Some(&handle), Some("upstream-2".to_owned()))
            .unwrap()
            .unwrap();
        assert!(
            state
                .reserve_history_cursor("thread-1", 7, &handle)
                .is_none()
        );
        assert_eq!(
            state
                .reserve_history_cursor("thread-1", 7, &successor)
                .as_deref(),
            Some("upstream-2")
        );
        state.mark_loaded("thread-1");
        state.clear();
        assert!(!state.contains("thread-1"));
        assert!(
            state
                .reserve_history_cursor("thread-1", 7, &successor)
                .is_none()
        );
    }
}

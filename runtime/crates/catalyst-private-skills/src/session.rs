use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError};

use crate::memory_cache::CacheEpoch;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum SessionPhase {
    Uninitialized,
    Open,
    Closing,
    Closed,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct SessionUnavailable;

struct SessionState {
    phase: SessionPhase,
    active: usize,
    capabilities: Option<Arc<BTreeSet<String>>>,
    epoch: Option<CacheEpoch>,
    cleanup: Vec<RegisteredCleanup>,
    cleanup_failed: bool,
    cleanup_in_progress: bool,
    cleanup_observers: usize,
}

struct RegisteredCleanup {
    callback: Arc<dyn SessionCleanup>,
    pending: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct SessionCleanupError;

pub(crate) trait SessionCleanup: Send + Sync {
    fn clear(&self) -> Result<(), SessionCleanupError>;
}

pub(crate) struct SessionCoordinator {
    state: Mutex<SessionState>,
    drained: Condvar,
    closing: AtomicBool,
    cancellation: tokio::sync::Notify,
}

impl SessionCoordinator {
    pub(crate) fn new() -> Self {
        Self {
            state: Mutex::new(SessionState {
                phase: SessionPhase::Uninitialized,
                active: 0,
                capabilities: None,
                epoch: None,
                cleanup: Vec::new(),
                cleanup_failed: false,
                cleanup_in_progress: false,
                cleanup_observers: 0,
            }),
            drained: Condvar::new(),
            closing: AtomicBool::new(false),
            cancellation: tokio::sync::Notify::new(),
        }
    }

    pub(crate) fn initialize(
        &self,
        capabilities: BTreeSet<String>,
        epoch: CacheEpoch,
    ) -> Result<(), SessionUnavailable> {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        match state.phase {
            SessionPhase::Uninitialized => {}
            // Signing out closes the session; the next verified sign-in may
            // re-open it once every cleanup of the previous account's
            // material has succeeded. Entitlements stay immutable while the
            // session is Open.
            SessionPhase::Closed
                if !state.cleanup_failed && !state.cleanup_in_progress && state.active == 0 => {}
            SessionPhase::Open | SessionPhase::Closing | SessionPhase::Closed => {
                return Err(SessionUnavailable);
            }
        }
        state.phase = SessionPhase::Open;
        state.capabilities = Some(Arc::new(capabilities));
        state.epoch = Some(epoch);
        self.closing.store(false, Ordering::Release);
        Ok(())
    }

    pub(crate) fn acquire(self: &Arc<Self>) -> Result<OperationLease, SessionUnavailable> {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.phase != SessionPhase::Open {
            return Err(SessionUnavailable);
        }
        let capabilities = state.capabilities.clone().ok_or(SessionUnavailable)?;
        let epoch = state.epoch.ok_or(SessionUnavailable)?;
        state.active = state.active.checked_add(1).ok_or(SessionUnavailable)?;
        Ok(OperationLease {
            session: Arc::clone(self),
            capabilities,
            epoch,
        })
    }

    pub(crate) fn snapshot(
        &self,
    ) -> Result<(Arc<BTreeSet<String>>, CacheEpoch), SessionUnavailable> {
        let state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.phase != SessionPhase::Open {
            return Err(SessionUnavailable);
        }
        Ok((
            state.capabilities.clone().ok_or(SessionUnavailable)?,
            state.epoch.ok_or(SessionUnavailable)?,
        ))
    }

    pub(crate) fn register_cleanup(
        &self,
        cleanup: Arc<dyn SessionCleanup>,
    ) -> Result<(), SessionUnavailable> {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if matches!(state.phase, SessionPhase::Closing | SessionPhase::Closed) {
            return Err(SessionUnavailable);
        }
        state.cleanup.push(RegisteredCleanup {
            callback: cleanup,
            pending: false,
        });
        Ok(())
    }

    pub(crate) fn close_and_wait(
        &self,
        after_close: impl FnOnce(),
        cleanup: impl FnOnce(),
    ) -> Result<(), SessionCleanupError> {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        match state.phase {
            SessionPhase::Closed => {
                while state.cleanup_in_progress {
                    state = self
                        .drained
                        .wait(state)
                        .unwrap_or_else(PoisonError::into_inner);
                }
                return cleanup_result(&state);
            }
            SessionPhase::Closing => {
                while state.phase != SessionPhase::Closed {
                    state = self
                        .drained
                        .wait(state)
                        .unwrap_or_else(PoisonError::into_inner);
                }
                return cleanup_result(&state);
            }
            SessionPhase::Uninitialized | SessionPhase::Open => {
                state.phase = SessionPhase::Closing;
                state.capabilities = None;
            }
        }
        self.closing.store(true, Ordering::Release);
        self.cancellation.notify_waiters();
        drop(state);
        after_close();

        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        while state.active != 0 {
            state = self
                .drained
                .wait(state)
                .unwrap_or_else(PoisonError::into_inner);
        }
        let registered_cleanup = state
            .cleanup
            .iter()
            .enumerate()
            .map(|(index, cleanup)| (index, Arc::clone(&cleanup.callback)))
            .collect::<Vec<_>>();
        drop(state);
        let results = registered_cleanup
            .into_iter()
            .map(|(index, cleanup)| (index, cleanup.clear().is_err()))
            .collect::<Vec<_>>();
        {
            let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            for (index, failed) in results {
                state.cleanup[index].pending = failed;
            }
            state.cleanup_failed = state.cleanup.iter().any(|cleanup| cleanup.pending);
        }
        cleanup();

        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        state.phase = SessionPhase::Closed;
        state.epoch = None;
        let result = cleanup_result(&state);
        self.drained.notify_all();
        result
    }

    pub(crate) fn retry_cleanup(&self) -> Result<(), SessionCleanupError> {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.phase != SessionPhase::Closed {
            return Err(SessionCleanupError);
        }
        while !state.cleanup_in_progress && state.cleanup_observers != 0 {
            state = self
                .drained
                .wait(state)
                .unwrap_or_else(PoisonError::into_inner);
        }
        if state.cleanup_in_progress {
            state.cleanup_observers += 1;
            while state.cleanup_in_progress {
                state = self
                    .drained
                    .wait(state)
                    .unwrap_or_else(PoisonError::into_inner);
            }
            let result = cleanup_result(&state);
            state.cleanup_observers -= 1;
            self.drained.notify_all();
            return result;
        }
        state.cleanup_in_progress = true;
        let pending = state
            .cleanup
            .iter()
            .enumerate()
            .filter(|(_, cleanup)| cleanup.pending)
            .map(|(index, cleanup)| (index, Arc::clone(&cleanup.callback)))
            .collect::<Vec<_>>();
        drop(state);
        let results = pending
            .into_iter()
            .map(|(index, cleanup)| (index, cleanup.clear().is_err()))
            .collect::<Vec<_>>();
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        for (index, failed) in results {
            state.cleanup[index].pending = failed;
        }
        state.cleanup_failed = state.cleanup.iter().any(|cleanup| cleanup.pending);
        state.cleanup_in_progress = false;
        let result = cleanup_result(&state);
        self.drained.notify_all();
        result
    }

    #[cfg(test)]
    pub(crate) fn phase(&self) -> SessionPhase {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .phase
    }

    #[cfg(test)]
    fn cleanup_observers(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .cleanup_observers
    }
}

fn cleanup_result(state: &SessionState) -> Result<(), SessionCleanupError> {
    if state.cleanup_failed {
        Err(SessionCleanupError)
    } else {
        Ok(())
    }
}

pub(crate) struct OperationLease {
    session: Arc<SessionCoordinator>,
    capabilities: Arc<BTreeSet<String>>,
    epoch: CacheEpoch,
}

impl OperationLease {
    pub(crate) fn capabilities(&self) -> &BTreeSet<String> {
        &self.capabilities
    }

    pub(crate) fn epoch(&self) -> CacheEpoch {
        self.epoch
    }

    pub(crate) fn is_closing(&self) -> bool {
        self.session.closing.load(Ordering::Acquire)
    }

    pub(crate) async fn cancelled(&self) {
        loop {
            let notified = self.session.cancellation.notified();
            if self.is_closing() {
                return;
            }
            notified.await;
        }
    }
}

impl Drop for OperationLease {
    fn drop(&mut self) {
        let mut state = self
            .session
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        state.active = state.active.saturating_sub(1);
        if state.active == 0 {
            self.session.drained.notify_all();
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Barrier};

    use super::*;
    use crate::memory_cache::PrivateSkillMemoryCache;

    #[test]
    fn clear_closes_admission_waits_for_active_lease_and_cleans_once() {
        let session = Arc::new(SessionCoordinator::new());
        let epoch = PrivateSkillMemoryCache::default().epoch();
        session
            .initialize(BTreeSet::from(["skill.alpha".to_string()]), epoch)
            .unwrap();
        let lease = session.acquire().unwrap();
        let closing = Arc::new(Barrier::new(2));
        let cleanup_count = Arc::new(AtomicUsize::new(0));
        let clear_session = Arc::clone(&session);
        let clear_closing = Arc::clone(&closing);
        let clear_count = Arc::clone(&cleanup_count);
        let clear = std::thread::spawn(move || {
            clear_session
                .close_and_wait(
                    || {
                        clear_closing.wait();
                    },
                    || {
                        clear_count.fetch_add(1, Ordering::SeqCst);
                    },
                )
                .unwrap();
        });

        closing.wait();
        assert!(session.acquire().is_err());
        assert!(!clear.is_finished());
        drop(lease);
        clear.join().unwrap();
        assert_eq!(cleanup_count.load(Ordering::SeqCst), 1);
        assert_eq!(session.phase(), SessionPhase::Closed);
    }

    #[test]
    fn clear_before_initialize_allows_a_later_verified_open() {
        let session = Arc::new(SessionCoordinator::new());
        session.close_and_wait(|| {}, || {}).unwrap();
        assert!(session.acquire().is_err());
        let epoch = PrivateSkillMemoryCache::default().epoch();
        session
            .initialize(BTreeSet::from(["skill.reopened".to_string()]), epoch)
            .unwrap();
        let lease = session.acquire().unwrap();
        assert!(lease.capabilities().contains("skill.reopened"));
        assert!(!lease.is_closing());
    }

    #[test]
    fn reopen_after_sign_out_replaces_capabilities_and_resets_cancellation() {
        let session = Arc::new(SessionCoordinator::new());
        let cache = PrivateSkillMemoryCache::default();
        session
            .initialize(BTreeSet::from(["skill.first".to_string()]), cache.epoch())
            .unwrap();
        session.close_and_wait(|| {}, || cache.clear()).unwrap();
        assert!(session.acquire().is_err());

        session
            .initialize(BTreeSet::from(["skill.second".to_string()]), cache.epoch())
            .unwrap();
        let lease = session.acquire().unwrap();
        assert!(lease.capabilities().contains("skill.second"));
        assert!(!lease.capabilities().contains("skill.first"));
        assert!(!lease.is_closing());
        assert_eq!(lease.epoch(), cache.epoch());
    }

    struct FailFirstCleanup(AtomicUsize);

    impl SessionCleanup for FailFirstCleanup {
        fn clear(&self) -> Result<(), SessionCleanupError> {
            if self.0.fetch_add(1, Ordering::SeqCst) == 0 {
                Err(SessionCleanupError)
            } else {
                Ok(())
            }
        }
    }

    #[test]
    fn failed_cleanup_blocks_reopen_until_explicit_retry() {
        let session = Arc::new(SessionCoordinator::new());
        let epoch = PrivateSkillMemoryCache::default().epoch();
        session
            .register_cleanup(Arc::new(FailFirstCleanup(AtomicUsize::new(0))))
            .unwrap();
        session.initialize(BTreeSet::new(), epoch).unwrap();
        assert!(session.close_and_wait(|| {}, || {}).is_err());

        assert!(session.initialize(BTreeSet::new(), epoch).is_err());
        session.retry_cleanup().unwrap();
        session.initialize(BTreeSet::new(), epoch).unwrap();
        assert!(session.acquire().is_ok());
    }

    #[tokio::test]
    async fn closing_notifies_async_lease_cancellation() {
        let session = Arc::new(SessionCoordinator::new());
        let epoch = PrivateSkillMemoryCache::default().epoch();
        session.initialize(BTreeSet::new(), epoch).unwrap();
        let lease = session.acquire().unwrap();
        let closing = Arc::new(Barrier::new(2));
        let clear_session = Arc::clone(&session);
        let clear_closing = Arc::clone(&closing);
        let clear = std::thread::spawn(move || {
            clear_session
                .close_and_wait(
                    || {
                        clear_closing.wait();
                    },
                    || {},
                )
                .unwrap();
        });
        closing.wait();
        lease.cancelled().await;
        drop(lease);
        clear.join().unwrap();
    }

    struct FailOnceCleanup {
        calls: AtomicUsize,
        entered: Barrier,
        release: Barrier,
    }

    impl SessionCleanup for FailOnceCleanup {
        fn clear(&self) -> Result<(), SessionCleanupError> {
            if self.calls.fetch_add(1, Ordering::SeqCst) == 0 {
                self.entered.wait();
                self.release.wait();
                Err(SessionCleanupError)
            } else {
                Ok(())
            }
        }
    }

    #[test]
    fn cleanup_failure_is_stable_for_clear_callers_until_explicit_retry() {
        let session = Arc::new(SessionCoordinator::new());
        let cleanup = Arc::new(FailOnceCleanup {
            calls: AtomicUsize::new(0),
            entered: Barrier::new(2),
            release: Barrier::new(2),
        });
        session.register_cleanup(cleanup.clone()).unwrap();

        let first_session = Arc::clone(&session);
        let first = std::thread::spawn(move || first_session.close_and_wait(|| {}, || {}));
        cleanup.entered.wait();
        let second_session = Arc::clone(&session);
        let second = std::thread::spawn(move || second_session.close_and_wait(|| {}, || {}));
        assert!(!second.is_finished());
        cleanup.release.wait();
        assert!(first.join().unwrap().is_err());
        assert!(second.join().unwrap().is_err());
        assert_eq!(cleanup.calls.load(Ordering::SeqCst), 1);

        session.retry_cleanup().unwrap();
        assert_eq!(cleanup.calls.load(Ordering::SeqCst), 2);
        assert!(session.close_and_wait(|| {}, || {}).is_ok());
    }

    struct FailTwoAttemptsCleanup {
        calls: AtomicUsize,
        retry_entered: Barrier,
        retry_release: Barrier,
    }

    impl SessionCleanup for FailTwoAttemptsCleanup {
        fn clear(&self) -> Result<(), SessionCleanupError> {
            let attempt = self.calls.fetch_add(1, Ordering::SeqCst);
            if attempt == 1 {
                self.retry_entered.wait();
                self.retry_release.wait();
            }
            if attempt < 2 {
                Err(SessionCleanupError)
            } else {
                Ok(())
            }
        }
    }

    #[test]
    fn concurrent_cleanup_retries_share_one_attempt_and_result() {
        const RETRIES: usize = 8;

        let session = Arc::new(SessionCoordinator::new());
        let cleanup = Arc::new(FailTwoAttemptsCleanup {
            calls: AtomicUsize::new(0),
            retry_entered: Barrier::new(2),
            retry_release: Barrier::new(2),
        });
        session.register_cleanup(cleanup.clone()).unwrap();
        assert!(session.close_and_wait(|| {}, || {}).is_err());

        let start = Arc::new(Barrier::new(RETRIES + 1));
        let retries = (0..RETRIES)
            .map(|_| {
                let session = Arc::clone(&session);
                let start = Arc::clone(&start);
                std::thread::spawn(move || {
                    start.wait();
                    session.retry_cleanup()
                })
            })
            .collect::<Vec<_>>();
        start.wait();
        cleanup.retry_entered.wait();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while session.cleanup_observers() != RETRIES - 1 {
            assert!(
                std::time::Instant::now() < deadline,
                "concurrent retry callers did not join the in-flight cleanup"
            );
            std::thread::yield_now();
        }

        let clear_session = Arc::clone(&session);
        let clear = std::thread::spawn(move || clear_session.close_and_wait(|| {}, || {}));
        assert!(!clear.is_finished());
        cleanup.retry_release.wait();

        for retry in retries {
            assert!(retry.join().unwrap().is_err());
        }
        assert!(clear.join().unwrap().is_err());
        assert_eq!(cleanup.calls.load(Ordering::SeqCst), 2);

        session.retry_cleanup().unwrap();
        assert_eq!(cleanup.calls.load(Ordering::SeqCst), 3);
    }
}

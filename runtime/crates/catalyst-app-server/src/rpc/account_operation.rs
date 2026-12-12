//! Account/credential operations preempt auxiliary inference before taking authority.
//! The mutex still fences credentials and usage until every cancelled call is dropped.
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use tokio::sync::{Mutex, MutexGuard, OwnedMutexGuard, TryLockError, watch};

pub(crate) struct AccountOperationLock {
    mutex: Arc<Mutex<()>>,
    foreground_waiters: AtomicUsize,
    interrupt: watch::Sender<()>,
}

impl Default for AccountOperationLock {
    fn default() -> Self {
        Self {
            mutex: Arc::new(Mutex::new(())),
            foreground_waiters: AtomicUsize::new(0),
            interrupt: watch::channel(()).0,
        }
    }
}

impl AccountOperationLock {
    pub(crate) async fn lock(&self) -> MutexGuard<'_, ()> {
        self.foreground_waiters.fetch_add(1, Ordering::SeqCst);
        let waiting = ForegroundWaiter(&self.foreground_waiters);
        self.interrupt.send_replace(());
        let guard = self.mutex.lock().await;
        drop(waiting);
        guard
    }

    pub(crate) fn analysis_interrupt(&self) -> watch::Receiver<()> {
        self.interrupt.subscribe()
    }

    pub(crate) fn foreground_waiting(&self) -> bool {
        self.foreground_waiters.load(Ordering::SeqCst) != 0
    }

    pub(crate) fn try_lock_owned(&self) -> Result<OwnedMutexGuard<()>, TryLockError> {
        self.mutex.clone().try_lock_owned()
    }

    #[cfg(test)]
    pub(crate) fn try_lock(&self) -> Result<MutexGuard<'_, ()>, TryLockError> {
        self.mutex.try_lock()
    }
}

struct ForegroundWaiter<'a>(&'a AtomicUsize);
impl Drop for ForegroundWaiter<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

use std::collections::BTreeMap;
use std::sync::{Arc, Weak};

#[derive(Default)]
pub(super) struct ThreadSubmissionGuards {
    locks: std::sync::Mutex<BTreeMap<String, Weak<tokio::sync::Mutex<()>>>>,
}

impl ThreadSubmissionGuards {
    pub(super) fn for_thread(&self, thread_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.locks.lock().unwrap_or_else(|error| error.into_inner());
        locks.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = locks.get(thread_id).and_then(Weak::upgrade) {
            return lock;
        }
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        locks.insert(thread_id.to_string(), Arc::downgrade(&lock));
        lock
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unrelated_threads_do_not_share_a_submission_lock() {
        let guards = ThreadSubmissionGuards::default();
        let first = guards.for_thread("thread-a");
        let second = guards.for_thread("thread-b");
        let _first_guard = first.lock().await;

        assert!(second.try_lock().is_ok());
    }
    #[tokio::test]
    async fn the_same_thread_reuses_its_live_submission_lock() {
        let guards = Arc::new(ThreadSubmissionGuards::default());
        let first = guards.for_thread("thread-a");
        let second = guards.for_thread("thread-a");
        let _first_guard = first.lock().await;

        assert!(second.try_lock().is_err());
    }
}

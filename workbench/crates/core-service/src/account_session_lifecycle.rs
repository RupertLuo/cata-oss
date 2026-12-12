//! Shared account-session invalidation contract and weak registrations.
//! Backend lifecycle and account-aware services use this without depending on each other.

use std::sync::{Arc, RwLock, Weak};

pub(crate) trait AccountSessionInvalidator: Send + Sync {
    fn invalidate_account_session(&self);
}

#[derive(Clone, Default)]
pub(crate) struct AccountSessionLifecycle {
    invalidators: Arc<RwLock<Vec<Weak<dyn AccountSessionInvalidator>>>>,
}

impl AccountSessionLifecycle {
    #[cfg(test)]
    pub(crate) fn register(&self, invalidator: &Arc<dyn AccountSessionInvalidator>) {
        let mut invalidators = self
            .invalidators
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        invalidators.retain(|entry| entry.strong_count() > 0);
        invalidators.push(Arc::downgrade(invalidator));
    }

    pub(crate) fn invalidate_all(&self) {
        let mut invalidators = self
            .invalidators
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        invalidators.retain(|entry| {
            if let Some(invalidator) = entry.upgrade() {
                invalidator.invalidate_account_session();
                true
            } else {
                false
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct CountingInvalidator(AtomicUsize);

    impl AccountSessionInvalidator for CountingInvalidator {
        fn invalidate_account_session(&self) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn account_session_lifecycle_invalidates_live_registrations_and_prunes_replacements() {
        let lifecycle = AccountSessionLifecycle::default();
        let live = Arc::new(CountingInvalidator(AtomicUsize::new(0)));
        let registration: Arc<dyn AccountSessionInvalidator> = live.clone();
        lifecycle.register(&registration);
        drop(registration);

        lifecycle.invalidate_all();
        assert_eq!(live.0.load(Ordering::SeqCst), 1);

        drop(live);
        lifecycle.invalidate_all();
        assert!(lifecycle.invalidators.read().unwrap().is_empty());
    }
}

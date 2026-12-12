use catalyst_desktop_core::application::placement_service::{ThreadActivity, ThreadActivityPort};
use catalyst_desktop_core::domain::placements::ThreadId;
use codex_core::config::Config;
use codex_extension_api::{
    ExtensionFuture, ExtensionRegistryBuilder, RuntimeExtension, TurnAbortInput, TurnErrorInput,
    TurnLifecycleContributor, TurnStartInput, TurnStopInput,
};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

#[derive(Debug, Default)]
pub(crate) struct NativeThreadActivityRegistry {
    active_turns: Mutex<BTreeMap<String, String>>,
}

impl NativeThreadActivityRegistry {
    pub(crate) fn is_busy(&self) -> bool {
        self.active_turns
            .lock()
            .map(|turns| !turns.is_empty())
            .unwrap_or(true)
    }

    fn turn_started(&self, turn_id: &str, thread_id: &str) {
        if let Ok(mut turns) = self.active_turns.lock() {
            turns.insert(turn_id.to_string(), thread_id.to_string());
        }
    }

    fn turn_finished(&self, turn_id: &str) {
        if let Ok(mut turns) = self.active_turns.lock() {
            turns.remove(turn_id);
        }
    }
}

impl ThreadActivityPort for NativeThreadActivityRegistry {
    fn activity(&self, thread_id: &ThreadId) -> ThreadActivity {
        let active = match self.active_turns.lock() {
            Ok(turns) => turns.values().any(|id| id == thread_id.as_str()),
            Err(_) => true,
        };
        if active {
            ThreadActivity::Busy
        } else {
            ThreadActivity::Idle
        }
    }
}

/// Mirrors native turn lifecycle events into the workspace activity port so the
/// desktop knows whether a thread is currently running a turn.
#[derive(Debug)]
pub(crate) struct ThreadActivityRuntimeExtension {
    activity: Arc<NativeThreadActivityRegistry>,
}

impl ThreadActivityRuntimeExtension {
    pub(crate) fn new(activity: Arc<NativeThreadActivityRegistry>) -> Self {
        Self { activity }
    }
}

impl RuntimeExtension<Config> for ThreadActivityRuntimeExtension {
    fn install(&self, builder: &mut ExtensionRegistryBuilder<Config>) {
        builder.turn_lifecycle_contributor(Arc::new(Self::new(Arc::clone(&self.activity))));
    }
}

impl TurnLifecycleContributor for ThreadActivityRuntimeExtension {
    fn on_turn_start<'a>(&'a self, input: TurnStartInput<'a>) -> ExtensionFuture<'a, ()> {
        Box::pin(async move {
            self.activity
                .turn_started(input.turn_id, input.thread_store.level_id());
        })
    }

    fn on_turn_stop<'a>(&'a self, input: TurnStopInput<'a>) -> ExtensionFuture<'a, ()> {
        Box::pin(async move { self.activity.turn_finished(input.turn_store.level_id()) })
    }

    fn on_turn_abort<'a>(&'a self, input: TurnAbortInput<'a>) -> ExtensionFuture<'a, ()> {
        Box::pin(async move { self.activity.turn_finished(input.turn_store.level_id()) })
    }

    fn on_turn_error<'a>(&'a self, input: TurnErrorInput<'a>) -> ExtensionFuture<'a, ()> {
        Box::pin(async move { self.activity.turn_finished(input.turn_store.level_id()) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_turn_lifecycle_drives_the_workspace_activity_port() {
        let activity = NativeThreadActivityRegistry::default();
        let thread_id = ThreadId::new("thread-1");

        activity.turn_started("turn-1", "thread-1");
        assert_eq!(activity.activity(&thread_id), ThreadActivity::Busy);

        activity.turn_finished("turn-1");
        assert_eq!(activity.activity(&thread_id), ThreadActivity::Idle);
    }

    #[test]
    fn poisoned_activity_registry_fails_closed_as_busy() {
        let activity = NativeThreadActivityRegistry::default();
        let _ = std::panic::catch_unwind(|| {
            let _guard = activity.active_turns.lock().unwrap();
            panic!("poison activity registry");
        });

        assert_eq!(
            activity.activity(&ThreadId::new("thread-1")),
            ThreadActivity::Busy
        );
    }
}

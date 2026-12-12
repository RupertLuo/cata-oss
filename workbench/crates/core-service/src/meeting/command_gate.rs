use std::collections::HashMap;
use std::sync::{Arc, Weak};

use catalyst_meeting::MeetingId;
use tokio::sync::{Mutex, OwnedMutexGuard};

#[derive(Clone, Default)]
pub struct MeetingCommandGate {
    entries: Arc<Mutex<HashMap<MeetingId, Weak<Mutex<()>>>>>,
}

pub struct MeetingCommandGuard {
    _guard: OwnedMutexGuard<()>,
}

impl MeetingCommandGate {
    pub async fn enter(&self, meeting_id: &MeetingId) -> MeetingCommandGuard {
        let entry = {
            let mut entries = self.entries.lock().await;
            entries.retain(|_, entry| entry.strong_count() > 0);
            match entries.get(meeting_id).and_then(Weak::upgrade) {
                Some(entry) => entry,
                None => {
                    let entry = Arc::new(Mutex::new(()));
                    entries.insert(meeting_id.clone(), Arc::downgrade(&entry));
                    entry
                }
            }
        };
        MeetingCommandGuard {
            _guard: entry.lock_owned().await,
        }
    }
}

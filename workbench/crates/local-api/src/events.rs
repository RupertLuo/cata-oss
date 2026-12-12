use std::collections::VecDeque;
use std::io::{self, Write};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::Serialize;
use tokio::sync::broadcast;

pub const DEFAULT_MAX_EVENT_BYTES: usize = 16 * 1024 * 1024;
pub const DEFAULT_MAX_RETAINED_EVENT_BYTES: usize = 64 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct EventJournalLimits {
    pub max_event_bytes: usize,
    pub max_retained_bytes: usize,
}

impl EventJournalLimits {
    pub const fn new(max_event_bytes: usize, max_retained_bytes: usize) -> Self {
        Self {
            max_event_bytes,
            max_retained_bytes,
        }
    }
}

impl Default for EventJournalLimits {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_EVENT_BYTES, DEFAULT_MAX_RETAINED_EVENT_BYTES)
    }
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct EventEnvelopeData {
    service_instance_id: String,
    sequence: u64,
    revision: u64,
    kind: String,
    payload: serde_json::Value,
}

#[derive(Clone, Debug)]
pub struct EventEnvelope {
    data: Arc<EventEnvelopeData>,
    serialized: Arc<[u8]>,
}

#[derive(Debug)]
struct BoundedJsonWriter {
    bytes: Vec<u8>,
    max_bytes: usize,
    exceeded: bool,
}

impl BoundedJsonWriter {
    fn new(max_bytes: usize) -> Self {
        Self {
            bytes: Vec::new(),
            max_bytes,
            exceeded: false,
        }
    }
}

impl Write for BoundedJsonWriter {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        let remaining = self.max_bytes.saturating_sub(self.bytes.len());
        if buffer.len() > remaining {
            if remaining > 0 {
                self.bytes.extend_from_slice(&buffer[..remaining]);
                return Ok(remaining);
            }
            self.exceeded = true;
            return Err(io::Error::other("serialized event exceeds its byte limit"));
        }
        self.bytes.extend_from_slice(buffer);
        Ok(buffer.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[derive(Debug)]
struct EventTooLarge;

impl EventEnvelope {
    fn new_bounded(
        service_instance_id: &str,
        sequence: u64,
        revision: u64,
        kind: impl Into<String>,
        payload: serde_json::Value,
        max_serialized_bytes: usize,
    ) -> Result<Self, EventTooLarge> {
        let data = Arc::new(EventEnvelopeData {
            service_instance_id: service_instance_id.to_owned(),
            sequence,
            revision,
            kind: kind.into(),
            payload,
        });
        let mut writer = BoundedJsonWriter::new(max_serialized_bytes);
        match serde_json::to_writer(&mut writer, data.as_ref()) {
            Ok(()) => Ok(Self {
                data,
                serialized: Arc::from(writer.bytes),
            }),
            Err(_) if writer.exceeded => Err(EventTooLarge),
            Err(error) => {
                panic!("an EventEnvelope containing serde_json::Value is serializable: {error}")
            }
        }
    }

    fn oversize_marker(service_instance_id: &str, sequence: u64, revision: u64) -> Self {
        Self::new_bounded(
            service_instance_id,
            sequence,
            revision,
            "runtime.resyncRequired",
            serde_json::json!({"reason": "event_too_large"}),
            usize::MAX,
        )
        .expect("the fixed-shape oversize marker fits in memory")
    }

    pub fn sequence(&self) -> u64 {
        self.data.sequence
    }

    pub fn revision(&self) -> u64 {
        self.data.revision
    }

    pub fn kind(&self) -> &str {
        &self.data.kind
    }

    pub fn payload(&self) -> &serde_json::Value {
        &self.data.payload
    }

    pub fn serialized(&self) -> &[u8] {
        &self.serialized
    }
}

impl PartialEq for EventEnvelope {
    fn eq(&self, other: &Self) -> bool {
        self.data == other.data
    }
}

impl Serialize for EventEnvelope {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        self.data.as_ref().serialize(serializer)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Replay {
    Events(Vec<EventEnvelope>),
    ResyncRequired { latest: u64 },
}

#[derive(Debug)]
struct JournalState {
    next_sequence: u64,
    retained_bytes: usize,
    events: VecDeque<EventEnvelope>,
}

#[derive(Clone, Debug)]
pub struct EventJournal {
    service_instance_id: Arc<str>,
    capacity: usize,
    limits: EventJournalLimits,
    state: Arc<Mutex<JournalState>>,
    sender: broadcast::Sender<u64>,
}

#[derive(Debug)]
pub struct EventSubscription {
    state: Arc<Mutex<JournalState>>,
    receiver: broadcast::Receiver<u64>,
    pending: Option<EventEnvelope>,
    next_sequence: u64,
}

impl EventSubscription {
    pub async fn recv(
        &mut self,
    ) -> Result<EventEnvelope, tokio::sync::broadcast::error::RecvError> {
        if let Some(event) = self.pending.take() {
            return Ok(event);
        }

        loop {
            let sequence = self.receiver.recv().await?;
            if sequence < self.next_sequence {
                continue;
            }

            let state = lock(&self.state);
            let latest = state.next_sequence.saturating_sub(1);
            let Some(oldest) = state.events.front() else {
                let lagged = latest.saturating_sub(sequence).saturating_add(1);
                self.next_sequence = latest.saturating_add(1);
                return Err(broadcast::error::RecvError::Lagged(lagged));
            };
            if sequence < oldest.sequence() {
                let lagged = oldest.sequence() - sequence;
                self.next_sequence = oldest.sequence().saturating_add(1);
                self.pending = Some(oldest.clone());
                return Err(broadcast::error::RecvError::Lagged(lagged));
            }

            let index = sequence.saturating_sub(oldest.sequence()) as usize;
            let event = state
                .events
                .get(index)
                .cloned()
                .expect("a notified sequence is present in the contiguous journal");
            self.next_sequence = sequence.saturating_add(1);
            return Ok(event);
        }
    }
}

impl EventJournal {
    pub fn new(service_instance_id: impl Into<String>, capacity: usize) -> Self {
        Self::with_limits(service_instance_id, capacity, EventJournalLimits::default())
    }

    pub fn with_limits(
        service_instance_id: impl Into<String>,
        capacity: usize,
        limits: EventJournalLimits,
    ) -> Self {
        let capacity = capacity.max(1);
        let service_instance_id: Arc<str> = Arc::from(service_instance_id.into());
        let (sender, _) = broadcast::channel(broadcast_capacity(capacity));
        Self {
            service_instance_id,
            capacity,
            limits,
            state: Arc::new(Mutex::new(JournalState {
                next_sequence: 1,
                retained_bytes: 0,
                events: VecDeque::with_capacity(capacity),
            })),
            sender,
        }
    }

    pub fn publish(
        &self,
        revision: u64,
        kind: impl Into<String>,
        payload: serde_json::Value,
    ) -> EventEnvelope {
        let mut state = lock(&self.state);
        let sequence = state.next_sequence;
        let max_serialized_bytes = self
            .limits
            .max_event_bytes
            .min(self.limits.max_retained_bytes);
        let event = match EventEnvelope::new_bounded(
            &self.service_instance_id,
            sequence,
            revision,
            kind,
            payload,
            max_serialized_bytes,
        ) {
            Ok(event) => event,
            Err(EventTooLarge) => {
                // The fixed-shape marker bypasses the rejected producer budget. An exceptionally
                // small retained budget may immediately evict it, so replay still exposes the gap.
                EventEnvelope::oversize_marker(&self.service_instance_id, sequence, revision)
            }
        };

        state.next_sequence = state.next_sequence.saturating_add(1);
        state.retained_bytes = state
            .retained_bytes
            .saturating_add(event.serialized().len());
        state.events.push_back(event.clone());
        while state.events.len() > self.capacity
            || state.retained_bytes > self.limits.max_retained_bytes
        {
            let Some(evicted) = state.events.pop_front() else {
                break;
            };
            state.retained_bytes = state
                .retained_bytes
                .saturating_sub(evicted.serialized().len());
        }
        let _ = self.sender.send(sequence);
        event
    }

    pub fn replay_after(&self, sequence: u64) -> Replay {
        let state = lock(&self.state);
        let latest = state.next_sequence.saturating_sub(1);
        if sequence > latest {
            return Replay::ResyncRequired { latest };
        }
        let Some(oldest) = state.events.front().map(EventEnvelope::sequence) else {
            return if sequence == latest {
                Replay::Events(Vec::new())
            } else {
                Replay::ResyncRequired { latest }
            };
        };
        if sequence.saturating_add(1) < oldest {
            return Replay::ResyncRequired { latest };
        }
        Replay::Events(
            state
                .events
                .iter()
                .filter(|event| event.sequence() > sequence)
                .cloned()
                .collect(),
        )
    }

    pub fn subscribe(&self) -> EventSubscription {
        EventSubscription {
            state: Arc::clone(&self.state),
            receiver: self.sender.subscribe(),
            pending: None,
            next_sequence: 0,
        }
    }

    pub fn retained_serialized_bytes(&self) -> usize {
        lock(&self.state).retained_bytes
    }
}

fn broadcast_capacity(capacity: usize) -> usize {
    // Tokio rounds its ring size up to a power of two, so round down first to preserve the bounds.
    1usize << (usize::BITS - 1 - capacity.max(1).leading_zeros())
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use super::{BoundedJsonWriter, broadcast_capacity};

    #[test]
    fn bounded_json_writer_stops_before_the_first_byte_past_its_limit() {
        let mut writer = BoundedJsonWriter::new(5);

        writer.write_all(b"1234").unwrap();
        assert!(writer.write_all(b"56").is_err());

        assert!(writer.exceeded);
        assert_eq!(writer.bytes, b"12345");
    }

    #[test]
    fn broadcast_capacity_rounds_count_down_to_a_power_of_two() {
        assert_eq!(broadcast_capacity(2_048), 2_048);
        assert_eq!(broadcast_capacity(2_047), 1_024);
        assert_eq!(broadcast_capacity(1), 1);
    }
}

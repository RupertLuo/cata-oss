use std::collections::{HashMap, VecDeque};
use std::io::{self, Write};
use std::sync::{Mutex, MutexGuard};

use sha2::{Digest, Sha256};
use thiserror::Error;

const DEFAULT_COMPLETED_CAPACITY: usize = 1024;
const DEFAULT_COMPLETED_RESPONSE_BYTES: usize = 16 * 1024 * 1024;

pub trait MutationResponseWeight {
    fn retained_bytes(&self) -> usize;
}

impl MutationResponseWeight for String {
    fn retained_bytes(&self) -> usize {
        serialized_retained_bytes(self)
    }
}

pub(crate) fn json_retained_bytes(value: &serde_json::Value) -> usize {
    serialized_retained_bytes(value)
}

pub(crate) fn serialized_retained_bytes<T: serde::Serialize>(value: &T) -> usize {
    let mut counter = CountingWriter::default();
    serde_json::to_writer(&mut counter, value).map_or(usize::MAX, |()| counter.bytes)
}

#[derive(Default)]
struct CountingWriter {
    bytes: usize,
}

impl Write for CountingWriter {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        self.bytes = self.bytes.saturating_add(buffer.len());
        Ok(buffer.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum BeginMutation<T> {
    Started,
    InFlight,
    ResourceInFlight,
    Replay(T),
    ReplayUnavailable,
    FingerprintMismatch,
}

#[derive(Debug, Error, Eq, PartialEq)]
pub enum MutationLedgerError {
    #[error("mutation was not in flight")]
    NotInFlight,
}

#[derive(Debug)]
enum MutationEntry<T> {
    InFlight {
        fingerprint: [u8; 32],
        exclusion_scope: Option<String>,
    },
    Completed {
        fingerprint: [u8; 32],
        response: T,
    },
    CompletedUnreplayable {
        fingerprint: [u8; 32],
    },
}

#[derive(Debug)]
struct MutationState<T> {
    entries: HashMap<(String, String), MutationEntry<T>>,
    completed: VecDeque<((String, String), usize)>,
    completed_response_bytes: usize,
}

#[derive(Debug)]
pub struct MutationLedger<T> {
    completed_capacity: usize,
    completed_response_capacity: usize,
    state: Mutex<MutationState<T>>,
}

impl<T: Clone + MutationResponseWeight> Default for MutationLedger<T> {
    fn default() -> Self {
        Self::with_limits(DEFAULT_COMPLETED_CAPACITY, DEFAULT_COMPLETED_RESPONSE_BYTES)
    }
}

impl<T: Clone + MutationResponseWeight> MutationLedger<T> {
    pub fn with_capacity(completed_capacity: usize) -> Self {
        Self::with_limits(completed_capacity, DEFAULT_COMPLETED_RESPONSE_BYTES)
    }

    pub fn with_limits(completed_capacity: usize, completed_response_capacity: usize) -> Self {
        Self {
            completed_capacity,
            completed_response_capacity,
            state: Mutex::new(MutationState {
                entries: HashMap::new(),
                completed: VecDeque::with_capacity(completed_capacity),
                completed_response_bytes: 0,
            }),
        }
    }

    pub fn begin(&self, scope: &str, request_id: &str) -> BeginMutation<T> {
        self.begin_with_options(scope, request_id, "", None)
    }

    pub fn begin_exclusive(
        &self,
        scope: &str,
        exclusion_scope: &str,
        request_id: &str,
    ) -> BeginMutation<T> {
        self.begin_with_options(scope, request_id, "", Some(exclusion_scope))
    }

    pub fn begin_with_fingerprint(
        &self,
        scope: &str,
        request_id: &str,
        fingerprint: &str,
    ) -> BeginMutation<T> {
        self.begin_with_options(scope, request_id, fingerprint, None)
    }

    fn begin_with_options(
        &self,
        scope: &str,
        request_id: &str,
        fingerprint: &str,
        exclusion_scope: Option<&str>,
    ) -> BeginMutation<T> {
        let fingerprint = Sha256::digest(fingerprint.as_bytes()).into();
        let mut state = lock(&self.state);
        let key = (scope.to_owned(), request_id.to_owned());
        match state.entries.get(&key) {
            Some(MutationEntry::InFlight {
                fingerprint: existing,
                ..
            }) if *existing == fingerprint => BeginMutation::InFlight,
            Some(MutationEntry::Completed {
                fingerprint: existing,
                response,
            }) if *existing == fingerprint => BeginMutation::Replay(response.clone()),
            Some(MutationEntry::CompletedUnreplayable {
                fingerprint: existing,
            }) if *existing == fingerprint => BeginMutation::ReplayUnavailable,
            Some(_) => BeginMutation::FingerprintMismatch,
            None => {
                if exclusion_scope.is_some_and(|requested| {
                    state.entries.values().any(|entry| {
                        let MutationEntry::InFlight {
                            exclusion_scope: Some(active),
                            ..
                        } = entry
                        else {
                            return false;
                        };
                        exclusion_scopes_conflict(requested, active)
                    })
                }) {
                    return BeginMutation::ResourceInFlight;
                }
                state.entries.insert(
                    key,
                    MutationEntry::InFlight {
                        fingerprint,
                        exclusion_scope: exclusion_scope.map(str::to_owned),
                    },
                );
                BeginMutation::Started
            }
        }
    }

    pub fn complete(
        &self,
        scope: &str,
        request_id: &str,
        response: &T,
    ) -> Result<(), MutationLedgerError> {
        let response_bytes = response.retained_bytes();
        let mut state = lock(&self.state);
        let key = (scope.to_owned(), request_id.to_owned());
        match state.entries.get_mut(&key) {
            Some(entry @ MutationEntry::InFlight { .. }) => {
                let MutationEntry::InFlight { fingerprint, .. } = entry else {
                    unreachable!()
                };
                let fingerprint = std::mem::take(fingerprint);
                *entry = if response_bytes > self.completed_response_capacity {
                    MutationEntry::CompletedUnreplayable { fingerprint }
                } else {
                    MutationEntry::Completed {
                        fingerprint,
                        response: response.clone(),
                    }
                };
            }
            Some(MutationEntry::Completed { .. })
            | Some(MutationEntry::CompletedUnreplayable { .. })
            | None => {
                return Err(MutationLedgerError::NotInFlight);
            }
        }
        let retained_response_bytes = if response_bytes > self.completed_response_capacity {
            0
        } else {
            response_bytes
        };
        state.completed_response_bytes = state
            .completed_response_bytes
            .saturating_add(retained_response_bytes);
        state.completed.push_back((key, retained_response_bytes));
        while state.completed_response_bytes > self.completed_response_capacity {
            let Some(index) = state.completed.iter().position(|(_, bytes)| *bytes > 0) else {
                break;
            };
            if let Some((expired, expired_response_bytes)) = state.completed.remove(index) {
                if let Some(MutationEntry::Completed { fingerprint, .. }) =
                    state.entries.remove(&expired)
                {
                    state.entries.insert(
                        expired.clone(),
                        MutationEntry::CompletedUnreplayable { fingerprint },
                    );
                    state.completed.insert(index, (expired, 0));
                }
                state.completed_response_bytes = state
                    .completed_response_bytes
                    .saturating_sub(expired_response_bytes);
            }
        }
        while state.completed.len() > self.completed_capacity {
            if let Some((expired, expired_response_bytes)) = state.completed.pop_front() {
                state.entries.remove(&expired);
                state.completed_response_bytes = state
                    .completed_response_bytes
                    .saturating_sub(expired_response_bytes);
            }
        }
        Ok(())
    }

    pub fn abort(&self, scope: &str, request_id: &str) {
        let mut state = lock(&self.state);
        let key = (scope.to_owned(), request_id.to_owned());
        if matches!(
            state.entries.get(&key),
            Some(MutationEntry::InFlight { .. })
        ) {
            state.entries.remove(&key);
        }
    }
}

fn exclusion_scopes_conflict(left: &str, right: &str) -> bool {
    left == right || wildcard_matches(left, right) || wildcard_matches(right, left)
}

fn wildcard_matches(pattern: &str, value: &str) -> bool {
    pattern
        .strip_suffix('*')
        .is_some_and(|prefix| value.starts_with(prefix))
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

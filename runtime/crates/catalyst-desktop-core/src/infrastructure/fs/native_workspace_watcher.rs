use crate::application::ports::workspace_watcher::WorkspaceInvalidation;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::Duration;

#[derive(Debug, thiserror::Error)]
pub enum WorkspaceWatcherError {
    #[error("workspace watcher failed")]
    Notify(#[from] notify::Error),
    #[error("workspace watcher disconnected")]
    Disconnected,
    #[error("workspace watcher timed out")]
    Timeout,
}

#[derive(Debug, Default)]
pub struct EventCoalescer {
    paths: BTreeSet<PathBuf>,
    overflowed: bool,
    revision: u64,
}

impl EventCoalescer {
    pub fn record_path(&mut self, path: PathBuf) {
        self.paths.insert(path);
    }

    pub fn record_overflow(&mut self) {
        self.overflowed = true;
    }

    pub fn flush(&mut self) -> Option<WorkspaceInvalidation> {
        if !self.overflowed && self.paths.is_empty() {
            return None;
        }
        self.revision += 1;
        if self.overflowed {
            self.overflowed = false;
            self.paths.clear();
            return Some(WorkspaceInvalidation::FullRescan {
                revision: self.revision,
            });
        }
        Some(WorkspaceInvalidation::PathsChanged {
            revision: self.revision,
            paths: std::mem::take(&mut self.paths).into_iter().collect(),
        })
    }
}

pub struct NativeWorkspaceWatcher {
    root: PathBuf,
    _watcher: RecommendedWatcher,
    receiver: Receiver<notify::Result<Event>>,
    coalescer: EventCoalescer,
}

impl NativeWorkspaceWatcher {
    pub fn watch(root: impl AsRef<Path>) -> Result<Self, WorkspaceWatcherError> {
        let root = std::fs::canonicalize(root.as_ref()).map_err(notify::Error::io)?;
        let (sender, receiver) = mpsc::channel();
        let mut watcher = notify::recommended_watcher(move |event| {
            let _ = sender.send(event);
        })?;
        watcher.watch(&root, RecursiveMode::Recursive)?;
        Ok(Self {
            root,
            _watcher: watcher,
            receiver,
            coalescer: EventCoalescer::default(),
        })
    }

    pub fn recv_timeout(
        &mut self,
        timeout: Duration,
    ) -> Result<WorkspaceInvalidation, WorkspaceWatcherError> {
        let first = self
            .receiver
            .recv_timeout(timeout)
            .map_err(|error| match error {
                RecvTimeoutError::Timeout => WorkspaceWatcherError::Timeout,
                RecvTimeoutError::Disconnected => WorkspaceWatcherError::Disconnected,
            })??;
        self.record(first);
        while let Ok(event) = self.receiver.try_recv() {
            self.record(event?);
        }
        self.coalescer
            .flush()
            .ok_or(WorkspaceWatcherError::Disconnected)
    }

    fn record(&mut self, event: Event) {
        if matches!(event.kind, EventKind::Other) {
            self.coalescer.record_overflow();
            return;
        }
        for path in event.paths {
            if let Ok(relative) = path.strip_prefix(&self.root) {
                self.coalescer.record_path(relative.to_owned());
            }
        }
    }
}

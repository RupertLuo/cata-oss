#![allow(dead_code)]
use catalyst_auth_protocol::{DesktopRelease, ScopedFeedUrl};

/// Existing runtime presentation state, separate from AtomicUpdateService's installation gate.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum UpdateLifecycle {
    Idle,
    Checking,
    Available,
    Downloading,
    Downloaded,
    WaitingForIdle,
    ReadyToInstall,
    Failed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum UpdateRecoveryOutcome {
    Committed,
    RolledBack,
}

#[derive(Clone, Debug)]
pub(crate) struct UpdateRecovery {
    pub(crate) release_id: String,
    pub(crate) version: String,
    pub(crate) outcome: UpdateRecoveryOutcome,
    pub(crate) occurred_at: i64,
}

pub(crate) struct UpdateStatus {
    pub(crate) current_version: String,
    pub(crate) lifecycle: UpdateLifecycle,
    pub(crate) release: Option<DesktopRelease>,
    pub(crate) error: Option<UpdateError>,
    pub(crate) recovery: Option<UpdateRecovery>,
}

pub(crate) struct UpdateDownloadCredential {
    pub(crate) release_id: String,
    pub(crate) feed_url: ScopedFeedUrl,
    pub(crate) token_expires_at: i64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum UpdateError {
    StateUnavailable,
    RecoveryUnavailable,
    ServiceUnavailable,
    ReleaseInvalid,
    ReleaseUnavailable,
    CredentialExpired,
    JournalFailed,
    PrepareFailed,
}

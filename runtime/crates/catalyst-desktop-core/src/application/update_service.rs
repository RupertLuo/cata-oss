use std::sync::Arc;

use thiserror::Error;

use super::ports::update_preparation::{UpdateJournalEntry, UpdatePreparationPort};
use crate::domain::updates::PendingDesktopRelease;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PrepareInstallOutcome {
    WaitingForIdle,
    ReadyToInstall,
}

#[derive(Clone, Debug, Eq, Error, PartialEq)]
pub enum UpdatePreparationError {
    #[error("no desktop update has been downloaded")]
    NoDownloadedRelease,
    #[error("another desktop release is already pending")]
    ConflictingRelease,
    #[error("desktop release metadata is invalid")]
    InvalidRelease,
    #[error("desktop update preparation step failed: {0}")]
    StepFailed(&'static str),
}

/// Three valid lifecycle states of the desktop update gate.
///
/// The impossible state "ready without a release" is structurally excluded.
#[derive(Debug)]
enum UpdateState {
    /// No download has been signalled yet.
    Idle,
    /// A release has been downloaded but preparation has not completed.
    Downloaded(PendingDesktopRelease),
    /// Preparation succeeded; the process may be replaced.
    Ready(PendingDesktopRelease),
}

pub struct AtomicUpdateService {
    port: Arc<dyn UpdatePreparationPort>,
    state: UpdateState,
}

impl AtomicUpdateService {
    pub fn new(port: Arc<dyn UpdatePreparationPort>) -> Self {
        Self {
            port,
            state: UpdateState::Idle,
        }
    }

    pub fn downloaded(
        &mut self,
        release: PendingDesktopRelease,
    ) -> Result<(), UpdatePreparationError> {
        if !release.validate() {
            return Err(UpdatePreparationError::InvalidRelease);
        }
        match &self.state {
            UpdateState::Downloaded(existing) | UpdateState::Ready(existing)
                if existing != &release =>
            {
                return Err(UpdatePreparationError::ConflictingRelease);
            }
            UpdateState::Ready(_) => {
                // Already prepared for the same release; idempotent.
                return Ok(());
            }
            _ => {}
        }
        self.state = UpdateState::Downloaded(release);
        Ok(())
    }

    pub fn prepare_install(&mut self) -> Result<PrepareInstallOutcome, UpdatePreparationError> {
        let release = match &self.state {
            UpdateState::Ready(_) => return Ok(PrepareInstallOutcome::ReadyToInstall),
            UpdateState::Downloaded(r) => r,
            UpdateState::Idle => return Err(UpdatePreparationError::NoDownloadedRelease),
        };
        let blockers = self.port.blockers()?;
        if blockers.is_busy() {
            if release.mandatory {
                self.port.block_new_runs()?;
            }
            return Ok(PrepareInstallOutcome::WaitingForIdle);
        }
        if release.mandatory {
            self.port.block_new_runs()?;
        }
        self.port.close_mutations()?;
        let result = (|| {
            self.port.flush_rollout()?;
            self.port.flush_sqlite()?;
            self.port.wait_for_artifacts()?;
            let database_backup_path = self.port.backup_database(&release.release_id)?;
            self.port.write_journal(&UpdateJournalEntry {
                release_id: release.release_id.clone(),
                version: release.version.clone(),
                database_backup_path,
                previous_installer_sha512: release.previous_installer_sha512.clone(),
            })
        })();
        if let Err(error) = result {
            self.port.reopen_mutations();
            return Err(error);
        }
        // Transition to terminal state. Take the release out of Downloaded.
        let UpdateState::Downloaded(release) =
            std::mem::replace(&mut self.state, UpdateState::Idle)
        else {
            unreachable!("matched Downloaded above");
        };
        self.state = UpdateState::Ready(release);
        Ok(PrepareInstallOutcome::ReadyToInstall)
    }
}

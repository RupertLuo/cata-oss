use std::sync::{Arc, Mutex};

use catalyst_desktop_core::application::ports::update_preparation::{
    UpdateBlockers, UpdateJournalEntry, UpdatePreparationPort,
};
use catalyst_desktop_core::application::update_service::{
    AtomicUpdateService, PrepareInstallOutcome, UpdatePreparationError,
};
use catalyst_desktop_core::domain::updates::PendingDesktopRelease;

#[derive(Default)]
struct FakePort {
    blockers: Mutex<UpdateBlockers>,
    calls: Mutex<Vec<&'static str>>,
    fail_at: Mutex<Option<&'static str>>,
}

impl FakePort {
    fn calls(&self) -> Vec<&'static str> {
        self.calls.lock().unwrap().clone()
    }

    fn call(&self, name: &'static str) -> Result<(), UpdatePreparationError> {
        self.calls.lock().unwrap().push(name);
        if *self.fail_at.lock().unwrap() == Some(name) {
            return Err(UpdatePreparationError::StepFailed(name));
        }
        Ok(())
    }
}

impl UpdatePreparationPort for FakePort {
    fn blockers(&self) -> Result<UpdateBlockers, UpdatePreparationError> {
        self.calls.lock().unwrap().push("blockers");
        Ok(self.blockers.lock().unwrap().clone())
    }

    fn block_new_runs(&self) -> Result<(), UpdatePreparationError> {
        self.call("block_new_runs")
    }
    fn close_mutations(&self) -> Result<(), UpdatePreparationError> {
        self.call("close_mutations")
    }
    fn flush_rollout(&self) -> Result<(), UpdatePreparationError> {
        self.call("flush_rollout")
    }
    fn flush_sqlite(&self) -> Result<(), UpdatePreparationError> {
        self.call("flush_sqlite")
    }
    fn wait_for_artifacts(&self) -> Result<(), UpdatePreparationError> {
        self.call("wait_for_artifacts")
    }
    fn backup_database(&self, _release_id: &str) -> Result<String, UpdatePreparationError> {
        self.call("backup_database")?;
        Ok("C:/backups/workspace.sqlite3".to_string())
    }
    fn write_journal(&self, entry: &UpdateJournalEntry) -> Result<(), UpdatePreparationError> {
        assert_eq!(entry.release_id, "release-1");
        assert_eq!(entry.version, "1.2.0");
        assert_eq!(entry.database_backup_path, "C:/backups/workspace.sqlite3");
        assert!(!entry.previous_installer_sha512.is_empty());
        self.call("write_journal")
    }
    fn reopen_mutations(&self) {
        self.calls.lock().unwrap().push("reopen_mutations");
    }
}

fn release(mandatory: bool) -> PendingDesktopRelease {
    PendingDesktopRelease {
        release_id: "release-1".to_string(),
        version: "1.2.0".to_string(),
        mandatory,
        previous_installer_sha512: "b".repeat(128),
    }
}

#[test]
fn active_work_delays_install_and_mandatory_updates_block_new_runs() {
    let port = Arc::new(FakePort::default());
    port.blockers.lock().unwrap().active_turn = true;
    let mut service = AtomicUpdateService::new(port.clone());
    service.downloaded(release(true)).unwrap();

    assert_eq!(
        service.prepare_install().unwrap(),
        PrepareInstallOutcome::WaitingForIdle
    );
    assert_eq!(port.calls(), vec!["blockers", "block_new_runs"]);
}

#[test]
fn preparation_closes_and_flushes_every_owner_before_journaling() {
    let port = Arc::new(FakePort::default());
    let mut service = AtomicUpdateService::new(port.clone());
    service.downloaded(release(false)).unwrap();

    assert_eq!(
        service.prepare_install().unwrap(),
        PrepareInstallOutcome::ReadyToInstall
    );
    assert_eq!(
        port.calls(),
        vec![
            "blockers",
            "close_mutations",
            "flush_rollout",
            "flush_sqlite",
            "wait_for_artifacts",
            "backup_database",
            "write_journal",
        ]
    );
    assert_eq!(
        service.prepare_install().unwrap(),
        PrepareInstallOutcome::ReadyToInstall
    );
    assert_eq!(
        port.calls()
            .iter()
            .filter(|call| **call == "write_journal")
            .count(),
        1
    );
}

#[test]
fn failed_preparation_reopens_mutations_and_remains_retryable() {
    let port = Arc::new(FakePort::default());
    *port.fail_at.lock().unwrap() = Some("flush_sqlite");
    let mut service = AtomicUpdateService::new(port.clone());
    service.downloaded(release(false)).unwrap();

    assert_eq!(
        service.prepare_install(),
        Err(UpdatePreparationError::StepFailed("flush_sqlite"))
    );
    assert_eq!(port.calls().last(), Some(&"reopen_mutations"));

    *port.fail_at.lock().unwrap() = None;
    assert_eq!(
        service.prepare_install().unwrap(),
        PrepareInstallOutcome::ReadyToInstall
    );
}

#[test]
fn every_busy_owner_delays_install() {
    for mutate in [
        |value: &mut UpdateBlockers| value.approval = true,
        |value: &mut UpdateBlockers| value.cancel_finalization = true,
        |value: &mut UpdateBlockers| value.artifact_mutation = true,
        |value: &mut UpdateBlockers| value.migration = true,
        |value: &mut UpdateBlockers| value.database_transaction = true,
    ] {
        let port = Arc::new(FakePort::default());
        mutate(&mut port.blockers.lock().unwrap());
        let mut service = AtomicUpdateService::new(port);
        service.downloaded(release(false)).unwrap();
        assert_eq!(
            service.prepare_install().unwrap(),
            PrepareInstallOutcome::WaitingForIdle
        );
    }
}

#[test]
fn prepare_install_when_idle_returns_no_downloaded_release() {
    let port = Arc::new(FakePort::default());
    let mut service = AtomicUpdateService::new(port);
    assert_eq!(
        service.prepare_install(),
        Err(UpdatePreparationError::NoDownloadedRelease)
    );
}

#[test]
fn conflicting_release_is_rejected() {
    let port = Arc::new(FakePort::default());
    let mut service = AtomicUpdateService::new(port);
    service.downloaded(release(false)).unwrap();

    let different = PendingDesktopRelease {
        release_id: "release-2".to_string(),
        version: "2.0.0".to_string(),
        mandatory: false,
        previous_installer_sha512: "c".repeat(128),
    };
    assert_eq!(
        service.downloaded(different),
        Err(UpdatePreparationError::ConflictingRelease)
    );
}

#[test]
fn idempotent_downloaded_with_same_release_after_ready() {
    let port = Arc::new(FakePort::default());
    let mut service = AtomicUpdateService::new(port);
    service.downloaded(release(false)).unwrap();
    service.prepare_install().unwrap();

    // Calling downloaded() again with the same release after Ready is idempotent.
    assert!(service.downloaded(release(false)).is_ok());
    assert_eq!(
        service.prepare_install().unwrap(),
        PrepareInstallOutcome::ReadyToInstall
    );
}

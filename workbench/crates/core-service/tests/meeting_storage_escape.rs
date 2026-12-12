//! Startup must survive meeting storage that cannot be opened.
//!
//! Meeting storage used to fail the whole Local Backend start, so a database written by a newer
//! build (a downgrade or a rollback) left the desktop permanently unopenable with no self recovery.
//! Startup now moves the unreadable data aside and continues, and reports where the customer can
//! retrieve the original files.

use std::path::{Path, PathBuf};

use catalyst_meeting::MeetingService;
use migration_support::escape;
use migration_support::manifest::{self, DatabaseState};

/// Write a meeting database whose schema version is far beyond the read-only window, which is what
/// a build older than the one that last wrote the data observes.
fn write_unsupported_meeting_store(meeting_root: &Path) {
    MeetingService::open(meeting_root).expect("a fresh meeting store opens");
    let database = meeting_root.join("meeting-v1.sqlite3");
    let connection = rusqlite::Connection::open(&database).expect("meeting database opens");
    connection
        .pragma_update(None, "user_version", 999_i64)
        .expect("schema version is raised beyond the supported window");
}

fn recorded_meeting_records(meeting_root: &Path) -> PathBuf {
    let records = meeting_root.join("records").join("customer-recording");
    std::fs::create_dir_all(&records).expect("recording directory is created");
    std::fs::write(records.join("recording.m4a"), b"customer audio").expect("recording is written");
    records
}

#[test]
fn unsupported_meeting_storage_is_quarantined_so_startup_continues() {
    let data_root = tempfile::tempdir().expect("data root");
    let meeting_root = data_root.path().join("meetings");
    write_unsupported_meeting_store(&meeting_root);
    recorded_meeting_records(&meeting_root);

    // The first open fails exactly the way the customer's start did.
    let rejected = MeetingService::open(&meeting_root);
    assert!(
        rejected.is_err(),
        "storage newer than this build must not open"
    );

    let (_service, quarantined) = escape::open_or_quarantine(
        data_root.path(),
        "meeting",
        std::slice::from_ref(&meeting_root),
        || MeetingService::open(&meeting_root),
    )
    .expect("startup opens meeting storage after moving the unreadable data aside");

    let quarantined = quarantined.expect("the unreadable data was moved aside");
    assert_eq!(quarantined.domain, "meeting");
    assert_eq!(
        std::fs::read(
            quarantined
                .path
                .join("meetings")
                .join("records")
                .join("customer-recording")
                .join("recording.m4a"),
        )
        .expect("the customer's recording is retrievable from the reported path"),
        b"customer audio",
    );
    assert!(
        meeting_root.join("meeting-v1.sqlite3").is_file(),
        "meetings stay usable on a rebuilt store"
    );

    escape::try_record_quarantine(data_root.path(), std::slice::from_ref(&quarantined));
    let manifest = manifest::read_manifest(data_root.path())
        .expect("manifest reads")
        .expect("manifest exists");
    let entry = manifest
        .databases
        .get("meeting")
        .expect("the data health panel can report meeting storage");
    assert_eq!(entry.status, DatabaseState::Rebuilt);
    assert!(
        entry
            .reason
            .as_deref()
            .expect("a reason is recorded")
            .contains(&quarantined.path.display().to_string()),
        "the customer is told which disk location holds the original data"
    );
}

#[test]
fn quarantined_meeting_data_is_never_deleted_by_backup_rotation() {
    let data_root = tempfile::tempdir().expect("data root");
    let meeting_root = data_root.path().join("meetings");
    write_unsupported_meeting_store(&meeting_root);
    recorded_meeting_records(&meeting_root);

    let (_service, quarantined) = escape::open_or_quarantine(
        data_root.path(),
        "meeting",
        std::slice::from_ref(&meeting_root),
        || MeetingService::open(&meeting_root),
    )
    .expect("startup continues");
    let quarantined = quarantined.expect("the unreadable data was moved aside");

    // Backup rotation keeps only the most recent backup sets, so quarantined customer data must not
    // live under the rotated backups root.
    migration_support::backup::cleanup_old_backups(data_root.path()).expect("rotation runs");

    assert!(
        !quarantined
            .path
            .starts_with(migration_support::backup::backups_root(data_root.path())),
        "quarantined data must stay outside the rotated backups root"
    );
    assert!(
        quarantined.path.join("meetings").is_dir(),
        "quarantined data survives backup rotation"
    );
}

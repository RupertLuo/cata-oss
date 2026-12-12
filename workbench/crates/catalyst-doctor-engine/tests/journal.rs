use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

use catalyst_doctor_engine::{
    ComponentId, JournalError, JournalWriter, StartupStage, StartupStageEvent, read_journal,
    summarize_journal,
};
use tempfile::TempDir;

#[test]
fn writer_flushes_valid_events_that_reader_round_trips() {
    let fixture = JournalFixture::new();
    let mut writer = JournalWriter::create(&fixture.path).unwrap();

    writer
        .append(&event(1, StartupStage::LauncherStarted))
        .unwrap();
    writer
        .append(&event(2, StartupStage::ElectronSpawnRequested))
        .unwrap();
    drop(writer);

    let events = read_journal(&fixture.path, 8 * 1024 * 1024).unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[1].stage, StartupStage::ElectronSpawnRequested);
}

#[test]
fn writer_rejects_duplicate_or_lower_process_sequences() {
    let fixture = JournalFixture::new();
    let mut writer = JournalWriter::create(&fixture.path).unwrap();
    writer
        .append(&event(2, StartupStage::LauncherStarted))
        .unwrap();

    assert!(matches!(
        writer.append(&event(2, StartupStage::ElectronSpawnRequested)),
        Err(JournalError::InvalidSequence)
    ));
    assert!(matches!(
        writer.append(&event(1, StartupStage::ElectronSpawnRequested)),
        Err(JournalError::InvalidSequence)
    ));
}

#[test]
fn reader_stops_at_the_first_oversized_record() {
    let fixture = JournalFixture::new();
    fs::write(&fixture.path, format!("{}\n", "x".repeat(4_097))).unwrap();

    assert!(matches!(
        read_journal(&fixture.path, 1 << 20),
        Err(JournalError::RecordTooLarge)
    ));
}

#[test]
fn reader_rejects_unknown_json_fields() {
    let fixture = JournalFixture::new();
    let mut value = serde_json::to_value(event(1, StartupStage::LauncherStarted)).unwrap();
    value["environment"] = serde_json::json!({"TOKEN": "secret"});
    fs::write(&fixture.path, format!("{value}\n")).unwrap();

    assert!(matches!(
        read_journal(&fixture.path, 1 << 20),
        Err(JournalError::InvalidRecord)
    ));
}

#[test]
fn interrupted_summary_preserves_evidence_without_inventing_a_failure() {
    let events = vec![
        event(1, StartupStage::LauncherStarted),
        event(2, StartupStage::ElectronProcessStarted),
    ];

    let summary = summarize_journal(&events);
    assert!(!summary.completed);
    assert_eq!(
        summary.last_confirmed_stage,
        Some(StartupStage::ElectronProcessStarted)
    );
    assert_eq!(summary.failure_code, None);
}

fn event(sequence: u64, stage: StartupStage) -> StartupStageEvent {
    StartupStageEvent {
        schema_version: 1,
        startup_session_id: "01JTESTSESSION00000000000000".into(),
        process_instance_id: "launcher-7".into(),
        sequence,
        monotonic_ms: sequence * 10,
        stage,
        component: ComponentId::Launcher,
        facts: BTreeMap::new(),
    }
}

struct JournalFixture {
    _root: TempDir,
    path: PathBuf,
}

impl JournalFixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let path = journal_path(root.path());
        Self { _root: root, path }
    }
}

fn journal_path(root: &Path) -> PathBuf {
    root.join("startup.jsonl")
}

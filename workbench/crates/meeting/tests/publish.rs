use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

use catalyst_meeting::{
    CandidateMinute, CandidateTranscript, ImportSource, JobGoal, JobKind, JobStage, JobTurnPurpose,
    MeetingError, MeetingFileId, MeetingService, MeetingStore, MeetingTitle, MinuteKind, VersionId,
};
use serde_json::Value;
use sha2::Digest;
use tempfile::TempDir;
use zip::write::SimpleFileOptions;

fn write_valid_docx(path: &Path, body: &str) {
    let file = File::create(path).unwrap();
    let mut archive = zip::ZipWriter::new(file);
    archive
        .start_file("[Content_Types].xml", SimpleFileOptions::default())
        .unwrap();
    archive
        .write_all(br#"<?xml version="1.0"?><Types/>"#)
        .unwrap();
    archive
        .start_file("word/document.xml", SimpleFileOptions::default())
        .unwrap();
    archive
        .write_all(format!("<document>{body}</document>").as_bytes())
        .unwrap();
    archive.finish().unwrap();
}

struct Fixture {
    _temp: TempDir,
    root: PathBuf,
    meeting_id: catalyst_meeting::MeetingId,
    job_id: catalyst_meeting::JobId,
    workspace: PathBuf,
}

fn fixture(outputs: Vec<MinuteKind>) -> Fixture {
    fixture_for_stage(outputs, JobStage::Minutes, JobTurnPurpose::Minutes)
}

fn fixture_for_stage(
    outputs: Vec<MinuteKind>,
    stage: JobStage,
    purpose: JobTurnPurpose,
) -> Fixture {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let upload = temp.path().join("recording.wav");
    fs::write(&upload, b"RIFF").unwrap();
    let mut service = MeetingService::open(&root).unwrap();
    let detail = service
        .import_sources(
            "account-a",
            MeetingTitle::new("产品例会").unwrap(),
            vec![ImportSource {
                path: upload,
                original_name: None,
            }],
            1_000,
        )
        .unwrap();
    drop(service);

    let workspace = temp.path().join("thread-workspace");
    let job_workspace = workspace.join("meeting-runs").join("job-one");
    fs::create_dir_all(&job_workspace).unwrap();
    let mut store = MeetingStore::open(&root).unwrap();
    store
        .bind_thread(
            "account-a",
            &detail.meeting.meeting_id,
            "thread-1",
            workspace.to_str().unwrap(),
            1_001,
        )
        .unwrap();
    let job = store
        .begin_job(
            &detail.meeting.meeting_id,
            JobKind::InitialMinutes,
            stage,
            JobGoal::new(
                outputs,
                "生成会议纪要",
                "gpt-5.4",
                "high",
                "meeting-runs/job-one",
                None,
            )
            .unwrap(),
            1_002,
        )
        .unwrap();
    store
        .record_turn(&job.job_id, "turn-1", purpose, 0)
        .unwrap();
    drop(store);

    Fixture {
        _temp: temp,
        root,
        meeting_id: detail.meeting.meeting_id,
        job_id: job.job_id,
        workspace: job_workspace,
    }
}

#[test]
fn transcript_publication_is_atomic_and_export_targets_are_trusted_files() {
    let fixture = fixture_for_stage(
        vec![MinuteKind::Detailed],
        JobStage::HighQualityTranscript,
        JobTurnPurpose::TranscriptReconciliation,
    );
    let markdown = fixture.workspace.join("transcript.md");
    let structured = fixture.workspace.join("transcript.json");
    fs::write(&markdown, "# 逐字稿\n\n你好").unwrap();
    fs::write(
        &structured,
        serde_json::to_vec(&serde_json::json!({
            "segments": [{"startMs": 0, "endMs": 1000, "text": "你好"}]
        }))
        .unwrap(),
    )
    .unwrap();
    let mut service = MeetingService::open(&fixture.root).unwrap();

    let transcript = service
        .publish_transcript(
            &fixture.job_id,
            CandidateTranscript {
                markdown_path: markdown,
                json_path: structured,
                turn_id: Some("turn-1".to_owned()),
            },
            2_000,
        )
        .unwrap();

    let final_root = fixture
        .root
        .join("records")
        .join(fixture.meeting_id.as_str())
        .join("transcript")
        .join("final");
    assert_eq!(
        transcript.markdown_relative_path,
        final_root
            .join("transcript.md")
            .strip_prefix(&fixture.root)
            .unwrap()
    );
    assert!(final_root.join("transcript.md").is_file());
    assert!(final_root.join("transcript.json").is_file());
    let manifest: Value =
        serde_json::from_slice(&fs::read(final_root.join("transcript-manifest.json")).unwrap())
            .unwrap();
    assert_eq!(manifest["schemaVersion"], 1);
    assert_eq!(manifest["meetingId"], fixture.meeting_id.as_str());
    assert_eq!(manifest["jobId"], fixture.job_id.as_str());
    assert_eq!(manifest["threadId"], "thread-1");
    assert_eq!(manifest["turnId"], "turn-1");
    assert_eq!(manifest["markdown"]["sha256"], transcript.markdown_digest);
    assert_eq!(manifest["json"]["sha256"], transcript.json_digest);
    let detail = service.detail("account-a", &fixture.meeting_id).unwrap();
    assert!(detail.meeting.sources_frozen);

    let exported = service
        .export_target("account-a", &fixture.meeting_id, MeetingFileId::Transcript)
        .unwrap();
    assert_eq!(
        exported.path,
        fs::canonicalize(final_root.join("transcript.md")).unwrap()
    );
    assert_eq!(exported.mime_type, "text/markdown");
    assert_eq!(exported.sha256, transcript.markdown_digest);
}

#[test]
fn recording_export_requires_the_owned_source_manifest_and_digest() {
    let fixture = fixture(vec![MinuteKind::Detailed]);
    let service = MeetingService::open(&fixture.root).unwrap();
    let source = service
        .detail("account-a", &fixture.meeting_id)
        .unwrap()
        .sources
        .remove(0);

    let exported = service
        .export_target(
            "account-a",
            &fixture.meeting_id,
            MeetingFileId::Recording(source.source_id.clone()),
        )
        .unwrap();
    assert_eq!(exported.mime_type, "audio/wav");

    let source_root = fixture
        .root
        .join(source.relative_path)
        .parent()
        .unwrap()
        .to_path_buf();
    fs::write(source_root.join("source-manifest.json"), b"not-json").unwrap();
    assert!(matches!(
        service.export_target(
            "account-a",
            &fixture.meeting_id,
            MeetingFileId::Recording(source.source_id),
        ),
        Err(MeetingError::InvalidRecord)
    ));
}

#[test]
fn failed_transcript_registration_leaves_sources_editable() {
    let fixture = fixture_for_stage(
        vec![MinuteKind::Detailed],
        JobStage::HighQualityTranscript,
        JobTurnPurpose::TranscriptReconciliation,
    );
    let markdown = fixture.workspace.join("transcript.md");
    let structured = fixture.workspace.join("transcript.json");
    fs::write(&markdown, "# 逐字稿\n\n你好").unwrap();
    fs::write(
        &structured,
        serde_json::to_vec(&serde_json::json!({
            "segments": [{"startMs": 0, "endMs": 1000, "text": "你好"}]
        }))
        .unwrap(),
    )
    .unwrap();
    let connection = rusqlite::Connection::open(fixture.root.join("meeting-v1.sqlite3")).unwrap();
    connection
        .execute_batch(
            "CREATE TRIGGER fail_source_freeze
             BEFORE UPDATE OF sources_frozen ON meetings
             WHEN NEW.sources_frozen = 1
             BEGIN SELECT RAISE(ABORT, 'injected'); END;",
        )
        .unwrap();
    let mut service = MeetingService::open(&fixture.root).unwrap();

    assert!(
        service
            .publish_transcript(
                &fixture.job_id,
                CandidateTranscript {
                    markdown_path: markdown,
                    json_path: structured,
                    turn_id: Some("turn-1".to_owned()),
                },
                2_000,
            )
            .is_err()
    );
    let detail = service.detail("account-a", &fixture.meeting_id).unwrap();
    assert!(detail.transcript.is_none());
    assert!(!detail.meeting.sources_frozen);
    assert!(
        !fixture
            .root
            .join("records")
            .join(fixture.meeting_id.as_str())
            .join("transcript")
            .join("final")
            .exists()
    );
}

#[test]
fn invalid_structured_transcript_leaves_no_formal_transcript() {
    let fixture = fixture_for_stage(
        vec![MinuteKind::Detailed],
        JobStage::HighQualityTranscript,
        JobTurnPurpose::TranscriptReconciliation,
    );
    let markdown = fixture.workspace.join("transcript.md");
    let structured = fixture.workspace.join("transcript.json");
    fs::write(&markdown, "# 逐字稿").unwrap();
    fs::write(&structured, b"{broken").unwrap();
    let mut service = MeetingService::open(&fixture.root).unwrap();

    assert!(matches!(
        service.publish_transcript(
            &fixture.job_id,
            CandidateTranscript {
                markdown_path: markdown,
                json_path: structured,
                turn_id: Some("turn-1".to_owned()),
            },
            2_000,
        ),
        Err(MeetingError::InvalidTranscript)
    ));
    assert!(
        service
            .detail("account-a", &fixture.meeting_id)
            .unwrap()
            .transcript
            .is_none()
    );
    assert!(
        !fixture
            .root
            .join("records")
            .join(fixture.meeting_id.as_str())
            .join("transcript")
            .exists()
    );
}

fn candidate(kind: MinuteKind, path: PathBuf) -> CandidateMinute {
    CandidateMinute {
        minute_kind: kind,
        path,
        turn_id: "turn-1".to_owned(),
        parent_version_id: None,
    }
}

fn publish_two_version_batch(fixture: &Fixture) -> Vec<catalyst_meeting::MinuteVersion> {
    let detailed = fixture.workspace.join("detailed.docx");
    let brief = fixture.workspace.join("brief.docx");
    write_valid_docx(&detailed, "detailed");
    write_valid_docx(&brief, "brief");
    MeetingService::open(&fixture.root)
        .unwrap()
        .publish_minutes(
            &fixture.job_id,
            vec![
                candidate(MinuteKind::Detailed, detailed),
                candidate(MinuteKind::Brief, brief),
            ],
            2_000,
        )
        .unwrap()
}

#[test]
fn publishing_multiple_minute_kinds_is_all_or_nothing() {
    let fixture = fixture(vec![MinuteKind::Detailed, MinuteKind::Brief]);
    let detailed = fixture.workspace.join("detailed.docx");
    let corrupt = fixture.workspace.join("brief.docx");
    write_valid_docx(&detailed, "detailed");
    fs::write(&corrupt, b"not a zip").unwrap();
    let mut service = MeetingService::open(&fixture.root).unwrap();

    let result = service.publish_minutes(
        &fixture.job_id,
        vec![
            candidate(MinuteKind::Detailed, detailed),
            candidate(MinuteKind::Brief, corrupt),
        ],
        2_000,
    );

    assert!(matches!(result, Err(MeetingError::InvalidDocx)));
    assert!(service.versions(&fixture.meeting_id).unwrap().is_empty());
    assert!(
        !fixture
            .root
            .join("records")
            .join(fixture.meeting_id.as_str())
            .join("minutes")
            .exists()
    );
}

#[test]
fn publishing_creates_immutable_versions_and_complete_manifests() {
    let fixture = fixture(vec![MinuteKind::Detailed, MinuteKind::Brief]);
    let detailed = fixture.workspace.join("detailed.docx");
    let brief = fixture.workspace.join("brief.docx");
    write_valid_docx(&detailed, "detailed");
    write_valid_docx(&brief, "brief");
    let mut service = MeetingService::open(&fixture.root).unwrap();

    let versions = service
        .publish_minutes(
            &fixture.job_id,
            vec![
                candidate(MinuteKind::Detailed, detailed),
                candidate(MinuteKind::Brief, brief),
            ],
            2_000,
        )
        .unwrap();

    assert_eq!(versions.len(), 2);
    assert_eq!(
        service.versions(&fixture.meeting_id).unwrap().len(),
        versions.len()
    );
    for version in versions {
        let absolute = fixture.root.join(&version.relative_path);
        assert!(absolute.is_file());
        let manifest_path = absolute.parent().unwrap().join("version-manifest.json");
        let manifest: Value = serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
        assert_eq!(manifest["schemaVersion"], 1);
        assert_eq!(manifest["versionId"], version.version_id.as_str());
        assert_eq!(manifest["meetingId"], fixture.meeting_id.as_str());
        assert_eq!(manifest["jobId"], fixture.job_id.as_str());
        assert_eq!(manifest["threadId"], "thread-1");
        assert_eq!(manifest["turnId"], "turn-1");
        assert_eq!(
            manifest["relativePath"],
            version.relative_path.to_str().unwrap().replace('\\', "/")
        );
        assert_eq!(manifest["byteSize"], version.byte_size);
        assert_eq!(manifest["sha256"], version.digest);
        let exported = service
            .export_target(
                "account-a",
                &fixture.meeting_id,
                MeetingFileId::Minute(version.version_id.clone()),
            )
            .unwrap();
        assert_eq!(exported.path, fs::canonicalize(&absolute).unwrap());
        assert_eq!(
            exported.mime_type,
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        );
        assert_eq!(exported.sha256, version.digest);
    }
}

#[test]
fn publication_rejects_candidates_outside_the_bound_job_workspace() {
    let fixture = fixture(vec![MinuteKind::Detailed]);
    let outside = fixture._temp.path().join("outside.docx");
    write_valid_docx(&outside, "outside");
    let mut service = MeetingService::open(&fixture.root).unwrap();

    assert!(matches!(
        service.publish_minutes(
            &fixture.job_id,
            vec![candidate(MinuteKind::Detailed, outside)],
            2_000,
        ),
        Err(MeetingError::UntrustedCandidate)
    ));
}

fn assert_recovery_removes_only_manifest_owned_unregistered_version_directories(
    legacy_windows_paths: bool,
) {
    let fixture = fixture(vec![MinuteKind::Detailed]);
    let orphan_id = VersionId::generate().unwrap();
    let minute_root = fixture
        .root
        .join("records")
        .join(fixture.meeting_id.as_str())
        .join("minutes")
        .join("detailed");
    let orphan = minute_root.join(orphan_id.as_str());
    let unrelated = minute_root.join("manual-folder");
    fs::create_dir_all(&orphan).unwrap();
    fs::create_dir_all(&unrelated).unwrap();
    write_valid_docx(&orphan.join("minutes.docx"), "orphan");
    let orphan_bytes = fs::read(orphan.join("minutes.docx")).unwrap();
    let orphan_digest = format!("{:x}", sha2::Sha256::digest(&orphan_bytes));
    let relative_path = format!(
        "records/{}/minutes/detailed/{}/minutes.docx",
        fixture.meeting_id.as_str(),
        orphan_id.as_str()
    );
    let relative_path = if legacy_windows_paths {
        relative_path.replace('/', "\\")
    } else {
        relative_path
    };
    fs::write(
        orphan.join("version-manifest.json"),
        serde_json::to_vec(&serde_json::json!({
            "schemaVersion": 1,
            "versionId": orphan_id.as_str(),
            "meetingId": fixture.meeting_id.as_str(),
            "minuteKind": "detailed",
            "relativePath": relative_path,
            "byteSize": orphan_bytes.len(),
            "sha256": orphan_digest,
            "createdAtMs": 2000,
            "modifiedAtMs": 2000,
            "generationSource": "initialMinutes",
            "jobId": fixture.job_id.as_str(),
            "threadId": "thread-1",
            "turnId": "turn-1",
            "parentVersionId": null
        }))
        .unwrap(),
    )
    .unwrap();
    let mut service = MeetingService::open(&fixture.root).unwrap();

    service.recover_publications().unwrap();

    assert!(!orphan.exists());
    assert!(unrelated.exists());
}

#[test]
fn recovery_removes_only_manifest_owned_unregistered_version_directories() {
    assert_recovery_removes_only_manifest_owned_unregistered_version_directories(false);
}

#[test]
fn recovery_accepts_legacy_windows_minute_manifest_paths() {
    assert_recovery_removes_only_manifest_owned_unregistered_version_directories(true);
}

#[test]
fn recovery_rejects_a_partially_registered_minute_batch_without_deleting_files() {
    let fixture = fixture(vec![MinuteKind::Detailed, MinuteKind::Brief]);
    let versions = publish_two_version_batch(&fixture);
    let directories = version_directories(&fixture, &versions);
    let connection = rusqlite::Connection::open(fixture.root.join("meeting-v1.sqlite3")).unwrap();
    connection
        .execute(
            "DELETE FROM minute_versions WHERE version_id = ?1",
            [versions[1].version_id.as_str()],
        )
        .unwrap();
    drop(connection);
    let mut service = MeetingService::open(&fixture.root).unwrap();

    let issues = service.recover_publications().unwrap();
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].0, fixture.meeting_id);
    assert!(matches!(issues[0].1, MeetingError::InvalidRecord));
    assert!(directories.iter().all(|directory| directory.is_dir()));
}

#[test]
fn recovery_removes_every_version_from_a_complete_unregistered_batch() {
    let fixture = fixture(vec![MinuteKind::Detailed, MinuteKind::Brief]);
    let versions = publish_two_version_batch(&fixture);
    let directories = version_directories(&fixture, &versions);
    delete_job_versions(&fixture);
    let mut service = MeetingService::open(&fixture.root).unwrap();

    service.recover_publications().unwrap();

    assert!(directories.iter().all(|directory| !directory.exists()));
    assert!(service.versions(&fixture.meeting_id).unwrap().is_empty());
}

#[test]
fn recovery_keeps_an_incomplete_unregistered_batch_for_manual_review() {
    let fixture = fixture(vec![MinuteKind::Detailed, MinuteKind::Brief]);
    let versions = publish_two_version_batch(&fixture);
    let directories = version_directories(&fixture, &versions);
    delete_job_versions(&fixture);
    fs::remove_dir_all(&directories[1]).unwrap();
    let mut service = MeetingService::open(&fixture.root).unwrap();

    service.recover_publications().unwrap();

    assert!(directories[0].is_dir());
    assert!(!directories[1].exists());
}

#[test]
fn recovery_continues_after_a_partially_registered_meeting() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let mut service = MeetingService::open(&root).unwrap();
    let bad = publish_shared_batch(&mut service, temp.path(), "bad");
    let good = publish_shared_batch(&mut service, temp.path(), "good");
    drop(service);
    let connection = rusqlite::Connection::open(root.join("meeting-v1.sqlite3")).unwrap();
    connection
        .execute(
            "DELETE FROM minute_versions WHERE version_id = ?1",
            [bad.version_ids[0].as_str()],
        )
        .unwrap();
    connection
        .execute(
            "DELETE FROM minute_versions WHERE job_id = ?1",
            [good.job_id.as_str()],
        )
        .unwrap();
    drop(connection);
    let mut service = MeetingService::open(&root).unwrap();

    service.recover_publications().unwrap();

    assert!(bad.directories.iter().all(|directory| directory.is_dir()));
    assert!(good.directories.iter().all(|directory| !directory.exists()));
}

struct SharedPublishedBatch {
    job_id: catalyst_meeting::JobId,
    version_ids: Vec<VersionId>,
    directories: Vec<PathBuf>,
}

fn publish_shared_batch(
    service: &mut MeetingService,
    temp_root: &Path,
    suffix: &str,
) -> SharedPublishedBatch {
    let source = temp_root.join(format!("{suffix}-source.txt"));
    fs::write(&source, "会议逐字稿").unwrap();
    let detail = service
        .import_sources(
            "account-a",
            MeetingTitle::new(format!("{suffix}-meeting")).unwrap(),
            vec![ImportSource {
                path: source,
                original_name: None,
            }],
            10,
        )
        .unwrap();
    let workspace = temp_root.join(format!("{suffix}-workspace"));
    let job_workspace = workspace.join("meeting-runs").join(suffix);
    fs::create_dir_all(&job_workspace).unwrap();
    service
        .bind_thread(
            "account-a",
            &detail.meeting.meeting_id,
            &format!("{suffix}-thread"),
            workspace.to_str().unwrap(),
            11,
        )
        .unwrap();
    let job = service
        .begin_job_with_id(
            catalyst_meeting::JobId::generate().unwrap(),
            &detail.meeting.meeting_id,
            JobKind::InitialMinutes,
            JobStage::Minutes,
            JobGoal::new(
                vec![MinuteKind::Detailed, MinuteKind::Brief],
                "",
                "gpt-5.4",
                "high",
                format!("meeting-runs/{suffix}"),
                None,
            )
            .unwrap(),
            12,
        )
        .unwrap();
    let turn_id = format!("{suffix}-turn");
    service
        .record_turn(&job.job_id, &turn_id, JobTurnPurpose::Minutes, 0)
        .unwrap();
    let detailed = job_workspace.join("detailed.docx");
    let brief = job_workspace.join("brief.docx");
    write_valid_docx(&detailed, "detailed");
    write_valid_docx(&brief, "brief");
    let versions = service
        .publish_minutes(
            &job.job_id,
            vec![
                CandidateMinute {
                    minute_kind: MinuteKind::Detailed,
                    path: detailed,
                    turn_id: turn_id.clone(),
                    parent_version_id: None,
                },
                CandidateMinute {
                    minute_kind: MinuteKind::Brief,
                    path: brief,
                    turn_id,
                    parent_version_id: None,
                },
            ],
            13,
        )
        .unwrap();
    SharedPublishedBatch {
        job_id: job.job_id,
        version_ids: versions
            .iter()
            .map(|version| version.version_id.clone())
            .collect(),
        directories: versions
            .iter()
            .map(|version| {
                service
                    .root()
                    .join(&version.relative_path)
                    .parent()
                    .unwrap()
                    .to_owned()
            })
            .collect(),
    }
}

fn version_directories(
    fixture: &Fixture,
    versions: &[catalyst_meeting::MinuteVersion],
) -> Vec<PathBuf> {
    versions
        .iter()
        .map(|version| {
            fixture
                .root
                .join(&version.relative_path)
                .parent()
                .unwrap()
                .to_owned()
        })
        .collect()
}

fn delete_job_versions(fixture: &Fixture) {
    let connection = rusqlite::Connection::open(fixture.root.join("meeting-v1.sqlite3")).unwrap();
    connection
        .execute(
            "DELETE FROM minute_versions WHERE job_id = ?1",
            [fixture.job_id.as_str()],
        )
        .unwrap();
}

fn assert_recovery_removes_a_manifest_owned_unregistered_transcript_directory(
    legacy_windows_paths: bool,
) {
    let fixture = fixture_for_stage(
        vec![MinuteKind::Detailed],
        JobStage::HighQualityTranscript,
        JobTurnPurpose::TranscriptReconciliation,
    );
    let markdown = fixture.workspace.join("transcript.md");
    let structured = fixture.workspace.join("transcript.json");
    fs::write(&markdown, "# 逐字稿\n\n你好").unwrap();
    fs::write(
        &structured,
        serde_json::to_vec(&serde_json::json!({
            "segments": [{"startMs": 0, "endMs": 1000, "text": "你好"}]
        }))
        .unwrap(),
    )
    .unwrap();
    let mut service = MeetingService::open(&fixture.root).unwrap();
    service
        .publish_transcript(
            &fixture.job_id,
            CandidateTranscript {
                markdown_path: markdown,
                json_path: structured,
                turn_id: Some("turn-1".to_owned()),
            },
            2_000,
        )
        .unwrap();
    drop(service);
    let connection = rusqlite::Connection::open(fixture.root.join("meeting-v1.sqlite3")).unwrap();
    connection
        .execute(
            "DELETE FROM transcripts WHERE meeting_id = ?1",
            [fixture.meeting_id.as_str()],
        )
        .unwrap();
    drop(connection);
    let final_root = fixture
        .root
        .join("records")
        .join(fixture.meeting_id.as_str())
        .join("transcript")
        .join("final");
    assert!(final_root.is_dir());
    if legacy_windows_paths {
        let manifest_path = final_root.join("transcript-manifest.json");
        let mut manifest: Value =
            serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
        for file in ["markdown", "json"] {
            let relative_path = manifest[file]["relativePath"]
                .as_str()
                .unwrap()
                .replace('/', "\\");
            manifest[file]["relativePath"] = Value::String(relative_path);
        }
        fs::write(manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
    }
    let mut service = MeetingService::open(&fixture.root).unwrap();

    service.recover_publications().unwrap();

    assert!(!final_root.exists());
    fs::create_dir_all(&final_root).unwrap();
    fs::write(final_root.join("transcript-manifest.json"), b"not-json").unwrap();
    service.recover_publications().unwrap();
    assert!(final_root.is_dir());
}

#[test]
fn recovery_removes_a_manifest_owned_unregistered_transcript_directory() {
    assert_recovery_removes_a_manifest_owned_unregistered_transcript_directory(false);
}

#[test]
fn recovery_accepts_legacy_windows_transcript_manifest_paths() {
    assert_recovery_removes_a_manifest_owned_unregistered_transcript_directory(true);
}

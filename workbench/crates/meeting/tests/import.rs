use std::fs;
use std::path::{Path, PathBuf};

use catalyst_meeting::{
    ImportSource, MeetingError, MeetingService, MeetingStore, MeetingTitle, SegmentId,
    SourceAssignment, SourceMediaType, SourceRole,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tempfile::TempDir;

fn source(path: impl Into<PathBuf>) -> ImportSource {
    ImportSource {
        path: path.into(),
        original_name: None,
    }
}

fn write_file(path: &Path, bytes: &[u8]) {
    fs::write(path, bytes).unwrap();
}

#[test]
fn import_copies_supported_files_into_an_auditable_formal_layout() {
    let temp = TempDir::new().unwrap();
    let input = temp.path().join("input");
    fs::create_dir(&input).unwrap();
    let first_audio = input.join("part-1.wav");
    let second_audio = input.join("part-2.m4a");
    let transcript = input.join("notes.vtt");
    write_file(&first_audio, b"RIFF-one");
    write_file(&second_audio, b"m4a-two");
    write_file(&transcript, b"WEBVTT\n\n00:00.000 --> 00:01.000\nhello");

    let root = temp.path().join("meetings");
    let mut service = MeetingService::open(&root).unwrap();
    let detail = service
        .import_sources(
            "account-a",
            MeetingTitle::new("季度复盘").unwrap(),
            vec![
                source(&first_audio),
                source(&second_audio),
                source(&transcript),
            ],
            1_000,
        )
        .unwrap();

    assert!(!detail.meeting.sources_confirmed);
    assert_eq!(detail.sources.len(), 3);
    let record_root = root
        .join("records")
        .join(detail.meeting.meeting_id.as_str());
    assert!(!record_root.join("meeting-manifest.json").exists());

    for (index, imported) in detail.sources.iter().enumerate() {
        let extension = Path::new(&imported.original_name)
            .extension()
            .unwrap()
            .to_str()
            .unwrap()
            .to_ascii_lowercase();
        let source_root = record_root
            .join("sources")
            .join(imported.source_id.as_str());
        let copied = source_root.join(format!("original.{extension}"));
        assert_eq!(imported.relative_path, copied.strip_prefix(&root).unwrap());
        assert!(copied.is_file());
        assert_eq!(
            fs::read(&copied).unwrap(),
            fs::read([&first_audio, &second_audio, &transcript][index]).unwrap()
        );
        let bytes = fs::read(&copied).unwrap();
        assert_eq!(imported.byte_size, bytes.len() as u64);
        assert_eq!(imported.digest, format!("{:x}", Sha256::digest(&bytes)));

        let manifest: Value =
            serde_json::from_slice(&fs::read(source_root.join("source-manifest.json")).unwrap())
                .unwrap();
        assert_eq!(manifest["schemaVersion"], 1);
        assert_eq!(manifest["sourceId"], imported.source_id.as_str());
        assert_eq!(manifest["meetingId"], detail.meeting.meeting_id.as_str());
        assert_eq!(manifest["byteSize"], imported.byte_size);
        assert_eq!(manifest["sha256"], imported.digest);
    }

    assert_eq!(detail.sources[0].media_type, SourceMediaType::Audio);
    assert_eq!(detail.sources[0].role, SourceRole::SegmentMaterial);
    assert_eq!(detail.sources[2].media_type, SourceMediaType::Transcript);
    assert_eq!(detail.sources[2].role, SourceRole::SegmentMaterial);
}

#[test]
fn new_import_rejects_supplement_only_formats() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let input = temp.path().join("slides.pdf");
    write_file(&input, b"%PDF-supplement");
    let mut service = MeetingService::open(&root).unwrap();

    assert!(matches!(
        service.import_sources(
            "account-a",
            MeetingTitle::new("不接受辅助材料").unwrap(),
            vec![source(input)],
            1_000,
        ),
        Err(MeetingError::UnsupportedMedia)
    ));
    assert!(
        service
            .list_meetings("account-a", false, "")
            .unwrap()
            .is_empty()
    );
}

#[test]
fn failed_multi_source_sqlite_write_removes_every_created_source_directory() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let original = temp.path().join("original.md");
    let first = temp.path().join("first.md");
    let second = temp.path().join("second.md");
    write_file(&original, b"original");
    write_file(&first, b"first");
    write_file(&second, b"second");
    let mut service = MeetingService::open(&root).unwrap();
    let detail = service
        .import_sources(
            "account-a",
            MeetingTitle::new("事务测试").unwrap(),
            vec![source(original)],
            1_000,
        )
        .unwrap();
    let connection = rusqlite::Connection::open(root.join("meeting-v1.sqlite3")).unwrap();
    connection
        .execute_batch(
            "CREATE TRIGGER fail_source_insert BEFORE INSERT ON sources
             BEGIN SELECT RAISE(ABORT, 'injected'); END;",
        )
        .unwrap();

    assert!(
        service
            .add_sources(
                "account-a",
                &detail.meeting.meeting_id,
                vec![source(first), source(second)],
                2_000,
            )
            .is_err()
    );
    let sources = root
        .join("records")
        .join(detail.meeting.meeting_id.as_str())
        .join("sources");
    assert_eq!(fs::read_dir(sources).unwrap().count(), 1);
}

#[test]
fn a_single_audio_import_is_confirmed_as_one_segment() {
    let temp = TempDir::new().unwrap();
    let input = temp.path().join("recording.wav");
    write_file(&input, b"RIFF-audio");
    let mut service = MeetingService::open(temp.path().join("meetings")).unwrap();
    let detail = service
        .import_sources(
            "account-a",
            MeetingTitle::new("单文件会议").unwrap(),
            vec![source(&input)],
            1_000,
        )
        .unwrap();

    assert!(detail.meeting.sources_confirmed);
    assert_eq!(detail.sources.len(), 1);
    assert!(detail.sources[0].segment_id.is_some());
    assert_eq!(detail.sources[0].role, SourceRole::SegmentMaterial);
}

#[test]
fn multiple_imports_remain_unconfirmed_for_user_grouping() {
    let temp = TempDir::new().unwrap();
    let first = temp.path().join("part-1.wav");
    let second = temp.path().join("part-2.wav");
    write_file(&first, b"RIFF-first");
    write_file(&second, b"RIFF-second");
    let mut service = MeetingService::open(temp.path().join("meetings")).unwrap();
    let detail = service
        .import_sources(
            "account-a",
            MeetingTitle::new("多文件会议").unwrap(),
            vec![source(&first), source(&second)],
            1_000,
        )
        .unwrap();

    assert!(!detail.meeting.sources_confirmed);
    assert!(
        detail
            .sources
            .iter()
            .all(|source| source.segment_id.is_none())
    );
}

#[test]
fn import_rejects_untrusted_or_ambiguous_sources_before_creating_a_meeting() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let input = temp.path().join("input");
    fs::create_dir(&input).unwrap();
    let audio = input.join("recording.wav");
    let unsupported = input.join("recording.mov");
    write_file(&audio, b"audio");
    write_file(&unsupported, b"video");
    let title = MeetingTitle::new("安全导入").unwrap();
    let mut service = MeetingService::open(&root).unwrap();

    assert!(matches!(
        service.import_sources("account-a", title.clone(), vec![source(&input)], 1_000),
        Err(MeetingError::InvalidImport(_))
    ));
    assert!(matches!(
        service.import_sources(
            "account-a",
            title.clone(),
            vec![source(input.join("missing.wav"))],
            1_000
        ),
        Err(MeetingError::InvalidImport(_))
    ));
    assert!(matches!(
        service.import_sources(
            "account-a",
            title.clone(),
            vec![ImportSource {
                path: audio.clone(),
                original_name: Some("recording.mp3".to_owned()),
            }],
            1_000,
        ),
        Err(MeetingError::InvalidImport(_))
    ));
    assert!(matches!(
        service.import_sources(
            "account-a",
            title.clone(),
            vec![source(&unsupported)],
            1_000
        ),
        Err(MeetingError::UnsupportedMedia)
    ));
    assert!(matches!(
        service.import_sources(
            "account-a",
            title.clone(),
            vec![source(&audio), source(&audio)],
            1_000
        ),
        Err(MeetingError::DuplicateImport)
    ));
    assert!(matches!(
        service.import_sources(
            "account-a",
            title.clone(),
            vec![ImportSource {
                path: audio.clone(),
                original_name: Some("bad\0name.wav".to_owned()),
            }],
            1_000,
        ),
        Err(MeetingError::InvalidImport(_))
    ));
    assert!(matches!(
        service.import_sources(
            "account-a",
            title.clone(),
            (0..33).map(|_| source(&audio)).collect(),
            1_000,
        ),
        Err(MeetingError::TooManySources)
    ));

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let link = input.join("linked.wav");
        symlink(&audio, &link).unwrap();
        assert!(matches!(
            service.import_sources("account-a", title, vec![source(link)], 1_000),
            Err(MeetingError::InvalidImport(_))
        ));
    }

    assert!(
        service
            .list_meetings("account-a", false, "")
            .unwrap()
            .is_empty()
    );
}

#[test]
fn source_confirmation_is_account_scoped() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let first_audio = temp.path().join("part-1.wav");
    let second_audio = temp.path().join("part-2.wav");
    write_file(&first_audio, b"first");
    write_file(&second_audio, b"second");
    let mut service = MeetingService::open(&root).unwrap();
    let detail = service
        .import_sources(
            "account-a",
            MeetingTitle::new("账户隔离").unwrap(),
            vec![source(first_audio), source(second_audio)],
            1_000,
        )
        .unwrap();
    let imported = &detail.sources[0];
    let assignments = vec![SourceAssignment {
        source_id: imported.source_id.clone(),
        segment_id: Some(SegmentId::generate().unwrap()),
        role: SourceRole::SegmentMaterial,
        media_type: SourceMediaType::Audio,
        sort_order: 0,
    }];

    assert!(matches!(
        service.confirm_sources("account-b", &detail.meeting.meeting_id, assignments, 2_000,),
        Err(MeetingError::NotFound)
    ));
    assert!(
        !service
            .detail("account-a", &detail.meeting.meeting_id)
            .unwrap()
            .meeting
            .sources_confirmed
    );
}

#[test]
fn sources_can_change_before_generation_and_are_rejected_after_freeze() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let first = temp.path().join("first.wav");
    let second = temp.path().join("second.wav");
    let third = temp.path().join("third.wav");
    write_file(&first, b"first");
    write_file(&second, b"second");
    write_file(&third, b"third");
    let mut service = MeetingService::open(&root).unwrap();
    let detail = service
        .import_sources(
            "account-a",
            MeetingTitle::new("来源编辑").unwrap(),
            vec![source(&first)],
            1,
        )
        .unwrap();

    let detail = service
        .add_sources(
            "account-a",
            &detail.meeting.meeting_id,
            vec![source(&second)],
            2,
        )
        .unwrap();
    assert_eq!(detail.sources.len(), 2);
    assert!(!detail.meeting.sources_confirmed);
    assert!(
        !root
            .join("records")
            .join(detail.meeting.meeting_id.as_str())
            .join("meeting-manifest.json")
            .exists()
    );
    let removed = detail
        .sources
        .iter()
        .find(|candidate| candidate.original_name == "second.wav")
        .unwrap()
        .clone();
    let detail = service
        .remove_source(
            "account-a",
            &detail.meeting.meeting_id,
            &removed.source_id,
            3,
        )
        .unwrap();
    assert_eq!(detail.sources.len(), 1);
    assert!(!root.join(removed.relative_path).exists());

    let source_record = detail.sources[0].clone();
    service
        .confirm_sources(
            "account-a",
            &detail.meeting.meeting_id,
            vec![SourceAssignment {
                source_id: source_record.source_id.clone(),
                segment_id: Some(SegmentId::generate().unwrap()),
                role: SourceRole::SegmentMaterial,
                media_type: SourceMediaType::Audio,
                sort_order: 0,
            }],
            4,
        )
        .unwrap();
    service
        .freeze_sources("account-a", &detail.meeting.meeting_id, 5)
        .unwrap();

    assert!(matches!(
        service.add_sources(
            "account-a",
            &detail.meeting.meeting_id,
            vec![source(&third)],
            6,
        ),
        Err(MeetingError::InvalidTransition)
    ));
    assert!(matches!(
        service.remove_source(
            "account-a",
            &detail.meeting.meeting_id,
            &source_record.source_id,
            7,
        ),
        Err(MeetingError::InvalidTransition)
    ));
    assert!(matches!(
        service.confirm_sources(
            "account-a",
            &detail.meeting.meeting_id,
            vec![SourceAssignment {
                source_id: source_record.source_id,
                segment_id: Some(SegmentId::generate().unwrap()),
                role: SourceRole::SegmentMaterial,
                media_type: SourceMediaType::Audio,
                sort_order: 0,
            }],
            8,
        ),
        Err(MeetingError::InvalidTransition)
    ));
}

#[test]
fn source_delete_recovery_restores_a_staged_source_still_in_sqlite() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let input = temp.path().join("recording.wav");
    write_file(&input, b"recording");
    let mut service = MeetingService::open(&root).unwrap();
    let detail = service
        .import_sources(
            "account-a",
            MeetingTitle::new("恢复来源").unwrap(),
            vec![source(input)],
            1,
        )
        .unwrap();
    let record = detail.sources[0].clone();
    let source_root = root
        .join("records")
        .join(detail.meeting.meeting_id.as_str())
        .join("sources")
        .join(record.source_id.as_str());
    let staged = root
        .join(".delete")
        .join("sources")
        .join(detail.meeting.meeting_id.as_str())
        .join(record.source_id.as_str());
    fs::create_dir_all(staged.parent().unwrap()).unwrap();
    fs::rename(&source_root, &staged).unwrap();
    drop(service);

    let service = MeetingService::open(&root).unwrap();
    service.recover_source_files().unwrap();

    assert!(source_root.is_dir());
    assert!(!staged.exists());
    assert!(
        service
            .source_path("account-a", &detail.meeting.meeting_id, &record.source_id,)
            .is_ok()
    );
}

#[test]
fn source_delete_recovery_cleans_staging_after_sqlite_delete() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let input = temp.path().join("recording.wav");
    write_file(&input, b"recording");
    let mut service = MeetingService::open(&root).unwrap();
    let detail = service
        .import_sources(
            "account-a",
            MeetingTitle::new("清理来源").unwrap(),
            vec![source(input)],
            1,
        )
        .unwrap();
    let record = detail.sources[0].clone();
    drop(service);
    let mut store = MeetingStore::open(&root).unwrap();
    store
        .remove_source(&detail.meeting.meeting_id, &record.source_id, 2)
        .unwrap();
    drop(store);
    let source_root = root
        .join("records")
        .join(detail.meeting.meeting_id.as_str())
        .join("sources")
        .join(record.source_id.as_str());
    let staged = root
        .join(".delete")
        .join("sources")
        .join(detail.meeting.meeting_id.as_str())
        .join(record.source_id.as_str());
    fs::create_dir_all(staged.parent().unwrap()).unwrap();
    fs::rename(source_root, &staged).unwrap();

    MeetingService::open(&root)
        .unwrap()
        .recover_source_files()
        .unwrap();

    assert!(!staged.exists());
}

#[test]
fn source_delete_recovery_leaves_untrusted_staging_untouched() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let staged = root
        .join(".delete")
        .join("sources")
        .join("11111111111111111111111111111111")
        .join("22222222222222222222222222222222");
    fs::create_dir_all(&staged).unwrap();
    write_file(&staged.join("source-manifest.json"), b"not-json");

    MeetingService::open(&root)
        .unwrap()
        .recover_source_files()
        .unwrap();

    assert!(staged.is_dir());
}

#[test]
fn source_delete_sqlite_failure_restores_the_staged_directory() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let input = temp.path().join("recording.wav");
    write_file(&input, b"recording");
    let mut service = MeetingService::open(&root).unwrap();
    let detail = service
        .import_sources(
            "account-a",
            MeetingTitle::new("删除回滚").unwrap(),
            vec![source(input)],
            1,
        )
        .unwrap();
    let record = detail.sources[0].clone();
    let source_root = root
        .join(&record.relative_path)
        .parent()
        .unwrap()
        .to_path_buf();
    let staged = root
        .join(".delete")
        .join("sources")
        .join(detail.meeting.meeting_id.as_str())
        .join(record.source_id.as_str());
    let connection = rusqlite::Connection::open(root.join("meeting-v1.sqlite3")).unwrap();
    connection
        .execute_batch(
            "CREATE TRIGGER fail_source_delete BEFORE DELETE ON sources
             BEGIN SELECT RAISE(ABORT, 'injected'); END;",
        )
        .unwrap();

    assert!(
        service
            .remove_source(
                "account-a",
                &detail.meeting.meeting_id,
                &record.source_id,
                2,
            )
            .is_err()
    );
    assert!(source_root.is_dir());
    assert!(!staged.exists());
    assert!(
        service
            .detail("account-a", &detail.meeting.meeting_id)
            .unwrap()
            .sources
            .iter()
            .any(|source| source.source_id == record.source_id)
    );
}

#[cfg(unix)]
#[test]
fn remove_source_rejects_a_symlink_without_deleting_the_sqlite_record() {
    use std::os::unix::fs::symlink;

    let temp = TempDir::new().unwrap();
    let root = temp.path().join("meetings");
    let input = temp.path().join("recording.wav");
    write_file(&input, b"recording");
    let mut service = MeetingService::open(&root).unwrap();
    let detail = service
        .import_sources(
            "account-a",
            MeetingTitle::new("不可信来源").unwrap(),
            vec![source(input)],
            1,
        )
        .unwrap();
    let record = detail.sources[0].clone();
    let source_root = root
        .join("records")
        .join(detail.meeting.meeting_id.as_str())
        .join("sources")
        .join(record.source_id.as_str());
    let backup = temp.path().join("source-backup");
    fs::rename(&source_root, &backup).unwrap();
    symlink(temp.path(), &source_root).unwrap();

    assert!(
        service
            .remove_source(
                "account-a",
                &detail.meeting.meeting_id,
                &record.source_id,
                2,
            )
            .is_err()
    );
    assert!(
        service
            .detail("account-a", &detail.meeting.meeting_id)
            .unwrap()
            .sources
            .iter()
            .any(|source| source.source_id == record.source_id)
    );
}

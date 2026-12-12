use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

use catalyst_core_service::LocalBackendMeetingPort;
use catalyst_local_api::MeetingPort;
use catalyst_meeting::{
    CandidateMinute, CandidateTranscript, ImportSource, JobGoal, JobId, JobKind, JobStage,
    JobTurnPurpose, MeetingService, MeetingTitle, MinuteKind, SegmentId, SourceAssignment,
    SourceMediaType, SourceRole,
};
use tempfile::TempDir;
use zip::write::SimpleFileOptions;

struct IntegrityFixture {
    _temp: TempDir,
    root: PathBuf,
    meeting_id: catalyst_meeting::MeetingId,
    recording_paths: Vec<PathBuf>,
    transcript_path: PathBuf,
    minute_path: PathBuf,
}

impl IntegrityFixture {
    fn with_all_files() -> Self {
        let temp = TempDir::new().unwrap();
        let root = temp.path().join("meetings");
        let microphone = temp.path().join("microphone.wav");
        let system = temp.path().join("system.wav");
        fs::write(&microphone, b"microphone recording").unwrap();
        fs::write(&system, b"system recording").unwrap();
        let mut service = MeetingService::open(&root).unwrap();
        let detail = service
            .import_sources(
                "account-1",
                MeetingTitle::new("文件完整性").unwrap(),
                vec![
                    ImportSource {
                        path: microphone,
                        original_name: Some("microphone.wav".to_owned()),
                    },
                    ImportSource {
                        path: system,
                        original_name: Some("system.wav".to_owned()),
                    },
                ],
                1,
            )
            .unwrap();
        let segment_id = SegmentId::generate().unwrap();
        service
            .confirm_sources(
                "account-1",
                &detail.meeting.meeting_id,
                detail
                    .sources
                    .iter()
                    .map(|source| SourceAssignment {
                        source_id: source.source_id.clone(),
                        segment_id: Some(segment_id.clone()),
                        role: SourceRole::SegmentMaterial,
                        media_type: SourceMediaType::Audio,
                        sort_order: 0,
                    })
                    .collect(),
                2,
            )
            .unwrap();
        let workspace = temp.path().join("workspace");
        let job_workspace = workspace.join("meeting-runs/file-integrity");
        fs::create_dir_all(&job_workspace).unwrap();
        service
            .bind_thread(
                "account-1",
                &detail.meeting.meeting_id,
                "thread-file-integrity",
                workspace.to_str().unwrap(),
                3,
            )
            .unwrap();
        let job = service
            .begin_job_with_id(
                JobId::generate().unwrap(),
                &detail.meeting.meeting_id,
                JobKind::InitialMinutes,
                JobStage::HighQualityTranscript,
                JobGoal::new(
                    vec![MinuteKind::Detailed],
                    "",
                    "gpt-5.4",
                    "high",
                    "meeting-runs/file-integrity",
                    None,
                )
                .unwrap(),
                4,
            )
            .unwrap();
        service
            .record_turn(
                &job.job_id,
                "turn-transcript",
                JobTurnPurpose::TranscriptReconciliation,
                0,
            )
            .unwrap();
        let markdown = job_workspace.join("transcript.md");
        let structured = job_workspace.join("transcript.json");
        fs::write(&markdown, "# 高质量逐字稿\n\n会议内容").unwrap();
        fs::write(
            &structured,
            serde_json::to_vec(&serde_json::json!({
                "segments": [{"startMs": 0, "endMs": 1000, "text": "会议内容"}]
            }))
            .unwrap(),
        )
        .unwrap();
        service
            .publish_transcript(
                &job.job_id,
                CandidateTranscript {
                    markdown_path: markdown,
                    json_path: structured,
                    turn_id: Some("turn-transcript".to_owned()),
                },
                5,
            )
            .unwrap();
        service
            .update_job_stage(&job.job_id, JobStage::Minutes, 6)
            .unwrap();
        service
            .record_turn(&job.job_id, "turn-minutes", JobTurnPurpose::Minutes, 1)
            .unwrap();
        let minute = job_workspace.join("detailed.docx");
        write_docx(&minute, "详细纪要");
        let version = service
            .publish_minutes(
                &job.job_id,
                vec![CandidateMinute {
                    minute_kind: MinuteKind::Detailed,
                    path: minute,
                    turn_id: "turn-minutes".to_owned(),
                    parent_version_id: None,
                }],
                7,
            )
            .unwrap()
            .remove(0);
        let persisted = service
            .detail("account-1", &detail.meeting.meeting_id)
            .unwrap();
        let transcript_path = root.join(
            &persisted
                .transcript
                .as_ref()
                .unwrap()
                .markdown_relative_path,
        );
        let recording_paths = persisted
            .sources
            .iter()
            .map(|source| root.join(&source.relative_path))
            .collect();
        let minute_path = root.join(version.relative_path);
        drop(service);
        Self {
            _temp: temp,
            root,
            meeting_id: detail.meeting.meeting_id,
            recording_paths,
            transcript_path,
            minute_path,
        }
    }

    async fn detail(&self) -> catalyst_local_api::MeetingDetailResource {
        LocalBackendMeetingPort::open_optional(&self.root, None)
            .unwrap()
            .detail("account-1".to_owned(), self.meeting_id.as_str().to_owned())
            .await
            .unwrap()
    }
}

#[tokio::test]
async fn corrupt_minute_does_not_hide_valid_transcript_and_recordings() {
    let fixture = IntegrityFixture::with_all_files();
    fs::write(&fixture.minute_path, b"corrupt minute").unwrap();

    let detail = fixture.detail().await;

    let transcript = detail.transcript.unwrap();
    assert!(transcript.preview_path.is_some());
    assert!(transcript.export_path.is_some());
    assert!(
        detail
            .recordings
            .iter()
            .all(|recording| recording.export_path.is_some())
    );
    assert_eq!(detail.minute_versions.len(), 1);
    assert!(detail.minute_versions[0].preview_path.is_none());
    assert!(detail.minute_versions[0].export_path.is_none());
}

#[tokio::test]
async fn corrupt_transcript_does_not_hide_valid_recordings_and_minute() {
    let fixture = IntegrityFixture::with_all_files();
    fs::write(&fixture.transcript_path, b"corrupt transcript").unwrap();

    let detail = fixture.detail().await;

    let transcript = detail.transcript.unwrap();
    assert!(transcript.preview_path.is_none());
    assert!(transcript.export_path.is_none());
    assert!(
        detail
            .recordings
            .iter()
            .all(|recording| recording.export_path.is_some())
    );
    assert!(detail.minute_versions[0].export_path.is_some());
}

#[tokio::test]
async fn corrupt_recording_only_marks_that_recording_unavailable() {
    let fixture = IntegrityFixture::with_all_files();
    fs::write(&fixture.recording_paths[0], b"corrupt recording").unwrap();

    let detail = fixture.detail().await;

    assert!(detail.recordings[0].export_path.is_none());
    assert!(detail.recordings[1].export_path.is_some());
    assert!(detail.transcript.unwrap().export_path.is_some());
    assert!(detail.minute_versions[0].export_path.is_some());
}

fn write_docx(path: &Path, body: &str) {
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

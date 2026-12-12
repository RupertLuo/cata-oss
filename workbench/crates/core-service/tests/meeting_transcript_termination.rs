use std::sync::Arc;

use catalyst_core_service::{
    ConversationWorkspaceStore, MeetingJobSupervisor, StartInitialMeetingJob,
};
use catalyst_meeting::{
    ImportSource, JobId, JobState, MeetingId, MeetingService, MeetingTitle, MinuteKind, SegmentId,
    SourceAssignment, SourceMediaType, SourceRole,
};
use tempfile::TempDir;
use tokio::sync::Mutex;

#[allow(dead_code)]
#[path = "support/meeting_stop.rs"]
mod meeting_stop;
#[allow(dead_code)]
#[path = "support/mod.rs"]
mod support;

use meeting_stop::ControlledConversation;
use support::CompletedAudioTranscription;

#[tokio::test]
async fn stop_registered_before_audio_work_starts_does_not_start_any_source() {
    let fixture = audio_fixture().await;

    let stopped = fixture
        .supervisor
        .stop_job("account-1", &fixture.meeting_id, &fixture.job_id)
        .await
        .unwrap();

    assert_eq!(stopped.state, JobState::Interrupted);
    assert_eq!(stopped.error_code.as_deref(), Some("user_stopped"));
    assert_eq!(fixture.transcription.start_count(), 0);
}

#[tokio::test]
async fn abandon_registered_before_audio_work_starts_does_not_start_any_source() {
    let fixture = audio_fixture().await;

    let abandoned = fixture
        .supervisor
        .abandon_job("account-1", &fixture.meeting_id, &fixture.job_id)
        .await
        .unwrap();

    assert_eq!(abandoned.state, JobState::Failed);
    assert_eq!(abandoned.error_code.as_deref(), Some("user_abandoned"));
    assert_eq!(fixture.transcription.start_count(), 0);
}

struct AudioFixture {
    _temp: TempDir,
    meeting_id: MeetingId,
    job_id: JobId,
    supervisor: MeetingJobSupervisor,
    transcription: Arc<CompletedAudioTranscription>,
}

async fn audio_fixture() -> AudioFixture {
    let temp = TempDir::new().unwrap();
    let first = temp.path().join("first.wav");
    let second = temp.path().join("second.wav");
    std::fs::write(&first, "first").unwrap();
    std::fs::write(&second, "second").unwrap();
    let mut service = MeetingService::open(temp.path().join("meetings")).unwrap();
    let detail = service
        .import_sources(
            "account-1",
            MeetingTitle::new("录音会议").unwrap(),
            vec![
                ImportSource {
                    path: first,
                    original_name: None,
                },
                ImportSource {
                    path: second,
                    original_name: None,
                },
            ],
            10,
        )
        .unwrap();
    service
        .confirm_sources(
            "account-1",
            &detail.meeting.meeting_id,
            detail
                .sources
                .iter()
                .enumerate()
                .map(|(sort_order, source)| SourceAssignment {
                    source_id: source.source_id.clone(),
                    segment_id: Some(SegmentId::generate().unwrap()),
                    role: SourceRole::SegmentMaterial,
                    media_type: SourceMediaType::Audio,
                    sort_order: u32::try_from(sort_order).unwrap(),
                })
                .collect(),
            11,
        )
        .unwrap();
    let meeting_id = detail.meeting.meeting_id;
    let service = Arc::new(Mutex::new(service));
    let transcription = Arc::new(CompletedAudioTranscription::default());
    let supervisor = MeetingJobSupervisor::new_with_transcription(
        service,
        ConversationWorkspaceStore::new(temp.path().join("workspaces")),
        Arc::new(ControlledConversation::default()),
        Some(transcription.clone()),
        None,
    );
    let job = supervisor
        .start_initial(
            "account-1",
            StartInitialMeetingJob {
                meeting_id: meeting_id.clone(),
                outputs: vec![MinuteKind::Detailed],
                prompt: "生成会议纪要".to_owned(),
                model_id: "gpt-5.4".to_owned(),
                reasoning_effort: "high".to_owned(),
            },
        )
        .await
        .unwrap();
    AudioFixture {
        _temp: temp,
        meeting_id,
        job_id: job.job_id,
        supervisor,
        transcription,
    }
}

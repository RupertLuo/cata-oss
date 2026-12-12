use catalyst_meeting::{
    GenerationSelection, JobKind, JobStage, JobState, MeetingId, MeetingKind, MeetingLifecycle,
    MeetingTitle, MinuteKind, SourceId, SourceMediaType, SourceRole,
};

#[test]
fn generation_selection_requires_at_least_one_output() {
    assert!(GenerationSelection::new(false, false, false).is_err());
    assert_eq!(
        GenerationSelection::new(true, true, false).unwrap().kinds(),
        &[MinuteKind::Detailed, MinuteKind::Brief]
    );
}

#[test]
fn ids_are_distinct_and_path_safe() {
    let meeting = MeetingId::generate().unwrap();
    let source = SourceId::generate().unwrap();
    assert_ne!(meeting.as_str(), source.as_str());
    assert_eq!(meeting.as_str().len(), 32);
    assert!(
        meeting
            .as_str()
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    );
    assert!(MeetingId::parse(meeting.as_str()).is_ok());
    assert!(MeetingId::parse("../unsafe").is_err());
}

#[test]
fn title_is_trimmed_and_bounded() {
    assert_eq!(
        MeetingTitle::new("  产品周会  ").unwrap().as_str(),
        "产品周会"
    );
    assert!(MeetingTitle::new(" ").is_err());
    assert!(MeetingTitle::new("x".repeat(257)).is_err());
}

#[test]
fn closed_enums_use_the_wire_contract() {
    let values = [
        serde_json::to_value(MeetingKind::OfflineLive).unwrap(),
        serde_json::to_value(MeetingLifecycle::Trashed).unwrap(),
        serde_json::to_value(SourceRole::SegmentMaterial).unwrap(),
        serde_json::to_value(SourceRole::LiveDraftTranscript).unwrap(),
        serde_json::to_value(SourceMediaType::Document).unwrap(),
        serde_json::to_value(JobKind::AiEdit).unwrap(),
        serde_json::to_value(JobStage::HighQualityTranscript).unwrap(),
        serde_json::to_value(JobState::WaitingForUser).unwrap(),
    ];

    assert_eq!(
        values,
        [
            "offlineLive",
            "trashed",
            "segmentMaterial",
            "liveDraftTranscript",
            "document",
            "aiEdit",
            "highQualityTranscript",
            "waitingForUser",
        ]
        .map(serde_json::Value::from)
    );
}

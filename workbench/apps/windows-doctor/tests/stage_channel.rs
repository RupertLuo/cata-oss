use std::collections::BTreeMap;

use catalyst_doctor_engine::{ComponentId, StageWireFrame, StartupStage, StartupStageEvent};
use catalyst_windows_doctor::{StageChannelServer, StageFrameError, StageFrameValidator};

const CREDENTIAL: &str = "0123456789abcdef0123456789abcdef";
const SESSION_ID: &str = "01JTESTSESSION00000000000000";

#[test]
fn authenticated_frame_returns_only_the_validated_event() {
    let validator = StageFrameValidator::new(CREDENTIAL, SESSION_ID).unwrap();
    let frame = serde_json::to_vec(&wire_frame(CREDENTIAL)).unwrap();

    let event = validator.validate_json(&frame).unwrap();

    assert_eq!(event.stage, StartupStage::ElectronReady);
    assert_eq!(event.startup_session_id, SESSION_ID);
    assert!(!serde_json::to_string(&event).unwrap().contains(CREDENTIAL));
}

#[test]
fn wrong_credential_and_oversized_frames_are_rejected() {
    let validator = StageFrameValidator::new(CREDENTIAL, SESSION_ID).unwrap();
    let wrong = serde_json::to_vec(&wire_frame("fedcba9876543210fedcba9876543210")).unwrap();

    assert!(matches!(
        validator.validate_json(&wrong),
        Err(StageFrameError::AuthenticationFailed)
    ));
    assert!(matches!(
        validator.validate_json(&vec![b'x'; 8_193]),
        Err(StageFrameError::FrameTooLarge)
    ));
}

#[test]
fn channel_server_returns_only_the_authenticated_event_without_a_second_store() {
    let mut server = StageChannelServer::create(CREDENTIAL, SESSION_ID).unwrap();
    let encoded = serde_json::to_vec(&wire_frame(CREDENTIAL)).unwrap();

    let event = server.accept_frame(&encoded).unwrap();

    assert_eq!(event.stage, StartupStage::ElectronReady);
}

#[test]
fn channel_server_rejects_replayed_or_regressing_process_sequences() {
    let mut server = StageChannelServer::create(CREDENTIAL, SESSION_ID).unwrap();
    let encoded = serde_json::to_vec(&wire_frame(CREDENTIAL)).unwrap();

    server.accept_frame(&encoded).unwrap();
    assert!(matches!(
        server.accept_frame(&encoded),
        Err(StageFrameError::InvalidSequence)
    ));
}

fn wire_frame(credential: &str) -> StageWireFrame {
    StageWireFrame {
        credential: credential.into(),
        event: StartupStageEvent {
            schema_version: 1,
            startup_session_id: SESSION_ID.into(),
            process_instance_id: "electron-42".into(),
            sequence: 1,
            monotonic_ms: 10,
            stage: StartupStage::ElectronReady,
            component: ComponentId::ElectronShell,
            facts: BTreeMap::from([("pid".into(), "42".into())]),
        },
    }
}

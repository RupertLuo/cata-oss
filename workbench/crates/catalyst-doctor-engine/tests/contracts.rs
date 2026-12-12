use std::collections::BTreeMap;

use catalyst_doctor_engine::{
    ComponentId, FailureEvent, FailureSeverity, HealthStatus, MAX_STAGE_ACK_BYTES,
    StartupAckStatus, StartupStage, StartupStageAck, StartupStageEvent,
};

#[test]
fn startup_terminal_ack_is_small_and_bound_to_the_accepted_event() {
    let ack = StartupStageAck {
        schema_version: 1,
        startup_session_id: "01JTESTSESSION00000000000000".into(),
        process_instance_id: "electron-42".into(),
        sequence: 3,
        stage: StartupStage::StartupCompleted,
        status: StartupAckStatus::Accepted,
    };

    ack.validate().unwrap();
    let encoded = serde_json::to_vec(&ack).unwrap();
    assert!(encoded.len() < MAX_STAGE_ACK_BYTES);
    let json = serde_json::to_value(&ack).unwrap();
    assert_eq!(json["startupSessionId"], "01JTESTSESSION00000000000000");
    assert_eq!(json["processInstanceId"], "electron-42");
    assert_eq!(json["sequence"], 3);
    assert_eq!(json["stage"], "startupCompleted");
    assert_eq!(json["status"], "accepted");
}

#[test]
fn startup_terminal_ack_rejects_a_nonterminal_stage() {
    let ack = StartupStageAck {
        schema_version: 1,
        startup_session_id: "01JTESTSESSION00000000000000".into(),
        process_instance_id: "electron-42".into(),
        sequence: 3,
        stage: StartupStage::RendererReady,
        status: StartupAckStatus::Accepted,
    };

    assert!(ack.validate().is_err());
}

#[test]
fn startup_event_round_trips_with_stable_camel_case_fields() {
    let event = StartupStageEvent {
        schema_version: 1,
        startup_session_id: "01JTESTSESSION00000000000000".into(),
        process_instance_id: "electron-42".into(),
        sequence: 3,
        monotonic_ms: 125,
        stage: StartupStage::ElectronReady,
        component: ComponentId::ElectronShell,
        facts: BTreeMap::from([("pid".into(), "42".into())]),
    };

    event.validate().unwrap();
    let json = serde_json::to_value(&event).unwrap();
    assert_eq!(json["startupSessionId"], "01JTESTSESSION00000000000000");
    assert_eq!(json["stage"], "electronReady");
    assert_eq!(json["component"], "electron-shell");
    assert!(json.get("credential").is_none());
}

#[test]
fn failure_event_rejects_unbounded_or_unknown_fact_keys() {
    let mut event = FailureEvent::new(
        "incident-1",
        "CAT-CORE-SPAWN-FAILED",
        ComponentId::LocalBackend,
        "coreSpawn",
        FailureSeverity::Blocking,
        HealthStatus::Failed,
        "2026-08-07T08:00:00Z",
    );
    event.facts.insert("reason".into(), "launch-failed".into());
    event.validate().unwrap();
    event.facts.insert("rawCommandLine".into(), "secret".into());

    assert!(event.validate().is_err());
}

#[test]
fn component_names_are_canonical_and_legacy_values_remain_readable() {
    assert_eq!(
        serde_json::to_string(&ComponentId::LocalBackend).unwrap(),
        r#""local-backend""#,
    );
    assert_eq!(
        serde_json::from_str::<ComponentId>(r#""core""#).unwrap(),
        ComponentId::LocalBackend,
    );
    assert_eq!(
        serde_json::to_string(&ComponentId::AgentRuntime).unwrap(),
        r#""agent-runtime""#,
    );
    assert_eq!(
        serde_json::from_str::<ComponentId>(r#""app-server""#).unwrap(),
        ComponentId::AgentRuntime,
    );
}

#[test]
fn local_backend_stage_keeps_the_released_wire_spelling() {
    assert_eq!(
        serde_json::to_string(&StartupStage::LocalBackendTransportReady).unwrap(),
        r#""coreTransportReady""#,
    );
}

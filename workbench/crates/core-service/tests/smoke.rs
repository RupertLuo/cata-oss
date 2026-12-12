use catalyst_core_service::ConversationSmokeReport;

#[test]
fn smoke_report_is_redacted_and_stable() {
    let report = ConversationSmokeReport::completed("thread-1", "turn-1", true, true, true, true);
    let value = serde_json::to_value(&report).unwrap();
    assert_eq!(
        value,
        serde_json::json!({
            "status": "completed",
            "threadId": "thread-1",
            "turnId": "turn-1",
            "expectedSkillVisible": true,
            "expectedSkillSelected": true,
            "agentConfirmed": true,
            "reasoningObserved": true
        })
    );
    let debug = format!("{report:?}");
    for forbidden in [
        "sentinel@example.test",
        "sentinel-token",
        "sentinel-credential",
        "sentinel-private-skill-body",
        "compatibility prompt",
        "model output",
    ] {
        assert!(!debug.contains(forbidden));
    }
}

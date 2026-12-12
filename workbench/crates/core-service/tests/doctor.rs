use catalyst_core_service::DoctorReport;
use catalyst_protocol::{AccountAccessState, AccountStatusResponse, ProtocolIdentity};

#[test]
fn diagnostic_report_contains_only_redacted_account_state() {
    let report = DoctorReport::ready(AccountStatusResponse {
        authenticated: true,
        code: None,
        user: None,
        device_id: None,
        access: Some(AccountAccessState::Active),
        capabilities: Vec::new(),
    });
    let value = serde_json::to_value(report).unwrap();
    let protocol_version = ProtocolIdentity::pinned().private_protocol_version;
    assert_eq!(
        value,
        serde_json::json!({
            "status": "ready",
            "protocolVersion": protocol_version,
            "account": {"authenticated": true, "access": "active"}
        })
    );
}

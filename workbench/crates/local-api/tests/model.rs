use catalyst_local_api::{
    AccountSnapshot, BootstrapSnapshot, ProductSnapshot, ProductState, RuntimeSnapshot,
};

#[test]
fn bootstrap_contract_contains_no_capability_token() {
    let value =
        serde_json::to_value(BootstrapSnapshot::new("service-1", ProductState::Ready, 36)).unwrap();
    assert_eq!(
        value,
        serde_json::json!({
            "apiVersion": "v1",
            "serviceInstanceId": "service-1",
            "state": "ready",
            "privateProtocolVersion": 36
        })
    );
    assert!(value.get("token").is_none());
}

#[test]
fn product_snapshot_is_stable_and_redacted() {
    let snapshot = ProductSnapshot::new(
        7,
        ProductState::Ready,
        AccountSnapshot::active(),
        RuntimeSnapshot::ready(36),
    );
    assert_eq!(snapshot.revision(), 7);
    let json = serde_json::to_string(&snapshot).unwrap();
    assert!(json.contains("\"access\":\"active\""));
    assert!(!json.contains("bearer"));
    assert!(!json.contains("credential"));
}

#[test]
fn root_states_and_account_gates_have_fixed_wire_values() {
    let states = [
        ProductState::Starting,
        ProductState::SignedOut,
        ProductState::InviteRequired,
        ProductState::Expired,
        ProductState::Revoked,
        ProductState::Switching,
        ProductState::Ready,
        ProductState::Degraded,
        ProductState::Fatal,
    ];
    assert_eq!(
        serde_json::to_value(states).unwrap(),
        serde_json::json!([
            "starting",
            "signedOut",
            "inviteRequired",
            "expired",
            "revoked",
            "switching",
            "ready",
            "degraded",
            "fatal"
        ])
    );
    assert_eq!(
        serde_json::to_value(AccountSnapshot::signed_out()).unwrap(),
        serde_json::json!({
            "authenticated": false,
            "access": "signedOut",
            "accountEpoch": 0,
            "authoritySource": "live",
            "capabilities": []
        })
    );
    assert_eq!(
        serde_json::to_value(AccountSnapshot::invite_required()).unwrap(),
        serde_json::json!({
            "authenticated": true,
            "access": "inviteRequired",
            "accountEpoch": 0,
            "authoritySource": "live",
            "capabilities": []
        })
    );
    assert_eq!(
        serde_json::to_value(AccountSnapshot::expired("account-a")).unwrap()["access"],
        "expired"
    );
    assert_eq!(
        serde_json::to_value(AccountSnapshot::revoked("account-a")).unwrap()["access"],
        "revoked"
    );
}

#[test]
fn account_update_advances_revision_without_rebuilding_runtime_metadata() {
    let initial = ProductSnapshot::new(
        1,
        ProductState::SignedOut,
        AccountSnapshot::signed_out(),
        RuntimeSnapshot::ready(36),
    );
    let updated = initial.with_account(2, ProductState::Ready, AccountSnapshot::active());
    let value = serde_json::to_value(updated).unwrap();
    assert_eq!(value["revision"], 2);
    assert_eq!(value["state"], "ready");
    assert_eq!(value["runtime"]["privateProtocolVersion"], 36);
}

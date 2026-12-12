use catalyst_core_service::map_account_snapshot;
use catalyst_local_api::{AccountAuthoritySource, ProductState};
use catalyst_protocol::{
    AccountAccessState, AccountRoleSnapshot, AccountStatusResponse, AccountUserSnapshot,
};

#[test]
fn active_account_maps_to_ready_without_secrets() {
    let status = AccountStatusResponse {
        authenticated: true,
        code: None,
        user: None,
        device_id: None,
        access: Some(AccountAccessState::Active),
        capabilities: Vec::new(),
    };
    let (state, account) = map_account_snapshot(status, 7, AccountAuthoritySource::Live);
    assert_eq!(state, ProductState::Ready);
    let json = serde_json::to_string(&account).unwrap();
    assert_eq!(
        json,
        r#"{"authenticated":true,"access":"active","accountEpoch":7,"authoritySource":"live","capabilities":[]}"#
    );
}

#[test]
fn inactive_states_map_to_the_root_gate() {
    let signed_out = AccountStatusResponse {
        authenticated: false,
        code: None,
        user: None,
        device_id: None,
        access: None,
        capabilities: Vec::new(),
    };
    assert_eq!(
        map_account_snapshot(signed_out, 1, AccountAuthoritySource::Live).0,
        ProductState::SignedOut
    );
    let invite = AccountStatusResponse {
        authenticated: true,
        code: None,
        user: None,
        device_id: None,
        access: Some(AccountAccessState::InviteRequired),
        capabilities: Vec::new(),
    };
    assert_eq!(
        map_account_snapshot(invite, 2, AccountAuthoritySource::Live).0,
        ProductState::InviteRequired
    );
}

#[test]
fn active_initial_snapshot_keeps_public_user_metadata() {
    let status = AccountStatusResponse {
        authenticated: true,
        code: None,
        user: Some(AccountUserSnapshot {
            id: "user-1".to_string(),
            email: "user@example.com".to_string(),
            name: "User".to_string(),
            role: AccountRoleSnapshot::Developer,
        }),
        device_id: Some("device-secret".to_string()),
        access: Some(AccountAccessState::Active),
        capabilities: vec!["privateSkills".to_string()],
    };
    let (_, account) = map_account_snapshot(status, 3, AccountAuthoritySource::Live);
    let value = serde_json::to_value(account).unwrap();
    assert_eq!(value["user"]["email"], "user@example.com");
    assert_eq!(value["capabilities"][0], "privateSkills");
    assert!(value.get("deviceId").is_none());
}

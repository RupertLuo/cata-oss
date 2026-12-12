use std::sync::Arc;

use catalyst_auth_client::NativeSessionV2;
use catalyst_auth_client::ProductSession;
use catalyst_auth_client::ProductSessionStore;
use catalyst_auth_protocol::AuthAuthority;
use chrono::TimeZone;
use codex_keyring_store::KeyringStore;
use codex_keyring_store::tests::MockKeyringStore;
use secrecy::ExposeSecret;
use secrecy::SecretString;

#[test]
fn keychain_session_round_trips_and_deletes_as_one_record() {
    let keyring = Arc::new(MockKeyringStore::default());
    let store = ProductSessionStore::new(keyring.clone());
    let session = fixture();

    store.save(&session).unwrap();
    let loaded = store.load().unwrap().unwrap();
    assert_eq!(
        loaded.session_token().expose_secret(),
        "TOKEN-SECRET-MARKER"
    );
    assert_eq!(
        loaded.device_private_key().expose_secret(),
        "DEVICE-PRIVATE-SECRET-MARKER"
    );
    assert_eq!(loaded.device_id(), "device-1");
    assert_eq!(loaded.user_id(), "user-1");
    assert!(store.delete().unwrap());
    assert!(store.load().unwrap().is_none());
}

#[test]
fn malformed_and_unknown_versions_are_rejected_without_secret_echo() {
    let keyring = Arc::new(MockKeyringStore::default());
    let store = ProductSessionStore::new(keyring.clone());
    for raw in [
        "not-json-KEYCHAIN-SECRET-MARKER",
        r#"{"version":99,"session_token":"KEYCHAIN-SECRET-MARKER","device_id":"d","device_private_key":"p","device_public_key":"q","user_id":"u"}"#,
    ] {
        keyring.save("Catalyst", "product-session", raw).unwrap();
        let error = store.load().unwrap_err();
        let rendered = format!("{error:?} {error}");
        assert!(!rendered.contains("KEYCHAIN-SECRET-MARKER"));
    }
}

#[test]
fn product_session_debug_redacts_token_and_private_key() {
    let rendered = format!("{:?}", fixture());
    assert!(!rendered.contains("TOKEN-SECRET-MARKER"));
    assert!(!rendered.contains("DEVICE-PRIVATE-SECRET-MARKER"));
    assert!(rendered.matches("[REDACTED]").count() >= 2);
}

#[test]
fn debug_file_session_is_isolated_and_survives_store_recreation() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("product-session.json");
    let first = ProductSessionStore::new_test_file(path.clone());

    first.save(&fixture()).unwrap();
    let second = ProductSessionStore::new_test_file(path);
    assert_eq!(
        second
            .load()
            .unwrap()
            .unwrap()
            .session_token()
            .expose_secret(),
        "TOKEN-SECRET-MARKER"
    );
    assert!(second.delete().unwrap());
    assert!(second.load().unwrap().is_none());
}

#[test]
fn v1_loads_as_legacy_and_v2_round_trips_without_secrets_in_debug() {
    let keyring = Arc::new(MockKeyringStore::default());
    let store = ProductSessionStore::new(keyring.clone());
    keyring
        .save(
            "Catalyst",
            "product-session",
            r#"{"version":1,"session_token":"LEGACY-SECRET-MARKER","device_id":"device-1","device_private_key":"PRIVATE-SECRET-MARKER","device_public_key":"device-public","user_id":"user-1"}"#,
        )
        .unwrap();
    assert_eq!(
        store.load().unwrap().unwrap().authority(),
        AuthAuthority::Legacy
    );

    let v2 = NativeSessionV2 {
        authority: AuthAuthority::BetterAuth,
        session_token: SecretString::from("BETTER-SESSION-SECRET-MARKER"),
        access_token: SecretString::from("ACCESS-TOKEN-SECRET-MARKER"),
        access_token_expires_at: chrono::Utc.timestamp_opt(1_800_000_000, 0).unwrap(),
        catalyst_user_id: "CATALYST-USER-ID-PII-MARKER".to_string(),
    };
    store
        .save(&ProductSession::from_native_session_v2(v2).unwrap())
        .unwrap();
    let loaded = store.load().unwrap().unwrap();
    assert_eq!(loaded.authority(), AuthAuthority::BetterAuth);
    let better = loaded.better_auth_session().unwrap();
    assert_eq!(better.catalyst_user_id, "CATALYST-USER-ID-PII-MARKER");
    assert_eq!(
        better.access_token.expose_secret(),
        "ACCESS-TOKEN-SECRET-MARKER"
    );

    let rendered = format!("{loaded:?} {better:?}");
    for sensitive in [
        "BETTER-SESSION-SECRET-MARKER",
        "ACCESS-TOKEN-SECRET-MARKER",
        "CATALYST-USER-ID-PII-MARKER",
    ] {
        assert!(!rendered.contains(sensitive));
    }
}

#[test]
fn v2_session_rejects_legacy_authority() {
    let mut invalid = valid_v2_session();
    invalid.authority = AuthAuthority::Legacy;
    assert!(ProductSession::from_native_session_v2(invalid).is_err());
}

#[test]
fn v2_session_rejects_empty_session_token() {
    let mut invalid = valid_v2_session();
    invalid.session_token = SecretString::from("");
    assert!(ProductSession::from_native_session_v2(invalid).is_err());
}

#[test]
fn v2_session_rejects_empty_access_token() {
    let mut invalid = valid_v2_session();
    invalid.access_token = SecretString::from("");
    assert!(ProductSession::from_native_session_v2(invalid).is_err());
}

#[test]
fn v2_session_rejects_empty_catalyst_user_id() {
    let mut invalid = valid_v2_session();
    invalid.catalyst_user_id.clear();
    assert!(ProductSession::from_native_session_v2(invalid).is_err());
}

fn valid_v2_session() -> NativeSessionV2 {
    NativeSessionV2 {
        authority: AuthAuthority::BetterAuth,
        session_token: SecretString::from("BETTER-SESSION-SECRET-MARKER"),
        access_token: SecretString::from("ACCESS-TOKEN-SECRET-MARKER"),
        access_token_expires_at: chrono::Utc.timestamp_opt(1_800_000_000, 0).unwrap(),
        catalyst_user_id: "better-user".to_string(),
    }
}

fn fixture() -> ProductSession {
    ProductSession::new(
        SecretString::from("TOKEN-SECRET-MARKER"),
        "device-1",
        SecretString::from("DEVICE-PRIVATE-SECRET-MARKER"),
        "device-public",
        "user-1",
    )
    .unwrap()
}

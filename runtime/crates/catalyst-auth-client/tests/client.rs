#[path = "../test-support/http_fixture.rs"]
mod http_fixture;
use http_fixture::{accept_request_connection, read_request};

use std::io::Read;
use std::io::Write;
use std::net::TcpListener;
use std::sync::Arc;
use std::thread;

use catalyst_auth_client::CatalystAuthClient;
use catalyst_auth_client::ProductSessionStore;
use catalyst_auth_protocol::AccessState;
use catalyst_auth_protocol::AuthErrorCode;
use catalyst_auth_protocol::{
    ClientPlatform, ModelUsageEvent, UpdateArchitecture, UpdateChannel, UpdateCheckRequest,
    UpdatePlatform,
};
use catalyst_private_skills::PublishedSkillKey;
use catalyst_private_skills::ReleaseIdentity;
use catalyst_private_skills::SkillDataKey;
use catalyst_private_skills::SkillKeyAccess;
use codex_keyring_store::CredentialStoreError;
use codex_keyring_store::KeyringStore;
use codex_keyring_store::tests::MockKeyringStore;
use secrecy::ExposeSecret;
use secrecy::SecretString;

#[path = "../test-support/node_fixture.rs"]
mod node_fixture;

use node_fixture::NodeFixture;

#[tokio::test]
async fn client_covers_session_device_capability_and_exact_key_lifecycle() {
    let fixture = Fixture::start();
    let client = fixture.client();
    let login = client
        .login(
            "old@example.com",
            SecretString::from("old-password"),
            "CLIENT-DEVICE",
        )
        .await
        .unwrap();
    assert_eq!(login.access, AccessState::Active);
    assert_eq!(client.verify().await.unwrap().user.id, "old-user");
    assert!(
        client
            .capabilities()
            .await
            .unwrap()
            .contains("catalyst.access")
    );
    assert_eq!(client.devices().await.unwrap().len(), 1);
    let managed = client.managed_credentials().await.unwrap();
    assert_eq!(
        managed
            .credentials
            .iter()
            .map(|entry| entry.provider_id.as_str())
            .collect::<Vec<_>>(),
        ["deepseek", "siliconflow", "tavily", "tushare"]
    );
    assert!(!format!("{managed:?}").contains("fixture-secret"));
    let managed_v2 = client.managed_credentials_for_set(2).await.unwrap();
    assert_eq!(
        managed_v2
            .credentials
            .iter()
            .map(|entry| entry.provider_id.as_str())
            .collect::<Vec<_>>(),
        ["deepseek", "siliconflow", "tavily", "tushare", "volcengine"]
    );
    assert!(!format!("{managed_v2:?}").contains("fixture-secret"));
    let managed_v3 = client.managed_credentials_for_set(3).await.unwrap();
    assert_eq!(
        managed_v3
            .credentials
            .iter()
            .map(|entry| entry.provider_id.as_str())
            .collect::<Vec<_>>(),
        [
            "deepseek",
            "siliconflow",
            "tavily",
            "tushare",
            "volcengine",
            "kimi"
        ]
    );
    assert!(!format!("{managed_v3:?}").contains("fixture-secret"));
    let managed_v4 = client.managed_credentials_for_set(4).await.unwrap();
    assert_eq!(managed_v4.credentials.len(), 6);
    assert_eq!(managed_v4.credential_set_id, Some(0));
    assert_eq!(managed_v4.ttl_seconds, Some(300));
    assert!(!format!("{managed_v4:?}").contains("fixture-secret"));
    let quota = client.quota().await.unwrap();
    assert_eq!(quota.quota.remaining_points, 6_820.0);
    assert_eq!(quota.quota.granted_points, 10_000.0);
    assert_eq!(quota.quota.resets_at, Some(1_787_587_200_000));
    let update = client
        .check_update(UpdateCheckRequest {
            current_version: "1.0.0".to_string(),
            channel: UpdateChannel::Stable,
            platform: UpdatePlatform::Win32,
            arch: UpdateArchitecture::X64,
            app_id: "com.ruipul.catalyst".to_string(),
            anonymous_device_id: "bucket-key".to_string(),
        })
        .await
        .unwrap();
    assert!(update.release.is_none());

    let delivered = SkillKeyAccess::data_key(&client, fixture.release.clone())
        .await
        .unwrap();
    assert_eq!(delivered.fingerprint(), fixture.data_key.fingerprint());

    client.revoke_device(login.device_id.clone()).await.unwrap();
    assert_eq!(
        client.verify().await.unwrap_err().code(),
        AuthErrorCode::AuthRequired
    );
    client.logout().await.unwrap();
    assert!(fixture.keyring.saved_value("product-session").is_none());
}

#[tokio::test]
async fn quota_requires_a_stored_product_session() {
    let fixture = Fixture::start();
    let error = fixture.client().quota().await.unwrap_err();
    assert_eq!(error.code(), AuthErrorCode::AuthRequired);
}

#[tokio::test]
async fn client_redeems_after_login_and_supports_invited_registration() {
    let fixture = Fixture::start();
    let client = fixture.client();
    let login = client
        .login(
            "new@example.com",
            SecretString::from("new-password"),
            "NEW-DEVICE",
        )
        .await
        .unwrap();
    assert_eq!(login.access, AccessState::InviteRequired);
    let invitation = fixture.node.invitation();
    let redeemed = client.redeem(SecretString::from(invitation)).await.unwrap();
    assert_eq!(redeemed.access, AccessState::Active);

    client.logout().await.unwrap();
    let invitation = fixture.node.invitation();
    let registered = client
        .register(
            "client-register-attempt",
            SecretString::from(invitation),
            "registered@example.com",
            SecretString::from("registered-password"),
            "Registered User",
            "REGISTERED-DEVICE",
        )
        .await
        .unwrap();
    assert_eq!(registered.access, AccessState::Active);
    assert!(registered.capabilities.contains("skill.evidence-draft"));
}

#[tokio::test]
async fn v2_login_routes_only_to_better_auth_and_uses_no_device_id() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        for (index, response) in vec![
            concat!(
                "HTTP/1.1 200 OK\r\n",
                "content-type: application/json\r\n",
                "set-auth-token: BETTER-SESSION-SECRET-MARKER\r\n",
                "connection: close\r\ncontent-length: 68\r\n\r\n",
                "{\"user\":{\"id\":\"better-user\",\"email\":\"new@example.com\",\"name\":\"New\"}}"
            )
            .to_string(),
            http_response(
                "200 OK",
                concat!(
                    r#"{"token":"e30."#,
                    "eyJzdWIiOiJiZXR0ZXItdXNlciIsImNhdGFseXN0X3VzZXJfaWQiOiJjYXRhbHlzdC11c2VyIiwiZXhwIjoxODAwMDAwMDAwfQ",
                    r#".x","expiresAt":"2027-01-15T08:00:00Z"}"#
                ),
                &[],
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let (mut stream, _) = accept_request_connection(&listener).unwrap();
            stream
                .set_read_timeout(Some(std::time::Duration::from_secs(2)))
                .unwrap();
            let request = read_request(&mut stream).unwrap();
            if index == 0 {
                assert!(request.starts_with("POST /api/auth/sign-in/email HTTP/1.1"));
                assert!(request.contains(&format!("origin: http://{address}")));
                assert!(request.contains(
                    "{\"email\":\"new@example.com\",\"password\":\"PASSWORD-SECRET-MARKER\"}"
                ));
                assert!(!request.contains("device_id"));
                assert!(!request.contains("v1/auth/login"));
            } else {
                assert!(request.starts_with("GET /api/auth/token HTTP/1.1"));
                assert!(request.contains("authorization: Bearer BETTER-SESSION-SECRET-MARKER"));
            }
            stream.write_all(response.as_bytes()).unwrap();
        }
    });
    let keyring = Arc::new(MockKeyringStore::default());
    let client = CatalystAuthClient::new_with_better_auth_base(
        url::Url::parse("http://127.0.0.1:9/").unwrap(),
        url::Url::parse(&format!("http://{address}/")).unwrap(),
        reqwest::Client::new(),
        ProductSessionStore::new(keyring.clone()),
    )
    .unwrap();

    let session = client
        .login_v2(
            "new@example.com",
            SecretString::from("PASSWORD-SECRET-MARKER"),
        )
        .await
        .unwrap();
    assert_eq!(session.catalyst_user_id, "catalyst-user");
    assert_eq!(
        session.access_token.expose_secret(),
        concat!(
            "e30.",
            "eyJzdWIiOiJiZXR0ZXItdXNlciIsImNhdGFseXN0X3VzZXJfaWQiOiJjYXRhbHlzdC11c2VyIiwiZXhwIjoxODAwMDAwMDAwfQ",
            ".x"
        )
    );
    assert!(keyring.saved_value("product-session").is_some());
    server.join().unwrap();
}

#[tokio::test]
async fn v2_login_rejects_an_access_token_bound_to_a_different_better_auth_user() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        for response in [
            http_response(
                "200 OK",
                r#"{"user":{"id":"better-user","email":"new@example.com","name":"New"}}"#,
                &["set-auth-token: BETTER-SESSION-SECRET-MARKER"],
            ),
            http_response(
                "200 OK",
                concat!(
                    r#"{"token":"e30."#,
                    "eyJzdWIiOiJvdGhlci11c2VyIiwiY2F0YWx5c3RfdXNlcl9pZCI6ImNhdGFseXN0LXVzZXIiLCJleHAiOjE4MDAwMDAwMDB9",
                    r#".x"}"#
                ),
                &[],
            ),
        ] {
            let (mut stream, _) = accept_request_connection(&listener).unwrap();
            assert!(!read_request(&mut stream).unwrap().is_empty());
            stream.write_all(response.as_bytes()).unwrap();
        }
    });
    let keyring = Arc::new(MockKeyringStore::default());
    let client = CatalystAuthClient::new_with_better_auth_base(
        url::Url::parse("http://127.0.0.1:9/").unwrap(),
        url::Url::parse(&format!("http://{address}/")).unwrap(),
        reqwest::Client::new(),
        ProductSessionStore::new(keyring.clone()),
    )
    .unwrap();

    let error = client
        .login_v2(
            "new@example.com",
            SecretString::from("PASSWORD-SECRET-MARKER"),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code(), AuthErrorCode::AuthServerUnavailable);
    assert!(keyring.saved_value("product-session").is_none());
    server.join().unwrap();
}

#[tokio::test]
async fn v2_refresh_retries_only_better_auth_then_clears_the_v2_session() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        for _ in 0..2 {
            let (mut stream, _) = accept_request_connection(&listener).unwrap();
            let request = read_request(&mut stream).unwrap();
            assert!(request.starts_with("GET /api/auth/token HTTP/1.1"));
            assert!(request.contains("authorization: Bearer BETTER-SESSION-SECRET-MARKER"));
            assert!(!request.contains("v1/auth"));
            stream
                .write_all(
                    b"HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: 0\r\n\r\n",
                )
                .unwrap();
        }
    });
    let keyring = Arc::new(MockKeyringStore::default());
    let store = ProductSessionStore::new(keyring.clone());
    store
        .save(
            &catalyst_auth_client::ProductSession::from_native_session_v2(
                catalyst_auth_client::NativeSessionV2 {
                    authority: catalyst_auth_protocol::AuthAuthority::BetterAuth,
                    session_token: SecretString::from("BETTER-SESSION-SECRET-MARKER"),
                    access_token: SecretString::from("ACCESS-TOKEN-SECRET-MARKER"),
                    access_token_expires_at: chrono::Utc::now(),
                    catalyst_user_id: "better-user".to_string(),
                },
            )
            .unwrap(),
        )
        .unwrap();
    let client = CatalystAuthClient::new_with_better_auth_base(
        url::Url::parse("http://127.0.0.1:9/").unwrap(),
        url::Url::parse(&format!("http://{address}/")).unwrap(),
        reqwest::Client::new(),
        store,
    )
    .unwrap();

    assert_eq!(
        client.refresh_v2_access_token().await.unwrap_err().code(),
        AuthErrorCode::AuthRequired
    );
    assert!(keyring.saved_value("product-session").is_none());
    server.join().unwrap();
}

#[tokio::test]
async fn v2_refresh_updates_the_user_and_expiration_from_the_new_access_token() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        let (mut stream, _) = accept_request_connection(&listener).unwrap();
        let request = read_request(&mut stream).unwrap();
        assert!(request.starts_with("GET /api/auth/token HTTP/1.1"));
        stream
            .write_all(
                http_response(
                    "200 OK",
                    concat!(
                        r#"{"token":"e30."#,
                        "eyJzdWIiOiJiZXR0ZXItdXNlciIsImNhdGFseXN0X3VzZXJfaWQiOiJuZXctdXNlciIsImV4cCI6MTgwMDAwMDYwMH0",
                        r#".x"}"#
                    ),
                    &[],
                )
                .as_bytes(),
            )
            .unwrap();
    });
    let keyring = Arc::new(MockKeyringStore::default());
    let store = ProductSessionStore::new(keyring);
    store.save(&better_auth_session()).unwrap();
    let client = CatalystAuthClient::new_with_better_auth_base(
        url::Url::parse("http://127.0.0.1:9/").unwrap(),
        url::Url::parse(&format!("http://{address}/")).unwrap(),
        reqwest::Client::new(),
        store.clone(),
    )
    .unwrap();

    let refreshed = client.refresh_v2_access_token().await.unwrap();
    assert_eq!(refreshed.catalyst_user_id, "new-user");
    assert_eq!(refreshed.access_token_expires_at.timestamp(), 1_800_000_600);
    let persisted = store
        .load()
        .unwrap()
        .unwrap()
        .better_auth_session()
        .unwrap()
        .clone();
    assert_eq!(persisted.catalyst_user_id, "new-user");
    assert_eq!(persisted.access_token_expires_at.timestamp(), 1_800_000_600);
    server.join().unwrap();
}

#[tokio::test]
async fn v2_refresh_reports_storage_failure_and_keeps_session_when_second_401_cannot_delete() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        for _ in 0..2 {
            let (mut stream, _) = accept_request_connection(&listener).unwrap();
            let request = read_request(&mut stream).unwrap();
            assert!(request.starts_with("GET /api/auth/token HTTP/1.1"));
            stream
                .write_all(
                    b"HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: 0\r\n\r\n",
                )
                .unwrap();
        }
    });
    let keyring = Arc::new(MockKeyringStore::default());
    let store = ProductSessionStore::new(Arc::new(DeleteFailingKeyringStore {
        inner: keyring.clone(),
    }));
    store.save(&better_auth_session()).unwrap();
    let client = CatalystAuthClient::new_with_better_auth_base(
        url::Url::parse("http://127.0.0.1:9/").unwrap(),
        url::Url::parse(&format!("http://{address}/")).unwrap(),
        reqwest::Client::new(),
        store.clone(),
    )
    .unwrap();

    assert_eq!(
        client.refresh_v2_access_token().await.unwrap_err().code(),
        AuthErrorCode::AuthServerUnavailable
    );
    assert!(store.load().unwrap().is_some());
    assert!(keyring.saved_value("product-session").is_some());
    server.join().unwrap();
}

#[tokio::test]
async fn login_v2_status_projects_verified_account_without_a_device_and_survives_restart() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let access_token = concat!(
        "e30.",
        "eyJzdWIiOiJiZXR0ZXItdXNlciIsImNhdGFseXN0X3VzZXJfaWQiOiJjYXRhbHlzdC11c2VyIiwiZXhwIjoxODAwMDAwMDAwfQ",
        ".x"
    );
    let login_body =
        r#"{"user":{"id":"better-user","email":"login@example.com","name":"Login Name"}}"#;
    let token_body = format!(r#"{{"token":"{access_token}"}}"#);
    let session_body = r#"{"session":{"id":"session-id","userId":"better-user"},"user":{"id":"better-user","email":"verified@example.com","name":"Verified Name","emailVerified":true,"role":"future-role","catalyst_user_id":"body-user-must-not-win"}}"#;
    let responses = vec![
        http_response(
            "200 OK",
            login_body,
            &["set-auth-token: BETTER-SESSION-SECRET-MARKER"],
        ),
        http_response("200 OK", &token_body, &[]),
        http_response("200 OK", session_body, &[]),
        http_response("200 OK", &token_body, &[]),
        http_response(
            "200 OK",
            r#"{"ok":true,"capabilities":["catalyst.access","skill.documents"]}"#,
            &[],
        ),
        http_response("200 OK", session_body, &[]),
        http_response("200 OK", &token_body, &[]),
        http_response(
            "200 OK",
            r#"{"ok":true,"capabilities":["catalyst.access","skill.documents"]}"#,
            &[],
        ),
    ];
    let expected_paths = [
        "POST /api/auth/sign-in/email HTTP/1.1",
        "GET /api/auth/token HTTP/1.1",
        "GET /api/auth/get-session HTTP/1.1",
        "GET /api/auth/token HTTP/1.1",
        "GET /api/catalyst/v1/runtime/v1/capabilities HTTP/1.1",
        "GET /api/auth/get-session HTTP/1.1",
        "GET /api/auth/token HTTP/1.1",
        "GET /api/catalyst/v1/runtime/v1/capabilities HTTP/1.1",
    ];
    let server = thread::spawn(move || {
        for (index, response) in responses.into_iter().enumerate() {
            let (mut stream, _) = accept_request_connection(&listener).unwrap();
            let request = read_request(&mut stream).unwrap();
            assert!(request.starts_with(expected_paths[index]));
            if index > 0 {
                assert!(request.contains("authorization: Bearer"));
            }
            if expected_paths[index].starts_with("GET ") {
                assert!(!request.contains("content-length:"));
                assert!(request.ends_with("\r\n\r\n"));
            }
            assert!(!request.contains("device_id"));
            stream.write_all(response.as_bytes()).unwrap();
        }
    });
    let keyring = Arc::new(MockKeyringStore::default());
    let store = ProductSessionStore::new(keyring.clone());
    let client = CatalystAuthClient::new_with_better_auth_base(
        url::Url::parse("http://127.0.0.1:9/").unwrap(),
        url::Url::parse(&format!("http://{address}/")).unwrap(),
        reqwest::Client::new(),
        store,
    )
    .unwrap();

    client
        .login_v2(
            "login@example.com",
            SecretString::from("PASSWORD-SECRET-MARKER"),
        )
        .await
        .unwrap();
    for client in [
        client,
        CatalystAuthClient::new_with_better_auth_base(
            url::Url::parse("http://127.0.0.1:9/").unwrap(),
            url::Url::parse(&format!("http://{address}/")).unwrap(),
            reqwest::Client::new(),
            ProductSessionStore::new(keyring.clone()),
        )
        .unwrap(),
    ] {
        let status = client.account_status().await.unwrap();
        assert_eq!(status.user.id, "catalyst-user");
        assert_eq!(status.user.email, "verified@example.com");
        assert_eq!(status.user.name, "Verified Name");
        assert_eq!(status.user.role, catalyst_auth_protocol::AccountRole::User);
        assert_eq!(status.access, AccessState::Active);
        assert_eq!(
            status.capabilities,
            ["catalyst.access".to_string(), "skill.documents".to_string()]
                .into_iter()
                .collect()
        );
        assert_eq!(status.device_id, None);
    }
    server.join().unwrap();
}

#[tokio::test]
async fn better_auth_status_clears_invalid_sessions_after_two_strikes() {
    let unverified = r#"{"session":{"id":"session-id","userId":"better-user"},"user":{"id":"better-user","email":"verified@example.com","name":"Verified Name","emailVerified":false,"role":"user"}}"#;
    let mismatched_user = r#"{"session":{"id":"session-id","userId":"other-user"},"user":{"id":"better-user","email":"verified@example.com","name":"Verified Name","emailVerified":true,"role":"user"}}"#;
    let missing_name = r#"{"session":{"id":"session-id","userId":"better-user"},"user":{"id":"better-user","email":"verified@example.com","name":"","emailVerified":true,"role":"user"}}"#;
    for responses in [
        vec![
            http_response("401 Unauthorized", "", &[]),
            http_response("401 Unauthorized", "", &[]),
        ],
        vec![
            http_response("200 OK", "null", &[]),
            http_response("200 OK", "null", &[]),
        ],
        vec![
            http_response("200 OK", unverified, &[]),
            http_response("200 OK", unverified, &[]),
        ],
        vec![
            http_response("200 OK", mismatched_user, &[]),
            http_response("200 OK", mismatched_user, &[]),
        ],
        vec![
            http_response("200 OK", missing_name, &[]),
            http_response("200 OK", missing_name, &[]),
        ],
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            for response in responses {
                let (mut stream, _) = accept_request_connection(&listener).unwrap();
                let request = read_request(&mut stream).unwrap();
                assert!(request.starts_with("GET /api/auth/get-session HTTP/1.1"));
                assert!(request.contains("authorization: Bearer BETTER-SESSION-SECRET-MARKER"));
                stream.write_all(response.as_bytes()).unwrap();
            }
        });
        let keyring = Arc::new(MockKeyringStore::default());
        let store = ProductSessionStore::new(keyring.clone());
        store.save(&better_auth_session()).unwrap();
        let client = CatalystAuthClient::new_with_better_auth_base(
            url::Url::parse("http://127.0.0.1:9/").unwrap(),
            url::Url::parse(&format!("http://{address}/")).unwrap(),
            reqwest::Client::new(),
            store,
        )
        .unwrap();

        assert_eq!(
            client.account_status().await.unwrap_err().code(),
            AuthErrorCode::AuthRequired
        );
        assert!(keyring.saved_value("product-session").is_none());
        server.join().unwrap();
    }
}

#[tokio::test]
async fn better_auth_status_clears_access_tokens_bound_to_another_user_after_two_strikes() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let session_body = r#"{"session":{"id":"session-id","userId":"better-user"},"user":{"id":"better-user","email":"verified@example.com","name":"Verified Name","emailVerified":true,"role":"user"}}"#;
    let mismatched_token = concat!(
        r#"{"token":"e30."#,
        "eyJzdWIiOiJvdGhlci11c2VyIiwiY2F0YWx5c3RfdXNlcl9pZCI6ImNhdGFseXN0LXVzZXIiLCJleHAiOjE4MDAwMDAwMDB9",
        r#".x"}"#
    );
    let server = thread::spawn(move || {
        for (expected_path, response) in [
            (
                "GET /api/auth/get-session HTTP/1.1",
                http_response("200 OK", session_body, &[]),
            ),
            (
                "GET /api/auth/token HTTP/1.1",
                http_response("200 OK", mismatched_token, &[]),
            ),
            (
                "GET /api/auth/token HTTP/1.1",
                http_response("200 OK", mismatched_token, &[]),
            ),
        ] {
            let (mut stream, _) = accept_request_connection(&listener).unwrap();
            let request = read_request(&mut stream).unwrap();
            assert!(request.starts_with(expected_path));
            assert!(request.contains("authorization: Bearer BETTER-SESSION-SECRET-MARKER"));
            stream.write_all(response.as_bytes()).unwrap();
        }
    });
    let keyring = Arc::new(MockKeyringStore::default());
    let store = ProductSessionStore::new(keyring.clone());
    store.save(&better_auth_session()).unwrap();
    let client = CatalystAuthClient::new_with_better_auth_base(
        url::Url::parse("http://127.0.0.1:9/").unwrap(),
        url::Url::parse(&format!("http://{address}/")).unwrap(),
        reqwest::Client::new(),
        store,
    )
    .unwrap();

    assert_eq!(
        client.account_status().await.unwrap_err().code(),
        AuthErrorCode::AuthRequired
    );
    assert!(keyring.saved_value("product-session").is_none());
    server.join().unwrap();
}

#[tokio::test]
async fn better_auth_status_preserves_session_on_transient_failure() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        let (mut stream, _) = accept_request_connection(&listener).unwrap();
        let request = read_request(&mut stream).unwrap();
        assert!(request.starts_with("GET /api/auth/get-session HTTP/1.1"));
        stream
            .write_all(http_response("503 Service Unavailable", "", &[]).as_bytes())
            .unwrap();
    });
    let keyring = Arc::new(MockKeyringStore::default());
    let store = ProductSessionStore::new(keyring.clone());
    store.save(&better_auth_session()).unwrap();
    let client = CatalystAuthClient::new_with_better_auth_base(
        url::Url::parse("http://127.0.0.1:9/").unwrap(),
        url::Url::parse(&format!("http://{address}/")).unwrap(),
        reqwest::Client::new(),
        store,
    )
    .unwrap();

    let error = client.account_status().await.unwrap_err();
    assert_eq!(error.code(), AuthErrorCode::AuthServerUnavailable);
    assert_eq!(
        error.message(),
        "The product authorization service is unavailable."
    );
    assert!(keyring.saved_value("product-session").is_some());
    server.join().unwrap();
}

#[tokio::test]
async fn v2_account_recovery_uses_only_exact_better_auth_endpoints_and_json() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        let expectations = [
            (
                "/api/catalyst/v1/registration/start",
                "{\"name\":\"New\",\"email\":\"new@example.com\",\"password\":\"PASSWORD-SECRET-MARKER\"}",
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nconnection: close\r\ncontent-length: 21\r\n\r\n{\"status\":\"accepted\"}",
            ),
            (
                "/api/catalyst/v1/registration/verify",
                "{\"email\":\"new@example.com\",\"otp\":\"OTP-SECRET-MARKER\"}",
                concat!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n",
                    "connection: close\r\ncontent-length: 93\r\n\r\n",
                    "{\"status\":\"verified\",\"user\":{\"id\":\"better-user\",\"email\":\"new@example.com\",\"name\":\"New User\"}}"
                ),
            ),
            (
                "/api/catalyst/v1/password-reset/start",
                "{\"email\":\"new@example.com\"}",
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nconnection: close\r\ncontent-length: 21\r\n\r\n{\"status\":\"accepted\"}",
            ),
            (
                "/api/catalyst/v1/password-reset/complete",
                "{\"email\":\"new@example.com\",\"otp\":\"OTP-SECRET-MARKER\",\"password\":\"NEW-PASSWORD-SECRET-MARKER\"}",
                "HTTP/1.1 204 No Content\r\nconnection: close\r\ncontent-length: 0\r\n\r\n",
            ),
        ];
        for (path, body, response) in expectations {
            let (mut stream, _) = accept_request_connection(&listener).unwrap();
            let request = read_request(&mut stream).unwrap();
            assert!(request.starts_with(&format!("POST {path} HTTP/1.1")));
            assert!(request.contains(body));
            assert!(!request.contains("v1/auth/"));
            stream.write_all(response.as_bytes()).unwrap();
        }
    });
    let client = CatalystAuthClient::new_with_better_auth_base(
        url::Url::parse("http://127.0.0.1:9/").unwrap(),
        url::Url::parse(&format!("http://{address}/")).unwrap(),
        reqwest::Client::new(),
        ProductSessionStore::new(Arc::new(MockKeyringStore::default())),
    )
    .unwrap();

    client
        .registration_start(
            "New",
            "new@example.com",
            SecretString::from("PASSWORD-SECRET-MARKER"),
        )
        .await
        .unwrap();
    client
        .registration_verify("new@example.com", SecretString::from("OTP-SECRET-MARKER"))
        .await
        .unwrap();
    client
        .password_reset_start("new@example.com")
        .await
        .unwrap();
    client
        .password_reset_complete(
            "new@example.com",
            SecretString::from("OTP-SECRET-MARKER"),
            SecretString::from("NEW-PASSWORD-SECRET-MARKER"),
        )
        .await
        .unwrap();
    server.join().unwrap();
}

#[tokio::test]
async fn stalled_auth_response_body_times_out_and_the_client_can_retry() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        let (mut stalled, _) = listener.accept().unwrap();
        stalled
            .set_read_timeout(Some(std::time::Duration::from_secs(15)))
            .unwrap();
        let mut bytes = [0; 4096];
        stalled.read(&mut bytes).unwrap();
        // Headers arrive, but the promised response body never does.
        stalled
            .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 21\r\n\r\n")
            .unwrap();
        let mut remaining = Vec::new();
        stalled.read_to_end(&mut remaining).unwrap();
        let (mut recovered, _) = listener.accept().unwrap();
        recovered.read(&mut bytes).unwrap();
        recovered
            .write_all(http_response("200 OK", r#"{"status":"accepted"}"#, &[]).as_bytes())
            .unwrap();
    });
    let client = CatalystAuthClient::new_with_better_auth_base(
        url::Url::parse("http://127.0.0.1:9/").unwrap(),
        url::Url::parse(&format!("http://{address}/")).unwrap(),
        reqwest::Client::builder().no_proxy().build().unwrap(),
        ProductSessionStore::new(Arc::new(MockKeyringStore::default())),
    )
    .unwrap();
    let error = tokio::time::timeout(
        std::time::Duration::from_secs(12),
        client.password_reset_start("timeout@example.com"),
    )
    .await
    .expect("response-body reads need a finite auth deadline")
    .unwrap_err();
    assert_eq!(error.code(), AuthErrorCode::AuthServerUnavailable);
    client
        .password_reset_start("timeout@example.com")
        .await
        .unwrap();
    server.join().unwrap();
}

#[tokio::test]
async fn registration_verify_rejects_non_200_success_statuses() {
    let body = r#"{"status":"verified","user":{"id":"better-user","email":"new@example.com","name":"New User"}}"#;
    for status in ["201 Created", "202 Accepted"] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let response = http_response(status, body, &[]);
        let server = thread::spawn(move || {
            let (mut stream, _) = accept_request_connection(&listener).unwrap();
            let request = read_request(&mut stream).unwrap();
            assert!(request.starts_with("POST /api/catalyst/v1/registration/verify HTTP/1.1"));
            stream.write_all(response.as_bytes()).unwrap();
        });
        let client = CatalystAuthClient::new_with_better_auth_base(
            url::Url::parse("http://127.0.0.1:9/").unwrap(),
            url::Url::parse(&format!("http://{address}/")).unwrap(),
            reqwest::Client::new(),
            ProductSessionStore::new(Arc::new(MockKeyringStore::default())),
        )
        .unwrap();

        assert_eq!(
            client
                .registration_verify("new@example.com", SecretString::from("OTP-SECRET-MARKER"))
                .await
                .unwrap_err()
                .code(),
            AuthErrorCode::AuthServerUnavailable
        );
        server.join().unwrap();
    }
}

#[tokio::test]
async fn better_auth_errors_preserve_only_fixed_server_codes() {
    enum Operation {
        Login,
        RegistrationStart,
        RegistrationVerify,
    }

    let cases = [
        (
            Operation::Login,
            "401 Unauthorized",
            r#"{"code":"INVALID_EMAIL_OR_PASSWORD","message":"REMOTE-SECRET-MARKER"}"#,
            AuthErrorCode::InvalidCredentials,
        ),
        (
            Operation::RegistrationVerify,
            "400 Bad Request",
            r#"{"code":"INVALID_OR_EXPIRED_CODE","message":"REMOTE-SECRET-MARKER"}"#,
            AuthErrorCode::InvalidOrExpiredCode,
        ),
        (
            Operation::RegistrationStart,
            "429 Too Many Requests",
            r#"{"code":"RATE_LIMITED","message":"REMOTE-SECRET-MARKER"}"#,
            AuthErrorCode::RateLimited,
        ),
        (
            Operation::RegistrationStart,
            "429 Too Many Requests",
            "upstream proxy rate limit",
            AuthErrorCode::RateLimited,
        ),
        (
            Operation::RegistrationStart,
            "409 Conflict",
            r#"{"code":"REGISTRATION_CONFLICT"}"#,
            AuthErrorCode::RegistrationConflict,
        ),
        (
            Operation::Login,
            "403 Forbidden",
            r#"{"code":"ACCOUNT_REVOKED"}"#,
            AuthErrorCode::AccountRevoked,
        ),
        (
            Operation::Login,
            "401 Unauthorized",
            r#"{"code":"AUTH_REQUIRED"}"#,
            AuthErrorCode::AuthRequired,
        ),
        (
            Operation::Login,
            "409 Conflict",
            r#"{"code":"ACTIVATION_INCOMPLETE","message":"REMOTE-SECRET-MARKER"}"#,
            AuthErrorCode::ActivationIncomplete,
        ),
        (
            Operation::Login,
            "403 Forbidden",
            r#"{"code":"EMAIL_NOT_VERIFIED","message":"REMOTE-SECRET-MARKER"}"#,
            AuthErrorCode::ActivationIncomplete,
        ),
        (
            Operation::RegistrationStart,
            "400 Bad Request",
            r#"{"code":"UNRECOGNIZED","message":"REMOTE-SECRET-MARKER"}"#,
            AuthErrorCode::AuthServerUnavailable,
        ),
        (
            Operation::RegistrationStart,
            "400 Bad Request",
            "not-json REMOTE-SECRET-MARKER",
            AuthErrorCode::AuthServerUnavailable,
        ),
    ];

    for (operation, status, body, expected) in cases {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let response = format!(
            "HTTP/1.1 {status}\r\ncontent-type: application/json\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}",
            body.len()
        );
        let server = thread::spawn(move || {
            let (mut stream, _) = accept_request_connection(&listener).unwrap();
            assert!(!read_request(&mut stream).unwrap().is_empty());
            stream.write_all(response.as_bytes()).unwrap();
        });
        let client = CatalystAuthClient::new_with_better_auth_base(
            url::Url::parse("http://127.0.0.1:9/").unwrap(),
            url::Url::parse(&format!("http://{address}/")).unwrap(),
            reqwest::Client::new(),
            ProductSessionStore::new(Arc::new(MockKeyringStore::default())),
        )
        .unwrap();

        let error = match operation {
            Operation::Login => client
                .login_v2(
                    "new@example.com",
                    SecretString::from("PASSWORD-SECRET-MARKER"),
                )
                .await
                .unwrap_err(),
            Operation::RegistrationStart => client
                .registration_start(
                    "New User",
                    "new@example.com",
                    SecretString::from("PASSWORD-SECRET-MARKER"),
                )
                .await
                .unwrap_err(),
            Operation::RegistrationVerify => client
                .registration_verify("new@example.com", SecretString::from("OTP-SECRET-MARKER"))
                .await
                .unwrap_err(),
        };
        assert_eq!(error.code(), expected);
        assert!(!format!("{error:?}").contains("REMOTE-SECRET-MARKER"));
        server.join().unwrap();
    }
}

#[tokio::test]
async fn v2_logout_uses_only_better_auth_sign_out_and_clears_local_session_on_error() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        for response in [
            "HTTP/1.1 204 No Content\r\nconnection: close\r\ncontent-length: 0\r\n\r\n",
            "HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\ncontent-length: 0\r\n\r\n",
        ] {
            let (mut stream, _) = accept_request_connection(&listener).unwrap();
            let request = read_request(&mut stream).unwrap();
            assert!(request.starts_with("POST /api/auth/sign-out HTTP/1.1"));
            assert!(request.contains("authorization: Bearer BETTER-SESSION-SECRET-MARKER"));
            assert!(!request.contains("v1/auth/logout"));
            stream.write_all(response.as_bytes()).unwrap();
        }
    });

    for expects_error in [false, true] {
        let keyring = Arc::new(MockKeyringStore::default());
        let store = ProductSessionStore::new(keyring.clone());
        store.save(&better_auth_session()).unwrap();
        let client = CatalystAuthClient::new_with_better_auth_base(
            url::Url::parse("http://127.0.0.1:9/").unwrap(),
            url::Url::parse(&format!("http://{address}/")).unwrap(),
            reqwest::Client::new(),
            store,
        )
        .unwrap();
        if expects_error {
            assert_eq!(
                client.logout().await.unwrap_err().code(),
                AuthErrorCode::AuthServerUnavailable
            );
        } else {
            client.logout().await.unwrap();
        }
        assert!(keyring.saved_value("product-session").is_none());
    }
    server.join().unwrap();
}

#[tokio::test]
async fn v2_capabilities_use_the_access_gateway_without_a_device() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let access_token = concat!(
        "e30.",
        "eyJzdWIiOiJiZXR0ZXItdXNlciIsImNhdGFseXN0X3VzZXJfaWQiOiJjYXRhbHlzdC11c2VyIiwiZXhwIjoxODAwMDAwMDAwfQ",
        ".x"
    );
    let server = thread::spawn(move || {
        let (mut stream, _) = accept_request_connection(&listener).unwrap();
        let request = read_request(&mut stream).unwrap();
        assert!(request.starts_with("GET /api/catalyst/v1/runtime/v1/capabilities HTTP/1.1"));
        assert!(request.contains(&format!("authorization: Bearer {access_token}")));
        assert!(!request.contains("device_id"));
        stream
            .write_all(
                http_response(
                    "200 OK",
                    r#"{"ok":true,"capabilities":["catalyst.access","skill.documents"]}"#,
                    &[],
                )
                .as_bytes(),
            )
            .unwrap();
    });
    let keyring = Arc::new(MockKeyringStore::default());
    let store = ProductSessionStore::new(keyring);
    store.save(&better_auth_session()).unwrap();
    let client = CatalystAuthClient::new_with_better_auth_base(
        url::Url::parse("http://127.0.0.1:9/").unwrap(),
        url::Url::parse(&format!("http://{address}/")).unwrap(),
        reqwest::Client::new(),
        store,
    )
    .unwrap();

    assert_eq!(
        client.capabilities().await.unwrap(),
        ["catalyst.access".to_string(), "skill.documents".to_string()]
            .into_iter()
            .collect()
    );
    server.join().unwrap();
}

#[tokio::test]
async fn v2_devices_use_the_access_gateway() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        let (mut stream, _) = accept_request_connection(&listener).unwrap();
        let request = read_request(&mut stream).unwrap();
        assert!(request.starts_with("GET /api/catalyst/v1/runtime/v1/devices HTTP/1.1"));
        stream
            .write_all(
                http_response(
                    "200 OK",
                    r#"{"ok":true,"devices":[{"device_id":"device-1","label":"Desktop","status":"active","created_at":"2026-09-02T00:00:00Z","last_verified_at":null}]}"#,
                    &[],
                )
                .as_bytes(),
            )
            .unwrap();
    });
    let store = ProductSessionStore::new(Arc::new(MockKeyringStore::default()));
    store.save(&better_auth_session()).unwrap();
    let client = CatalystAuthClient::new_with_better_auth_base(
        url::Url::parse("http://127.0.0.1:9/").unwrap(),
        url::Url::parse(&format!("http://{address}/")).unwrap(),
        reqwest::Client::new(),
        store,
    )
    .unwrap();

    assert_eq!(client.devices().await.unwrap()[0].device_id, "device-1");
    server.join().unwrap();
}

#[tokio::test]
async fn v2_revoke_device_uses_the_access_gateway() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        let (mut stream, _) = accept_request_connection(&listener).unwrap();
        let request = read_request(&mut stream).unwrap();
        assert!(
            request.starts_with("DELETE /api/catalyst/v1/runtime/v1/devices/device-1 HTTP/1.1")
        );
        stream
            .write_all(http_response("200 OK", r#"{"ok":true}"#, &[]).as_bytes())
            .unwrap();
    });
    let store = ProductSessionStore::new(Arc::new(MockKeyringStore::default()));
    store.save(&better_auth_session()).unwrap();
    let client = CatalystAuthClient::new_with_better_auth_base(
        url::Url::parse("http://127.0.0.1:9/").unwrap(),
        url::Url::parse(&format!("http://{address}/")).unwrap(),
        reqwest::Client::new(),
        store,
    )
    .unwrap();

    client.revoke_device("device-1".to_string()).await.unwrap();
    server.join().unwrap();
}

#[tokio::test]
async fn v2_provider_credentials_use_the_access_gateway_without_a_device() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let access_token = concat!(
        "e30.",
        "eyJzdWIiOiJiZXR0ZXItdXNlciIsImNhdGFseXN0X3VzZXJfaWQiOiJjYXRhbHlzdC11c2VyIiwiZXhwIjoxODAwMDAwMDAwfQ",
        ".x"
    );
    let server = thread::spawn(move || {
        let (mut stream, _) = accept_request_connection(&listener).unwrap();
        let request = read_request(&mut stream).unwrap();
        assert!(
            request.starts_with("POST /api/catalyst/v1/runtime/v1/provider-credentials HTTP/1.1")
        );
        assert!(request.contains(&format!("authorization: Bearer {access_token}")));
        assert!(request.contains(r#"{"credential_set_version":6}"#));
        assert!(!request.contains("device_id"));
        stream
            .write_all(
                http_response(
                    "200 OK",
                    r#"{"ok":true,"credentials":[{"provider_id":"deepseek","value":"PROVIDER-SECRET-MARKER"}],"credential_set_id":9,"ttl_seconds":300}"#,
                    &[],
                )
                .as_bytes(),
            )
            .unwrap();
    });
    let store = ProductSessionStore::new(Arc::new(MockKeyringStore::default()));
    store.save(&better_auth_session()).unwrap();
    let client = CatalystAuthClient::new_with_better_auth_base(
        url::Url::parse("http://127.0.0.1:9/").unwrap(),
        url::Url::parse(&format!("http://{address}/")).unwrap(),
        reqwest::Client::new(),
        store,
    )
    .unwrap();

    let response = client.managed_credentials_for_set(6).await.unwrap();
    assert_eq!(response.credential_set_id, Some(9));
    assert_eq!(response.credentials[0].provider_id, "deepseek");
    assert!(!format!("{response:?}").contains("PROVIDER-SECRET-MARKER"));
    server.join().unwrap();
}

#[tokio::test]
async fn v2_skill_keys_use_account_authorization_through_the_access_gateway() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let release = ReleaseIdentity {
        skill_id: "documents".to_string(),
        version: "1.0.0".to_string(),
        ciphertext_sha256: "a".repeat(64),
    };
    let expected_key = SkillDataKey::from_bytes([0x42; 32]);
    let response_key =
        PublishedSkillKey::new(release.clone(), "skill.documents", &expected_key).unwrap();
    let access_token = concat!(
        "e30.",
        "eyJzdWIiOiJiZXR0ZXItdXNlciIsImNhdGFseXN0X3VzZXJfaWQiOiJjYXRhbHlzdC11c2VyIiwiZXhwIjoxODAwMDAwMDAwfQ",
        ".x"
    );
    let server_release = release.clone();
    let server = thread::spawn(move || {
        let (mut stream, _) = accept_request_connection(&listener).unwrap();
        let request = read_request(&mut stream).unwrap();
        assert!(
            request.starts_with("POST /api/catalyst/v1/runtime/v1/private-skills/key HTTP/1.1")
        );
        assert!(request.contains(&format!("authorization: Bearer {access_token}")));
        assert!(request.contains(r#""device_id":"account""#));
        assert!(request.contains(r#""delivery":"data-key""#));
        let body = serde_json::json!({
            "ok": true,
            "device_id": "account",
            "skill_id": server_release.skill_id,
            "version": server_release.version,
            "ciphertext_sha256": server_release.ciphertext_sha256,
            "required_capability": "skill.documents",
            "data_key": response_key.encoded_data_key(),
        })
        .to_string();
        stream
            .write_all(http_response("200 OK", &body, &[]).as_bytes())
            .unwrap();
    });
    let store = ProductSessionStore::new(Arc::new(MockKeyringStore::default()));
    store.save(&better_auth_session()).unwrap();
    let client = CatalystAuthClient::new_with_better_auth_base(
        url::Url::parse("http://127.0.0.1:9/").unwrap(),
        url::Url::parse(&format!("http://{address}/")).unwrap(),
        reqwest::Client::new(),
        store,
    )
    .unwrap();

    let delivered = SkillKeyAccess::data_key(&client, release).await.unwrap();
    assert_eq!(delivered.fingerprint(), expected_key.fingerprint());
    server.join().unwrap();
}

#[tokio::test]
async fn v2_quota_uses_the_access_gateway() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        let (mut stream, _) = accept_request_connection(&listener).unwrap();
        let request = read_request(&mut stream).unwrap();
        assert!(request.starts_with("GET /api/catalyst/v1/runtime/v1/account/quota HTTP/1.1"));
        stream
            .write_all(
                http_response(
                    "200 OK",
                    r#"{"ok":true,"quota":{"remaining_points":6820.0,"granted_points":10000.0,"resets_at":1787587200000}}"#,
                    &[],
                )
                .as_bytes(),
            )
            .unwrap();
    });
    let store = ProductSessionStore::new(Arc::new(MockKeyringStore::default()));
    store.save(&better_auth_session()).unwrap();
    let client = CatalystAuthClient::new_with_better_auth_base(
        url::Url::parse("http://127.0.0.1:9/").unwrap(),
        url::Url::parse(&format!("http://{address}/")).unwrap(),
        reqwest::Client::new(),
        store,
    )
    .unwrap();

    assert_eq!(
        client.quota().await.unwrap().quota.remaining_points,
        6_820.0
    );
    server.join().unwrap();
}

#[tokio::test]
async fn v2_usage_uses_the_access_gateway() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let event_id = "018f3f3e-7b2d-7d31-8fa1-f4a9cfb7e331".to_string();
    let response_event_id = event_id.clone();
    let server = thread::spawn(move || {
        let (mut stream, _) = accept_request_connection(&listener).unwrap();
        let request = read_request(&mut stream).unwrap();
        assert!(
            request.starts_with("POST /api/catalyst/v1/runtime/v1/usage/events:batch HTTP/1.1")
        );
        assert!(!request.contains("user_id"));
        assert!(!request.contains("device_id"));
        let body = serde_json::json!({
            "accepted": [response_event_id],
            "duplicate": [],
            "rejected": [],
        })
        .to_string();
        stream
            .write_all(http_response("200 OK", &body, &[]).as_bytes())
            .unwrap();
    });
    let store = ProductSessionStore::new(Arc::new(MockKeyringStore::default()));
    store.save(&better_auth_session()).unwrap();
    let client = CatalystAuthClient::new_with_better_auth_base(
        url::Url::parse("http://127.0.0.1:9/").unwrap(),
        url::Url::parse(&format!("http://{address}/")).unwrap(),
        reqwest::Client::new(),
        store,
    )
    .unwrap();

    let response = client
        .submit_usage_events(vec![ModelUsageEvent {
            schema_version: 3,
            event_id: event_id.clone(),
            occurred_at: chrono::Utc::now().to_rfc3339(),
            installation_id: "018f3f3e-7b2d-7d31-8fa1-f4a9cfb7e332".into(),
            client_platform: ClientPlatform::WindowsX64,
            desktop_version: "1.8.0".into(),
            provider_id: "deepseek".into(),
            requested_model_id: "deepseek-chat".into(),
            effective_model_id: "deepseek-reasoner".into(),
            input_tokens: 100,
            cached_input_tokens: 40,
            uncached_input_tokens: 60,
            output_tokens: 30,
            reasoning_output_tokens: 10,
            call_count: Some(1),
            max_call_input_tokens: Some(100),
            max_active_context_tokens: Some(130),
            cache_reset_count: Some(0),
            max_call_gap_ms: Some(0),
            cache_detail_available: Some(true),
            reasoning_detail_available: Some(true),
        }])
        .await
        .unwrap();
    assert_eq!(response.accepted, [event_id]);
    server.join().unwrap();
}

#[tokio::test]
async fn v2_session_fails_closed_for_legacy_login_without_a_network_request() {
    let keyring = Arc::new(MockKeyringStore::default());
    let store = ProductSessionStore::new(keyring.clone());
    store.save(&better_auth_session()).unwrap();
    let client = CatalystAuthClient::new_with_better_auth_base(
        url::Url::parse("http://127.0.0.1:9/").unwrap(),
        url::Url::parse("http://127.0.0.1:9/").unwrap(),
        reqwest::Client::new(),
        store,
    )
    .unwrap();

    assert_eq!(
        client
            .login(
                "new@example.com",
                SecretString::from("PASSWORD-SECRET-MARKER"),
                "legacy-device"
            )
            .await
            .unwrap_err()
            .code(),
        AuthErrorCode::AuthRequired
    );
    assert!(keyring.saved_value("product-session").is_some());
}

fn better_auth_session() -> catalyst_auth_client::ProductSession {
    catalyst_auth_client::ProductSession::from_native_session_v2(
        catalyst_auth_client::NativeSessionV2 {
            authority: catalyst_auth_protocol::AuthAuthority::BetterAuth,
            session_token: SecretString::from("BETTER-SESSION-SECRET-MARKER"),
            access_token: SecretString::from(
                concat!(
                    "e30.",
                    "eyJzdWIiOiJiZXR0ZXItdXNlciIsImNhdGFseXN0X3VzZXJfaWQiOiJjYXRhbHlzdC11c2VyIiwiZXhwIjoxODAwMDAwMDAwfQ",
                    ".x"
                ),
            ),
            access_token_expires_at: chrono::DateTime::from_timestamp(1_800_000_000, 0).unwrap(),
            catalyst_user_id: "catalyst-user".to_string(),
        },
    )
    .unwrap()
}

fn http_response(status: &str, body: &str, headers: &[&str]) -> String {
    let mut response = format!("HTTP/1.1 {status}\r\ncontent-type: application/json\r\n");
    for header in headers {
        response.push_str(header);
        response.push_str("\r\n");
    }
    response.push_str(&format!(
        "connection: close\r\ncontent-length: {}\r\n\r\n{body}",
        body.len()
    ));
    response
}

#[derive(Debug)]
struct DeleteFailingKeyringStore {
    inner: Arc<MockKeyringStore>,
}

impl KeyringStore for DeleteFailingKeyringStore {
    fn load(&self, service: &str, account: &str) -> Result<Option<String>, CredentialStoreError> {
        self.inner.load(service, account)
    }

    fn save(&self, service: &str, account: &str, value: &str) -> Result<(), CredentialStoreError> {
        self.inner.save(service, account, value)
    }

    fn delete(&self, service: &str, account: &str) -> Result<bool, CredentialStoreError> {
        self.inner.set_error(
            account,
            keyring::Error::Invalid("test".to_string(), "delete failed".to_string()),
        );
        self.inner.delete(service, account)
    }
}

struct Fixture {
    node: NodeFixture,
    keyring: Arc<MockKeyringStore>,
    release: ReleaseIdentity,
    data_key: SkillDataKey,
}

impl Fixture {
    fn start() -> Self {
        let node = NodeFixture::start();
        let release = ReleaseIdentity {
            skill_id: "evidence-draft".to_string(),
            version: "1.0.0".to_string(),
            ciphertext_sha256: "a".repeat(64),
        };
        let data_key = SkillDataKey::from_bytes([0x42; 32]);
        let published =
            PublishedSkillKey::new(release.clone(), "skill.evidence-draft", &data_key).unwrap();
        node.publish(std::slice::from_ref(&published));
        Self {
            node,
            keyring: Arc::new(MockKeyringStore::default()),
            release,
            data_key,
        }
    }

    fn client(&self) -> CatalystAuthClient {
        CatalystAuthClient::new(
            self.node.base_url(),
            NodeFixture::client(),
            ProductSessionStore::new(self.keyring.clone()),
        )
        .unwrap()
    }
}

use std::collections::BTreeSet;
use std::fs;
use std::sync::Arc;

use catalyst_auth_client::CatalystAuthClient;
use catalyst_auth_client::ProductSession;
use catalyst_auth_client::ProductSessionStore;
use catalyst_document_runtime::DocumentRuntimeService;
use catalyst_runtime::bootstrap::product_runtime::build_product_runtime_with_auth_client_and_document_runtime;
use catalyst_runtime::bootstrap::product_runtime::build_product_runtime_with_auth_client_document_runtime_and_private_skills;
use catalyst_runtime::error::PRIVATE_SKILL_AUTHORIZATION_UNAVAILABLE;
use catalyst_runtime::private_skills::PrivateSkillReadiness;
use catalyst_runtime::private_skills::PrivateSkillReleaseConfig;
use catalyst_runtime::prompts::CATALYST_BASE_INSTRUCTIONS;
use codex_core::ThreadManagerRuntimeOptions;
use codex_extension_api::ExtensionData;
use codex_extension_api::ExtensionRegistryBuilder;
use codex_extension_api::RuntimeExtension;
use codex_keyring_store::tests::MockKeyringStore;
use serde_json::json;
use sha2::Digest;
use sha2::Sha256;
use tempfile::TempDir;
use wiremock::Mock;
use wiremock::MockServer;
use wiremock::ResponseTemplate;
use wiremock::matchers::method;
use wiremock::matchers::path;

#[path = "../../catalyst-auth-client/test-support/node_fixture.rs"]
mod node_fixture;

use node_fixture::NodeFixture;
use secrecy::SecretString;

#[test]
fn product_runtime_registers_one_private_skill_provider_and_the_materialize_tool() {
    let auth = Arc::new(
        CatalystAuthClient::new(
            url::Url::parse("http://127.0.0.1:9/").unwrap(),
            codex_login::default_client::build_reqwest_client(),
            ProductSessionStore::new(Arc::new(MockKeyringStore::default())),
        )
        .unwrap(),
    );
    let unavailable_root = tempfile::tempdir().unwrap().path().join("missing-runtime");
    let document_runtime = Arc::new(DocumentRuntimeService::new(unavailable_root));
    let runtime =
        build_product_runtime_with_auth_client_and_document_runtime(auth, document_runtime.clone())
            .unwrap();

    assert!(Arc::ptr_eq(&runtime.document_runtime, &document_runtime));

    let source_debug = format!("{:?}", runtime.private_skill_source);
    assert!(source_debug.contains("catalyst-private"));

    let options = ThreadManagerRuntimeOptions::default()
        .with_required_base_instructions(runtime.base_instructions.to_string())
        .with_skill_provider(runtime.private_skill_source.clone())
        .with_runtime_extension(runtime.private_skills_extension.clone());

    assert_eq!(
        options.required_base_instructions(),
        Some(CATALYST_BASE_INSTRUCTIONS)
    );
    assert_eq!(options.skill_provider_sources().len(), 1);
    assert_eq!(options.runtime_extensions().len(), 1);

    let mut builder = ExtensionRegistryBuilder::<TestConfig>::new();
    runtime.private_skills_extension.install(&mut builder);
    let registry = builder.build();
    let session = ExtensionData::new("session");
    let thread = ExtensionData::new("thread");
    let tools = registry.tool_contributors()[0].tools(&session, &thread);
    assert_eq!(
        tools
            .iter()
            .map(|tool| tool.tool_name().name)
            .collect::<BTreeSet<_>>(),
        BTreeSet::from(["materialize".to_string()])
    );
}

struct TestConfig;

#[test]
fn missing_external_release_fails_closed_without_stopping_product_runtime() {
    let fixture = RuntimeFixture::new();
    let missing = fixture.root.path().join("missing-release");

    let runtime = fixture.build(Some(missing));

    assert_eq!(
        runtime.private_skill_readiness,
        PrivateSkillReadiness::Missing
    );
}

#[test]
fn valid_external_release_becomes_the_active_private_skill_identity() {
    let fixture = RuntimeFixture::new();
    let release = fixture.write_release("skills-v1", 1, true);

    let runtime = fixture.build(Some(release));

    assert_eq!(
        runtime.private_skill_readiness,
        PrivateSkillReadiness::Ready {
            release_id: "skills-v1".to_string(),
            release_sequence: 1,
        }
    );
}

#[test]
fn invalid_external_release_fails_closed_without_becoming_active() {
    let fixture = RuntimeFixture::new();
    let release = fixture.write_release("skills-v1", 1, false);

    let runtime = fixture.build(Some(release));

    assert_eq!(
        runtime.private_skill_readiness,
        PrivateSkillReadiness::Invalid
    );
}

#[test]
fn a_release_packed_for_another_bundle_format_is_rejected_before_the_bundle_is_read() {
    let fixture = RuntimeFixture::new();
    let release = fixture.write_release_for_format(
        "skills-v3",
        3,
        true,
        catalyst_private_skills::BUNDLE_FORMAT_VERSION - 1,
    );
    fs::remove_file(release.join("private-skills.bundle")).unwrap();

    let runtime = fixture.build(Some(release));

    assert_eq!(
        runtime.private_skill_readiness,
        PrivateSkillReadiness::Incompatible
    );
}

#[test]
fn restart_can_select_a_new_release_without_recompiling_runtime_code() {
    let fixture = RuntimeFixture::new();
    let first = fixture.write_release("skills-v1", 1, true);
    let second = fixture.write_release("skills-v2", 2, true);

    let first_runtime = fixture.build(Some(first));
    let second_runtime = fixture.build(Some(second));

    assert!(matches!(
        first_runtime.private_skill_readiness,
        PrivateSkillReadiness::Ready {
            release_sequence: 1,
            ..
        }
    ));
    assert!(matches!(
        second_runtime.private_skill_readiness,
        PrivateSkillReadiness::Ready {
            release_sequence: 2,
            ..
        }
    ));
}

#[tokio::test]
async fn successful_startup_preserves_exact_verified_release_readiness() {
    let fixture = RuntimeFixture::new();
    let release = fixture.write_release("skills-ready", 41, true);
    let node = NodeFixture::start();
    let auth = active_client(&node).await;
    let runtime = fixture.build_with_auth(Some(release), auth);

    runtime.initialize_private_skill_session().await.unwrap();

    assert_eq!(
        runtime.private_skill_session_readiness(),
        PrivateSkillReadiness::Ready {
            release_id: "skills-ready".to_string(),
            release_sequence: 41,
        }
    );
}

#[tokio::test]
async fn verified_account_readiness_survives_duplicate_boot_and_clears_on_logout() {
    let fixture = RuntimeFixture::new();
    let release = fixture.write_release("skills-ready", 42, true);
    let node = NodeFixture::start();
    let auth = active_client(&node).await;
    let verified = auth.account_status().await.unwrap();
    let runtime = fixture.build_with_auth(Some(release), auth);
    runtime
        .session_manager
        .arm_from_session(&verified.capabilities);
    let ready = PrivateSkillReadiness::Ready {
        release_id: "skills-ready".into(),
        release_sequence: 42,
    };
    assert_eq!(runtime.private_skill_session_readiness(), ready);

    // Startup can race a completed login. Its duplicate-initialization error
    // must not override the current verified account epoch's readiness.
    let error = runtime
        .initialize_private_skill_session()
        .await
        .unwrap_err();
    assert_eq!(error.code(), PRIVATE_SKILL_AUTHORIZATION_UNAVAILABLE);
    assert_eq!(runtime.private_skill_session_readiness(), ready);
    assert_eq!(
        runtime
            .private_skill_provider
            .entitlement_snapshot()
            .unwrap(),
        verified.capabilities
    );

    runtime
        .session_manager
        .clear_epoch(catalyst_private_skills::PrivateSkillCacheClearReason::Logout)
        .await
        .unwrap();
    assert_eq!(runtime.private_skill_provider.entitlement_snapshot(), None);
    assert_eq!(
        runtime.private_skill_session_readiness(),
        PrivateSkillReadiness::AuthorizationUnavailable
    );
}

#[tokio::test]
async fn invalid_restored_session_fails_startup_closed() {
    let node = NodeFixture::start();
    let keyring = Arc::new(MockKeyringStore::default());
    let store = ProductSessionStore::new(keyring);
    store
        .save(
            &ProductSession::new(
                SecretString::from("invalid-stored-token"),
                "device-invalid",
                SecretString::from("invalid-private-key"),
                "invalid-public-key",
                "invalid-user",
            )
            .unwrap(),
        )
        .unwrap();
    let auth =
        Arc::new(CatalystAuthClient::new(node.base_url(), NodeFixture::client(), store).unwrap());
    let fixture = RuntimeFixture::new();
    let runtime = fixture.build_with_auth(None, auth);

    let error = runtime
        .initialize_private_skill_session()
        .await
        .unwrap_err();

    assert_eq!(error.code(), PRIVATE_SKILL_AUTHORIZATION_UNAVAILABLE);
    assert_eq!(runtime.private_skill_provider.entitlement_snapshot(), None);
    assert_eq!(
        runtime.private_skill_session_readiness(),
        PrivateSkillReadiness::AuthorizationUnavailable
    );
}

#[tokio::test]
async fn cancelled_boot_leaves_no_authorization_and_on_demand_arming_recovers() {
    let server = delayed_verify_server(200).await;
    let fixture = RuntimeFixture::new();
    let release = fixture.write_release("skills-cancellation", 43, true);
    let runtime = Arc::new(fixture.build_with_auth(Some(release), stored_session_client(&server)));
    cancel_in_flight_boot(&runtime, &server).await;
    server.reset().await;
    mount_verify_response(&server, 200, std::time::Duration::ZERO).await;

    // This is the recovery path used by RPC handlers, not another boot call.
    runtime.session_manager.ensure_armed().await;
    assert_eq!(server.received_requests().await.unwrap().len(), 1);
    assert_eq!(
        runtime.private_skill_session_readiness(),
        PrivateSkillReadiness::Ready {
            release_id: "skills-cancellation".into(),
            release_sequence: 43,
        }
    );
    assert_eq!(
        runtime.private_skill_provider.entitlement_snapshot(),
        Some(BTreeSet::from(["skill.alpha".into()]))
    );
}

#[tokio::test]
async fn concurrent_on_demand_failure_after_cancelled_boot_is_cooled_down_and_closed() {
    let server = delayed_verify_server(503).await;
    let fixture = RuntimeFixture::new();
    let runtime = Arc::new(fixture.build_with_auth(None, stored_session_client(&server)));
    cancel_in_flight_boot(&runtime, &server).await;
    server.reset().await;
    mount_verify_response(&server, 503, std::time::Duration::ZERO).await;

    tokio::join!(
        runtime.session_manager.ensure_armed(),
        runtime.session_manager.ensure_armed(),
        runtime.session_manager.ensure_armed(),
    );
    // A later call in the same cooldown must not start another request either.
    runtime.session_manager.ensure_armed().await;
    assert_eq!(server.received_requests().await.unwrap().len(), 1);
    assert_eq!(runtime.private_skill_provider.entitlement_snapshot(), None);
    assert_eq!(
        runtime.private_skill_session_readiness(),
        PrivateSkillReadiness::AuthorizationUnavailable
    );
}

async fn cancel_in_flight_boot(
    runtime: &Arc<catalyst_runtime::bootstrap::product_runtime::ProductRuntime>,
    server: &MockServer,
) {
    let first = tokio::spawn({
        let runtime = runtime.clone();
        async move { runtime.initialize_private_skill_session().await }
    });
    // Synchronize on the actual HTTP request, not a scheduler-dependent sleep.
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while server.received_requests().await.unwrap().is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("boot request should reach the local fixture");
    first.abort();
    assert!(first.await.unwrap_err().is_cancelled());
    assert_eq!(server.received_requests().await.unwrap().len(), 1);
    assert_eq!(runtime.private_skill_provider.entitlement_snapshot(), None);
    assert_eq!(
        runtime.private_skill_session_readiness(),
        PrivateSkillReadiness::AuthorizationUnavailable
    );
}

async fn delayed_verify_server(status: u16) -> MockServer {
    let server = MockServer::start().await;
    // Keep the response pending throughout the bounded cancellation handshake.
    mount_verify_response(&server, status, std::time::Duration::from_secs(60)).await;
    server
}

async fn mount_verify_response(server: &MockServer, status: u16, delay: std::time::Duration) {
    let response = if status == 200 {
        ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "user": {"id":"stored-user","email":"stored@example.com","name":"Stored User","role":"user","status":"active"},
            "device_id": "stored-device",
            "access": "active",
            "capabilities": ["skill.alpha"]
        }))
    } else {
        ResponseTemplate::new(status).set_body_json(json!({
            "error": {"code": "auth_server_unavailable", "message": "unavailable"}
        }))
    };
    Mock::given(method("POST"))
        .and(path("/v1/auth/verify"))
        .respond_with(response.set_delay(delay))
        .mount(server)
        .await;
}

fn stored_session_client(server: &MockServer) -> Arc<CatalystAuthClient> {
    let store = ProductSessionStore::new(Arc::new(MockKeyringStore::default()));
    store
        .save(
            &ProductSession::new(
                SecretString::from("stored-token"),
                "stored-device",
                SecretString::from("stored-private-key"),
                "stored-public-key",
                "stored-user",
            )
            .unwrap(),
        )
        .unwrap();
    Arc::new(
        CatalystAuthClient::new(
            url::Url::parse(&format!("{}/", server.uri())).unwrap(),
            NodeFixture::client(),
            store,
        )
        .unwrap(),
    )
}

async fn active_client(node: &NodeFixture) -> Arc<CatalystAuthClient> {
    let client = Arc::new(
        CatalystAuthClient::new(
            node.base_url(),
            NodeFixture::client(),
            ProductSessionStore::new(Arc::new(MockKeyringStore::default())),
        )
        .unwrap(),
    );
    client
        .login(
            "old@example.com",
            SecretString::from("old-password"),
            "RUNTIME-TEST",
        )
        .await
        .unwrap();
    client
}

struct RuntimeFixture {
    root: TempDir,
}

impl RuntimeFixture {
    fn new() -> Self {
        Self {
            root: tempfile::tempdir().unwrap(),
        }
    }

    fn build(
        &self,
        release: Option<std::path::PathBuf>,
    ) -> catalyst_runtime::bootstrap::product_runtime::ProductRuntime {
        let auth = Arc::new(
            CatalystAuthClient::new(
                url::Url::parse("http://127.0.0.1:9/").unwrap(),
                codex_login::default_client::build_reqwest_client(),
                ProductSessionStore::new(Arc::new(MockKeyringStore::default())),
            )
            .unwrap(),
        );
        self.build_with_auth(release, auth)
    }

    fn build_with_auth(
        &self,
        release: Option<std::path::PathBuf>,
        auth: Arc<CatalystAuthClient>,
    ) -> catalyst_runtime::bootstrap::product_runtime::ProductRuntime {
        let document_runtime = Arc::new(DocumentRuntimeService::new(
            self.root.path().join("missing-document-runtime"),
        ));
        let config = PrivateSkillReleaseConfig::new(release);
        build_product_runtime_with_auth_client_document_runtime_and_private_skills(
            auth,
            document_runtime,
            config,
        )
        .unwrap()
    }

    fn write_release(
        &self,
        release_id: &str,
        release_sequence: u64,
        valid: bool,
    ) -> std::path::PathBuf {
        self.write_release_for_format(
            release_id,
            release_sequence,
            valid,
            catalyst_private_skills::BUNDLE_FORMAT_VERSION,
        )
    }

    /// `valid == false` ships a bundle that does not match the manifest beside
    /// it, which is what a truncated download looks like. There is no signature
    /// to forge any more: a release is rejected on its own inconsistency.
    fn write_release_for_format(
        &self,
        release_id: &str,
        release_sequence: u64,
        valid: bool,
        bundle_format_version: u32,
    ) -> std::path::PathBuf {
        let root = self.root.path().join(release_id);
        fs::create_dir_all(&root).unwrap();
        let bundle = empty_bundle();
        let manifest = json!({
            "schemaVersion": 2,
            "releaseId": release_id,
            "releaseSequence": release_sequence,
            "createdAt": "2026-07-11T00:00:00Z",
            "bundleFormatVersion": bundle_format_version,
            "bundleLength": bundle.len(),
            "bundleSha256": hex::encode(Sha256::digest(&bundle)),
            "packageCount": 0,
            // Declare exactly what this build is, so the fixture keeps working
            // when the crate version or protocol version moves.
            "minimumAppServerVersion": env!("CARGO_PKG_VERSION"),
            "maximumAppServerVersion": env!("CARGO_PKG_VERSION"),
            "minimumPrivateProtocolVersion": catalyst_app_server_protocol::PRIVATE_PROTOCOL_VERSION,
            "maximumPrivateProtocolVersion": catalyst_app_server_protocol::PRIVATE_PROTOCOL_VERSION
        });
        let mut manifest_bytes = serde_json::to_vec(&manifest).unwrap();
        manifest_bytes.push(b'\n');
        let written = if valid {
            bundle
        } else {
            bundle[..bundle.len() - 1].to_vec()
        };
        fs::write(root.join("private-skills.bundle"), written).unwrap();
        fs::write(root.join("private-skills-manifest.json"), &manifest_bytes).unwrap();
        root
    }
}

fn empty_bundle() -> Vec<u8> {
    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"CATSKL01");
    bytes.extend_from_slice(&catalyst_private_skills::BUNDLE_FORMAT_VERSION.to_le_bytes());
    bytes.extend_from_slice(&2_u64.to_le_bytes());
    bytes.extend_from_slice(b"[]");
    bytes
}

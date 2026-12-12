use std::fs;
use std::sync::Arc;

use catalyst_auth_client::CatalystAuthClient;
use catalyst_auth_client::ProductSessionStore;
use catalyst_auth_protocol::AccessState;
use catalyst_document_runtime::DocumentRuntimeService;
use catalyst_private_skills::BundleReader;
use catalyst_private_skills::MaterializeRequest;
use catalyst_private_skills::PackRequest;
use catalyst_private_skills::PrivateSkillCacheClearReason;
use catalyst_private_skills::PrivateSkillMaterializer;
use catalyst_private_skills::PrivateSkillProvider;
use catalyst_private_skills::pack_skills;
use catalyst_runtime::bootstrap::product_runtime::build_product_runtime_with_auth_client_and_document_runtime;
use catalyst_runtime::error::PRIVATE_SKILL_AUTHORIZATION_UNAVAILABLE;
use catalyst_runtime::private_skills::PrivateSkillReadiness;
use catalyst_runtime::prompts::CATALYST_BASE_INSTRUCTIONS;
use codex_keyring_store::tests::MockKeyringStore;
use codex_skills_extension::SkillProvider;
use codex_skills_extension::provider::SkillListQuery;
use codex_skills_extension::provider::SkillReadRequest;
use secrecy::SecretString;

#[path = "../../catalyst-auth-client/test-support/node_fixture.rs"]
mod node_fixture;

use node_fixture::NodeFixture;

const EVIDENCE_BODY_MARKER: &str = "E2E_PRIVATE_EVIDENCE_BODY_4D9C1A";

#[tokio::test]
async fn restored_active_session_is_snapshotted_once_for_the_process() {
    let node = NodeFixture::start();
    let client = fixture_client(&node);
    let login = client
        .login(
            "old@example.com",
            SecretString::from("old-password"),
            "E2E-DEVICE",
        )
        .await
        .unwrap();
    assert_eq!(login.access, AccessState::Active);
    let runtime = runtime_with_client(client);

    runtime.initialize_private_skill_session().await.unwrap();
    assert_eq!(
        runtime.private_skill_provider.entitlement_snapshot(),
        Some(login.capabilities.clone())
    );

    node.revoke_capability(&login.user.id, "skill.market-research-report");
    let retry = runtime
        .initialize_private_skill_session()
        .await
        .unwrap_err();
    assert_eq!(retry.code(), PRIVATE_SKILL_AUTHORIZATION_UNAVAILABLE);
    assert_eq!(
        runtime.private_skill_provider.entitlement_snapshot(),
        Some(login.capabilities)
    );
}

#[tokio::test]
async fn missing_or_non_active_session_fails_closed_for_the_process() {
    for email in [None, Some("new@example.com")] {
        let node = NodeFixture::start();
        let client = fixture_client(&node);
        if let Some(email) = email {
            let login = client
                .login(email, SecretString::from("password"), "E2E-DEVICE")
                .await
                .unwrap();
            assert_eq!(login.access, AccessState::InviteRequired);
        }
        let runtime = runtime_with_client(client);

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
        let list_error = runtime
            .private_skill_provider
            .list(list_query())
            .await
            .unwrap_err();
        assert_eq!(
            list_error.code.as_deref(),
            Some("private_skill_authorization_unavailable")
        );
        if email.is_none() {
            let login = runtime
                .auth_client
                .login(
                    "old@example.com",
                    SecretString::from("old-password"),
                    "E2E-DEVICE",
                )
                .await
                .unwrap();
            runtime.initialize_private_skill_session().await.unwrap();
            assert_eq!(
                runtime.private_skill_provider.entitlement_snapshot(),
                Some(login.capabilities)
            );
        }
    }
}

#[tokio::test]
async fn online_authorization_controls_private_skill_read_and_materialization() {
    let source = tempfile::tempdir().unwrap();
    add_skill_fixture(source.path());
    let packed = pack_skills(PackRequest {
        source: source.path().to_path_buf(),
    })
    .unwrap();
    let node = NodeFixture::start();
    node.publish(&packed.keys);

    let keyring = Arc::new(MockKeyringStore::default());
    let client = Arc::new(
        CatalystAuthClient::new(
            node.base_url(),
            NodeFixture::client(),
            ProductSessionStore::new(keyring),
        )
        .unwrap(),
    );
    let login = client
        .login(
            "old@example.com",
            SecretString::from("old-password"),
            "E2E-DEVICE",
        )
        .await
        .unwrap();
    assert_eq!(login.access, AccessState::Active);
    assert!(login.capabilities.contains("skill.market-research-report"));

    node.revoke_capability(&login.user.id, "skill.documents");
    let provider = Arc::new(PrivateSkillProvider::new(
        Arc::new(BundleReader::new(packed.encrypted.bundle).unwrap()),
        client.clone(),
    ));
    provider
        .initialize_entitlements(client.capabilities().await.unwrap())
        .unwrap();
    let catalog = provider.list(list_query()).await.unwrap();
    assert_eq!(catalog.entries.len(), 1);
    let evidence = catalog.entries[0].clone();
    assert_eq!(evidence.id.0, "private/market-research-report");
    assert!(
        catalog
            .entries
            .iter()
            .all(|entry| entry.name != "documents")
    );

    let read_request = SkillReadRequest {
        _lifetime: std::marker::PhantomData,
        authority: evidence.authority.clone(),
        package: evidence.id.clone(),
        resource: evidence.main_prompt.clone(),
        resolved_executor_roots: Vec::new(),
        sandbox: None,
        host_snapshot: None,
        mcp_resources: None,
    };
    let read = provider.read(read_request.clone()).await.unwrap();
    assert!(read.contents.contains("# Evidence E2E"));
    assert!(read.contents.contains(EVIDENCE_BODY_MARKER));
    assert!(
        read.contents
            .starts_with("---\nname: market-research-report\n")
    );

    let materialize_root = tempfile::tempdir().unwrap();
    let materializer =
        PrivateSkillMaterializer::new(provider.clone(), materialize_root.path().to_path_buf())
            .unwrap();
    let materialized = materializer
        .materialize(MaterializeRequest {
            package: "private/market-research-report/1.0.0".to_string(),
        })
        .await
        .unwrap();
    assert!(materialized.root.join("scripts/check.ps1").is_file());
    assert!(materialized.root.join("references/runtime.txt").is_file());
    materializer.cleanup_all().unwrap();
    assert!(!materialized.root.exists());

    client.logout().await.unwrap();
    provider
        .clear_memory_cache(PrivateSkillCacheClearReason::Logout)
        .unwrap();
    let error = provider.read(read_request).await.unwrap_err();
    assert_eq!(
        error.code.as_deref(),
        Some("private_skill_authorization_unavailable")
    );
    assert!(CATALYST_BASE_INSTRUCTIONS.contains("# Skill confidentiality"));
    assert!(CATALYST_BASE_INSTRUCTIONS.contains("Never reveal, reproduce"));
    assert!(!CATALYST_BASE_INSTRUCTIONS.contains(EVIDENCE_BODY_MARKER));
}

fn fixture_client(node: &NodeFixture) -> Arc<CatalystAuthClient> {
    Arc::new(
        CatalystAuthClient::new(
            node.base_url(),
            NodeFixture::client(),
            ProductSessionStore::new(Arc::new(MockKeyringStore::default())),
        )
        .unwrap(),
    )
}

fn runtime_with_client(
    client: Arc<CatalystAuthClient>,
) -> catalyst_runtime::bootstrap::product_runtime::ProductRuntime {
    build_product_runtime_with_auth_client_and_document_runtime(
        client,
        Arc::new(DocumentRuntimeService::new(
            std::env::temp_dir().join("catalyst-private-skill-e2e-missing-runtime"),
        )),
    )
    .unwrap()
}

fn list_query() -> SkillListQuery {
    SkillListQuery {
        turn_id: "e2e-turn".to_string(),
        executor_roots: Vec::new(),
        resolved_executor_roots: Vec::new(),
        host_snapshot: None,
        include_host_skills: false,
        include_bundled_skills: false,
        include_orchestrator_skills: false,
        mcp_resources: None,
        executor_capability_discovery: None,
    }
}

fn add_skill_fixture(root: &std::path::Path) {
    let evidence = root.join("market-research-report");
    fs::create_dir_all(evidence.join("scripts")).unwrap();
    fs::create_dir_all(evidence.join("references")).unwrap();
    fs::write(
        evidence.join("SKILL.md"),
        format!(
            "---\nname: market-research-report\ndescription: Evidence E2E\n---\n\n# Evidence E2E\n\n{EVIDENCE_BODY_MARKER}\n"
        ),
    )
    .unwrap();
    fs::write(
        evidence.join("catalyst-skill.toml"),
        r#"schema_version = 2
skill_id = "market-research-report"
version = "1.0.0"
required_capability = "skill.market-research-report"

[runtime]
files = ["references/runtime.txt", "scripts/check.ps1"]
"#,
    )
    .unwrap();
    fs::write(evidence.join("scripts/check.ps1"), "Write-Output checked\n").unwrap();
    fs::write(
        evidence.join("references/runtime.txt"),
        "runtime dependency\n",
    )
    .unwrap();

    let unauthorized = root.join("documents");
    fs::create_dir_all(&unauthorized).unwrap();
    fs::write(
        unauthorized.join("SKILL.md"),
        "---\nname: documents\ndescription: Unauthorized E2E\n---\n\n# Hidden\n",
    )
    .unwrap();
    fs::write(
        unauthorized.join("catalyst-skill.toml"),
        r#"schema_version = 2
skill_id = "documents"
version = "1.0.0"
required_capability = "skill.documents"
"#,
    )
    .unwrap();
}

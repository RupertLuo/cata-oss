use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;

use catalyst_private_skills::BundleReader;
use catalyst_private_skills::MaterializeRequest;
use catalyst_private_skills::PackRequest;
use catalyst_private_skills::PrivateSkillError;
use catalyst_private_skills::PrivateSkillMaterializer;
use catalyst_private_skills::PrivateSkillProvider;
use catalyst_private_skills::PrivateSkillsExtension;
use catalyst_private_skills::PublishedSkillKey;
use catalyst_private_skills::ReleaseIdentity;
use catalyst_private_skills::SkillDataKey;
use catalyst_private_skills::SkillKeyAccess;
use catalyst_private_skills::SkillKeyFuture;
use catalyst_private_skills::pack_skills;
use codex_extension_api::ExtensionData;
use codex_extension_api::ExtensionRegistryBuilder;
use codex_extension_api::RuntimeExtension;

const STALE_MARKER: &str = ".catalyst-private-skill-temp-v1";

#[tokio::test]
async fn template_compiler_initializes_in_an_existing_temp_root_and_checks_account_first() {
    let fixture = Fixture::new();
    let provider = fixture.provider(["skill.alpha-doc"], Arc::new(AtomicUsize::new(0)));
    let temp = tempfile::tempdir().unwrap();
    let compiler = catalyst_private_skills::TemplateCompiler::new(provider, temp.path().to_owned())
        .expect("materializer owns creation of its private subdirectory");
    assert_eq!(
        compiler
            .compile(
                "unmatched",
                &temp.path().join("missing.pptx"),
                &temp.path().join("frame-pack"),
                async { false }
            )
            .await,
        Err("template_compile_account_changed")
    );
    assert!(!temp.path().join("frame-pack").exists());
}

#[tokio::test]
async fn materializes_the_complete_declared_package_runtime() {
    let fixture = Fixture::new();
    let key_requests = Arc::new(AtomicUsize::new(0));
    let provider = fixture.provider(["skill.alpha-doc", "skill.beta-doc"], key_requests.clone());
    let temp = tempfile::tempdir().unwrap();
    let materializer = PrivateSkillMaterializer::new(provider, temp.path().to_path_buf()).unwrap();

    let result = materializer
        .materialize(MaterializeRequest {
            package: "alpha-doc".into(),
        })
        .await
        .unwrap();

    assert!(result.root.ends_with("alpha-doc"));
    assert_eq!(
        fs::read_to_string(result.root.join("scripts/render.js")).unwrap(),
        "main entrypoint"
    );
    assert!(result.root.join("scripts/main-helper.js").is_file());
    assert!(!result.root.join("scripts/unused.js").exists());
    assert!(
        !result
            .root
            .join("references/word-mapping-contract.md")
            .exists()
    );
    assert!(!result.root.parent().unwrap().join("beta-doc").exists());
    assert_eq!(key_requests.load(Ordering::SeqCst), 1);

    materializer.cleanup_all().unwrap();
    assert!(!result.root.parent().unwrap().exists());
}

#[cfg(unix)]
#[tokio::test]
async fn materialized_directories_and_files_are_private() {
    use std::os::unix::fs::PermissionsExt;

    let fixture = Fixture::new();
    let temp = tempfile::tempdir().unwrap();
    let materializer = PrivateSkillMaterializer::new(
        fixture.provider(
            ["skill.alpha-doc", "skill.beta-doc"],
            Arc::new(AtomicUsize::new(0)),
        ),
        temp.path().to_path_buf(),
    )
    .unwrap();

    let result = materializer
        .materialize(MaterializeRequest {
            package: "alpha-doc".into(),
        })
        .await
        .unwrap();

    assert_eq!(
        fs::metadata(&result.root).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(
        fs::metadata(result.root.join("scripts"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700
    );
    assert_eq!(
        fs::metadata(result.root.join("scripts/render.js"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
}

#[tokio::test]
async fn materializes_from_stable_bare_and_versioned_package_identifiers() {
    let fixture = Fixture::new();

    for package in ["private/alpha-doc", "alpha-doc", "private/alpha-doc/1.0.0"] {
        let materializer = PrivateSkillMaterializer::new(
            fixture.provider(
                ["skill.alpha-doc", "skill.beta-doc"],
                Arc::new(AtomicUsize::new(0)),
            ),
            tempfile::tempdir().unwrap().keep(),
        )
        .unwrap();

        let result = materializer
            .materialize(MaterializeRequest {
                package: package.to_string(),
            })
            .await
            .unwrap_or_else(|error| panic!("{package} failed: {error}"));

        assert!(result.root.ends_with("alpha-doc"));
        assert!(result.root.join("scripts/render.js").is_file());
    }
}

#[tokio::test]
async fn repeated_materialization_reuses_decrypted_packages() {
    let fixture = Fixture::new();
    let key_requests = Arc::new(AtomicUsize::new(0));
    let provider = fixture.provider(["skill.alpha-doc", "skill.beta-doc"], key_requests.clone());
    let temp = tempfile::tempdir().unwrap();
    let materializer =
        PrivateSkillMaterializer::new(provider.clone(), temp.path().to_path_buf()).unwrap();

    let first = materializer
        .materialize(MaterializeRequest {
            package: "alpha-doc".into(),
        })
        .await
        .unwrap();
    let second = materializer
        .materialize(MaterializeRequest {
            package: "alpha-doc".into(),
        })
        .await
        .unwrap();

    assert_ne!(first.root, second.root);
    assert_eq!(
        fs::read_to_string(first.root.join("scripts/render.js")).unwrap(),
        "main entrypoint"
    );
    assert_eq!(
        fs::read_to_string(second.root.join("scripts/render.js")).unwrap(),
        "main entrypoint"
    );
    assert_eq!(key_requests.load(Ordering::SeqCst), 1);
    let stats = provider.cache_stats();
    assert_eq!(stats.package_fills, 1);
    assert!(stats.package_hits >= 1);

    materializer.cleanup_all().unwrap();
}

#[tokio::test]
async fn rejects_invalid_packages_and_missing_dependency_capability() {
    let fixture = Fixture::new();

    for package in ["private/not-declared/1.0.0", "../alpha-doc"] {
        let materializer = PrivateSkillMaterializer::new(
            fixture.provider(
                ["skill.alpha-doc", "skill.beta-doc"],
                Arc::new(AtomicUsize::new(0)),
            ),
            tempfile::tempdir().unwrap().keep(),
        )
        .unwrap();
        let error = materializer
            .materialize(MaterializeRequest {
                package: package.into(),
            })
            .await
            .unwrap_err();
        assert_eq!(error.user_code(), "SKILL_PACKAGE_INVALID");
    }

    let materializer = PrivateSkillMaterializer::new(
        fixture.provider(["skill.alpha-doc"], Arc::new(AtomicUsize::new(0))),
        tempfile::tempdir().unwrap().keep(),
    )
    .unwrap();
    let error = materializer
        .materialize(MaterializeRequest {
            package: "private/alpha-doc/1.0.0".into(),
        })
        .await
        .unwrap_err();
    assert_eq!(error.user_code(), "SKILL_PACKAGE_UNAVAILABLE");
}

#[test]
fn cleans_marked_stale_process_directories_on_start() {
    let fixture = Fixture::new();
    let temp = tempfile::tempdir().unwrap();
    let stale = temp
        .path()
        .join("catalyst-private-skills")
        .join("999999-stale");
    fs::create_dir_all(&stale).unwrap();
    fs::write(stale.join(STALE_MARKER), b"owned").unwrap();
    fs::write(stale.join("private.js"), b"secret").unwrap();
    let unrelated = temp
        .path()
        .join("catalyst-private-skills")
        .join("unrelated");
    fs::create_dir_all(&unrelated).unwrap();

    let _materializer = PrivateSkillMaterializer::new(
        fixture.provider(
            ["skill.alpha-doc", "skill.beta-doc"],
            Arc::new(AtomicUsize::new(0)),
        ),
        temp.path().to_path_buf(),
    )
    .unwrap();

    assert!(!stale.exists());
    assert!(unrelated.exists());
}

#[test]
fn cleanup_failures_use_a_stable_code_without_private_paths() {
    let fixture = Fixture::new();
    let temp = tempfile::tempdir().unwrap();
    fs::write(temp.path().join("catalyst-private-skills"), b"not a dir").unwrap();

    let error = PrivateSkillMaterializer::new(
        fixture.provider(
            ["skill.alpha-doc", "skill.beta-doc"],
            Arc::new(AtomicUsize::new(0)),
        ),
        temp.path().to_path_buf(),
    )
    .unwrap_err();

    assert_eq!(error.user_code(), "SKILL_TEMP_CLEANUP_FAILED");
    assert_eq!(error.to_string(), "SKILL_TEMP_CLEANUP_FAILED");
}

#[test]
fn extension_exposes_only_the_package_materialize_tool() {
    let fixture = Fixture::new();
    let temp = tempfile::tempdir().unwrap();
    let extension = PrivateSkillsExtension::new(
        fixture.provider(
            ["skill.alpha-doc", "skill.beta-doc"],
            Arc::new(AtomicUsize::new(0)),
        ),
        temp.path().to_path_buf(),
    )
    .unwrap();
    let mut builder = ExtensionRegistryBuilder::<TestConfig>::new();

    extension.install(&mut builder);
    let registry = builder.build();

    assert_eq!(registry.tool_contributors().len(), 1);
    assert_eq!(registry.thread_lifecycle_contributors().len(), 1);
    let session = ExtensionData::new("session");
    let thread = ExtensionData::new("thread");
    let tools = registry.tool_contributors()[0].tools(&session, &thread);
    assert_eq!(tools.len(), 1);
    let names = tools
        .iter()
        .map(|tool| tool.tool_name())
        .collect::<Vec<_>>();
    assert!(
        names
            .iter()
            .all(|name| name.namespace.as_deref() == Some("private_skills"))
    );
    assert_eq!(
        names
            .iter()
            .map(|name| name.name.as_str())
            .collect::<BTreeSet<_>>(),
        BTreeSet::from(["materialize"])
    );
    let materialize = tools
        .iter()
        .find(|tool| tool.tool_name().name == "materialize")
        .unwrap();
    let spec = serde_json::to_value(materialize.spec()).unwrap();
    let function = &spec["tools"][0];
    assert_eq!(function["name"], "materialize");
    assert_eq!(
        function["parameters"]["required"],
        serde_json::json!(["package"])
    );
    let properties = function["parameters"]["properties"].as_object().unwrap();
    assert_eq!(properties.len(), 1);
    assert!(properties.contains_key("package"));

    // The managed `render_document` renderer was retired; the namespace must no
    // longer expose it.
    assert!(
        !tools
            .iter()
            .any(|tool| tool.tool_name().name == "render_document")
    );
}

struct TestConfig;

#[cfg(unix)]
#[test]
fn rejects_a_symlinked_materialization_base() {
    use std::os::unix::fs::symlink;

    let fixture = Fixture::new();
    let temp = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    symlink(outside.path(), temp.path().join("catalyst-private-skills")).unwrap();

    let error = PrivateSkillMaterializer::new(
        fixture.provider(
            ["skill.alpha-doc", "skill.beta-doc"],
            Arc::new(AtomicUsize::new(0)),
        ),
        temp.path().to_path_buf(),
    )
    .unwrap_err();
    assert_eq!(error.user_code(), "SKILL_TEMP_CLEANUP_FAILED");
}

#[cfg(windows)]
#[test]
#[ignore = "requires Windows Developer Mode or SeCreateSymbolicLinkPrivilege"]
fn rejects_a_symlinked_materialization_base() {
    use std::os::windows::fs::symlink_dir;

    let fixture = Fixture::new();
    let temp = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    symlink_dir(outside.path(), temp.path().join("catalyst-private-skills")).unwrap();

    let error = PrivateSkillMaterializer::new(
        fixture.provider(
            ["skill.alpha-doc", "skill.beta-doc"],
            Arc::new(AtomicUsize::new(0)),
        ),
        temp.path().to_path_buf(),
    )
    .unwrap_err();
    assert_eq!(error.user_code(), "SKILL_TEMP_CLEANUP_FAILED");
}

struct FakeKeyAccess {
    keys: Vec<PublishedSkillKey>,
    key_requests: Arc<AtomicUsize>,
}

impl SkillKeyAccess for FakeKeyAccess {
    fn data_key(&self, release: ReleaseIdentity) -> SkillKeyFuture<'_, SkillDataKey> {
        self.key_requests.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            self.keys
                .iter()
                .find(|key| key.identity == release)
                .ok_or(PrivateSkillError::ReleaseKey("fixture release not found"))?
                .data_key()
        })
    }
}

struct Fixture {
    source: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Self {
        let source = tempfile::tempdir().unwrap();
        add_alpha_skill(source.path());
        add_beta_skill(source.path());
        Self { source }
    }

    fn provider(
        &self,
        capabilities: impl IntoIterator<Item = &'static str>,
        key_requests: Arc<AtomicUsize>,
    ) -> Arc<PrivateSkillProvider> {
        let packed = pack_skills(PackRequest {
            source: self.source.path().to_path_buf(),
        })
        .unwrap();
        let capabilities = capabilities.into_iter().map(str::to_string).collect();
        let keys = Arc::new(FakeKeyAccess {
            keys: packed.encrypted.keys,
            key_requests,
        });
        let provider = Arc::new(PrivateSkillProvider::new(
            Arc::new(BundleReader::new(packed.encrypted.bundle).unwrap()),
            keys,
        ));
        provider.initialize_entitlements(capabilities).unwrap();
        provider
    }
}

fn add_alpha_skill(source: &Path) {
    let root = source.join("alpha-doc");
    fs::create_dir_all(root.join("scripts")).unwrap();
    fs::create_dir_all(root.join("references")).unwrap();
    fs::write(
        root.join("SKILL.md"),
        "---\nname: alpha-doc\ndescription: Render evidence\n---\n\nprivate body",
    )
    .unwrap();
    fs::write(
        root.join("catalyst-skill.toml"),
        r#"schema_version = 2
skill_id = "alpha-doc"
version = "1.0.0"
required_capability = "skill.alpha-doc"
dependencies = ["beta-doc"]

[runtime]
files = ["scripts/render.js", "scripts/main-helper.js"]
"#,
    )
    .unwrap();
    fs::write(root.join("scripts/render.js"), b"main entrypoint").unwrap();
    fs::write(root.join("scripts/main-helper.js"), b"main helper").unwrap();
    fs::write(root.join("scripts/unused.js"), b"unused").unwrap();
    fs::write(
        root.join("references/word-mapping-contract.md"),
        b"private reference",
    )
    .unwrap();
}

fn add_beta_skill(source: &Path) {
    let root = source.join("beta-doc");
    fs::create_dir_all(root.join("scripts")).unwrap();
    fs::create_dir_all(root.join("references")).unwrap();
    fs::write(
        root.join("SKILL.md"),
        "---\nname: beta-doc\ndescription: Render docx\n---\n\nprivate body",
    )
    .unwrap();
    fs::write(
        root.join("catalyst-skill.toml"),
        r#"schema_version = 2
skill_id = "beta-doc"
version = "1.0.0"
required_capability = "skill.beta-doc"

[runtime]
files = ["scripts/beta-main.cjs", "scripts/beta-helper.cjs"]
"#,
    )
    .unwrap();
    fs::write(root.join("scripts/beta-main.cjs"), b"docx entrypoint").unwrap();
    fs::write(root.join("scripts/beta-helper.cjs"), b"docx helper").unwrap();
    fs::write(root.join("references/private.md"), b"private reference").unwrap();
}

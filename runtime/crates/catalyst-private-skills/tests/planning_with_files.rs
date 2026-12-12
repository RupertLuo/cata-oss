use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use catalyst_package_catalog::PackageExposure;
use catalyst_private_skills::BundleReader;
use catalyst_private_skills::MaterializeRequest;
use catalyst_private_skills::PackRequest;
use catalyst_private_skills::PackageCatalogFile;
use catalyst_private_skills::PrivateSkillError;
use catalyst_private_skills::PrivateSkillManifest;
use catalyst_private_skills::PrivateSkillMaterializer;
use catalyst_private_skills::PrivateSkillProvider;
use catalyst_private_skills::PublishedSkillKey;
use catalyst_private_skills::ReleaseIdentity;
use catalyst_private_skills::SkillDataKey;
use catalyst_private_skills::SkillKeyAccess;
use catalyst_private_skills::SkillKeyFuture;
use catalyst_private_skills::pack_skills;

const SKILL_ID: &str = "planning-with-files";
const CAPABILITY: &str = "skill.planning-with-files";
const VERSION: &str = "1.0.0";
const SCRIPT: &str = "scripts/pwf.mjs";
const TEMPLATES: [&str; 3] = [
    "templates/findings.md",
    "templates/progress.md",
    "templates/task_plan.md",
];
const RUNTIME_FILES: [&str; 5] = ["LICENSE", SCRIPT, TEMPLATES[0], TEMPLATES[1], TEMPLATES[2]];

fn skill_root() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../skills")
        .join(SKILL_ID)
}

#[test]
fn planning_with_files_is_a_user_visible_private_skill() {
    let root = skill_root();
    let manifest = PrivateSkillManifest::load(&root).unwrap();
    assert_eq!(manifest.skill_id, SKILL_ID);
    assert_eq!(manifest.version, VERSION);
    assert_eq!(manifest.required_capability, CAPABILITY);
    assert!(manifest.dependencies.is_empty());
    assert_eq!(manifest.runtime.files, RUNTIME_FILES);

    let catalog = PackageCatalogFile::parse(include_str!("../../../skills/catalog.toml")).unwrap();
    let package = catalog.get(SKILL_ID).unwrap();
    assert_eq!(package.exposure, PackageExposure::User);
}

#[tokio::test]
async fn packaged_runtime_materializes_and_creates_a_valid_task() {
    let package_source = tempfile::tempdir().unwrap();
    copy_tree(&skill_root(), &package_source.path().join(SKILL_ID));

    let packed = pack_skills(PackRequest {
        source: package_source.path().to_path_buf(),
    })
    .unwrap();
    let keys = Arc::new(FakeKeyAccess {
        keys: packed.encrypted.keys,
    });
    let provider = Arc::new(PrivateSkillProvider::new(
        Arc::new(BundleReader::new(packed.encrypted.bundle).unwrap()),
        keys,
    ));
    provider
        .initialize_entitlements(BTreeSet::from([CAPABILITY.to_string()]))
        .unwrap();

    let temp = tempfile::tempdir().unwrap();
    let materializer = PrivateSkillMaterializer::new(provider, temp.path().to_path_buf()).unwrap();
    let materialized = materializer
        .materialize(MaterializeRequest {
            package: format!("private/{SKILL_ID}/{VERSION}"),
        })
        .await
        .unwrap();

    let materialized_package = &materialized.root;
    let actual_files = walkdir::WalkDir::new(&materialized_package)
        .into_iter()
        .map(Result::unwrap)
        .filter(|entry| entry.file_type().is_file())
        .map(|entry| {
            entry
                .path()
                .strip_prefix(&materialized_package)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/")
        })
        .collect::<BTreeSet<_>>();
    assert_eq!(
        actual_files,
        RUNTIME_FILES.into_iter().map(str::to_string).collect()
    );
    for path in RUNTIME_FILES {
        assert_eq!(
            fs::read(materialized_package.join(path)).unwrap(),
            fs::read(skill_root().join(path)).unwrap(),
            "materialized {path} must match the packaged source"
        );
    }

    let workspace = tempfile::tempdir().unwrap();
    let created = Command::new("node")
        .arg(materialized.root.join(SCRIPT))
        .args(["create", "--workspace"])
        .arg(workspace.path())
        .args(["--name", "Private integration"])
        .output()
        .unwrap();
    assert!(
        created.status.success(),
        "create failed: {}",
        String::from_utf8_lossy(&created.stderr)
    );
    let stdout = String::from_utf8(created.stdout).unwrap();
    let task_id = stdout
        .lines()
        .find_map(|line| line.strip_prefix("Created task: "))
        .unwrap();

    let checked = Command::new("node")
        .arg(materialized.root.join(SCRIPT))
        .args(["check", "--workspace"])
        .arg(workspace.path())
        .args(["--task", task_id])
        .output()
        .unwrap();
    assert!(
        checked.status.success(),
        "check failed: {}",
        String::from_utf8_lossy(&checked.stderr)
    );
    assert!(
        String::from_utf8(checked.stdout)
            .unwrap()
            .contains("is valid (0/2 phases complete)")
    );
}

struct FakeKeyAccess {
    keys: Vec<PublishedSkillKey>,
}

impl SkillKeyAccess for FakeKeyAccess {
    fn data_key(&self, release: ReleaseIdentity) -> SkillKeyFuture<'_, SkillDataKey> {
        Box::pin(async move {
            self.keys
                .iter()
                .find(|key| key.identity == release)
                .ok_or(PrivateSkillError::ReleaseKey("fixture release not found"))?
                .data_key()
        })
    }
}

fn copy_tree(source: &Path, destination: &Path) {
    fs::create_dir_all(destination).unwrap();
    for entry in fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let target = destination.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_tree(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

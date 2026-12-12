use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::path::PathBuf;

use catalyst_private_skills::PackageCatalogFile;
use catalyst_private_skills::PrivateSkillManifest;
use catalyst_private_skills::PublicSkillMetadata;
use walkdir::WalkDir;

const FORBIDDEN_RUNTIME_REFERENCES: &[&str] = &[
    "evidencefs",
    "evidence_fs",
    "evidence-fs",
    "source_atom_id",
    "evidence_atom",
    "/prooflow/",
    "ib_tool_",
    "d:\\projects\\ib-tools",
    "catalyst_app_data",
];

#[test]
fn every_ib_skill_has_an_exact_private_manifest() {
    let root = skills_root();
    let catalog =
        PackageCatalogFile::parse(&fs::read_to_string(root.join("catalog.toml")).unwrap()).unwrap();
    let packages = catalog.iter().collect::<Vec<_>>();
    let targets = packages
        .iter()
        .map(|package| package.id.as_str())
        .collect::<BTreeSet<_>>();
    assert_eq!(
        targets.len(),
        packages.len(),
        "duplicate private catalog target"
    );
    let mut manifests = BTreeMap::new();

    for package in packages {
        let skill_root = root.join(&package.path);
        assert!(
            skill_root.is_dir(),
            "missing Skill directory: {}",
            package.id
        );
        assert!(
            skill_root.join("catalyst-skill.toml").is_file(),
            "missing private manifest: {}",
            package.id
        );
        let skill_md = fs::read_to_string(skill_root.join("SKILL.md")).unwrap();
        let (public, _) = PublicSkillMetadata::parse(&skill_md)
            .unwrap_or_else(|error| panic!("{} has invalid public metadata: {error}", package.id));
        let manifest = PrivateSkillManifest::load(&skill_root).unwrap();
        assert_eq!(public.name, package.id);
        assert_eq!(manifest.skill_id, package.id);
        assert_eq!(
            manifest.required_capability,
            format!("skill.{}", package.id)
        );
        assert!(
            manifests
                .insert(manifest.skill_id.clone(), manifest)
                .is_none(),
            "duplicate private manifest identity"
        );
    }

    for manifest in manifests.values() {
        for dependency in &manifest.dependencies {
            let dependency_root = root.join(dependency);
            let dependency_manifest =
                PrivateSkillManifest::load(&dependency_root).unwrap_or_else(|_| {
                    panic!(
                        "{} dependency `{dependency}` must resolve to a private Skill manifest",
                        manifest.skill_id
                    )
                });
            assert_eq!(
                dependency_manifest.skill_id, *dependency,
                "{} dependency `{dependency}` resolved to the wrong private Skill manifest",
                manifest.skill_id,
            );
        }
    }
}

#[test]
fn migrated_skill_sources_do_not_reference_retired_ib_runtime_contracts() {
    let root = skills_root();
    let catalog =
        PackageCatalogFile::parse(&fs::read_to_string(root.join("catalog.toml")).unwrap()).unwrap();
    let text_extensions = BTreeSet::from([
        "cjs", "go", "java", "js", "jsx", "mjs", "php", "ps1", "py", "rb", "sh", "ts", "tsx",
    ]);

    for package in catalog.iter() {
        let skill_root = root.join(&package.path);
        for file in WalkDir::new(&skill_root).follow_links(false) {
            let file = file.unwrap();
            if !file.file_type().is_file()
                || !file
                    .path()
                    .extension()
                    .and_then(|extension| extension.to_str())
                    .is_some_and(|extension| text_extensions.contains(extension))
            {
                continue;
            }
            let Ok(contents) = fs::read_to_string(file.path()) else {
                continue;
            };
            let normalized = contents.to_ascii_lowercase();
            for forbidden in FORBIDDEN_RUNTIME_REFERENCES {
                assert!(
                    !normalized.contains(forbidden),
                    "{} contains retired runtime reference `{forbidden}`",
                    relative(&root, file.path())
                );
            }
        }
    }
}

#[test]
fn every_ready_skill_referenced_script_is_declared_for_private_materialization() {
    let root = skills_root();
    let catalog =
        PackageCatalogFile::parse(&fs::read_to_string(root.join("catalog.toml")).unwrap()).unwrap();
    let script_extensions = BTreeSet::from(["cjs", "js", "mjs", "ps1", "py", "sh"]);

    for package in catalog.iter() {
        let skill_root = root.join(&package.path);
        let skill_body = fs::read_to_string(skill_root.join("SKILL.md")).unwrap();
        let manifest = PrivateSkillManifest::load(&skill_root).unwrap();
        for file in WalkDir::new(&skill_root).follow_links(false) {
            let file = file.unwrap();
            if !file.file_type().is_file()
                || !file
                    .path()
                    .extension()
                    .and_then(|extension| extension.to_str())
                    .is_some_and(|extension| script_extensions.contains(extension))
            {
                continue;
            }
            let path = relative(&skill_root, file.path());
            let is_runtime_entrypoint = ["scripts/", "runtime/", "core/", "eval-viewer/"]
                .iter()
                .any(|prefix| path.starts_with(prefix));
            if is_runtime_entrypoint && skill_body.contains(&path) {
                assert!(
                    manifest.runtime.files.contains(&path),
                    "{} references undeclared private runtime script `{path}`",
                    package.id
                );
            }
        }
    }
}

#[test]
fn browser_skill_uses_native_catalyst_tools_instead_of_legacy_repo_scripts() {
    let skill = fs::read_to_string(skills_root().join("browser-automation/SKILL.md")).unwrap();
    assert!(skill.contains("catalyst_web.run"));
    for retired in [
        "scripts/browser.mjs",
        "scripts/search.mjs",
        "scripts/catalyst-agent-tool.mjs",
        "tools/opencli/",
        "tools/search/",
    ] {
        assert!(
            !skill.contains(retired),
            "browser Skill still references retired repo script `{retired}`"
        );
    }
}

fn skills_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("skills")
        .canonicalize()
        .unwrap()
}

fn relative(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap()
        .to_string_lossy()
        .replace('\\', "/")
}

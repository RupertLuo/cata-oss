use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::path::PathBuf;

use catalyst_package_catalog::{PackageExposure, PackageKind};
use catalyst_private_skills::PackageCatalogFile;

#[test]
fn parse_catalog_does_not_require_package_filesystem_access() {
    let catalog = PackageCatalogFile::parse(&one_package("catalyst"))
        .expect("metadata-only consumers should parse the embedded catalog");

    assert_eq!(catalog.len(), 1);
    assert_eq!(catalog.get("research").unwrap().origin, "catalyst");
}

const PRIVATE_MANIFEST: &str = r#"
schema_version = 2
skill_id = "research"
version = "1.0.0"
required_capability = "skill.research"
"#;

fn create_package(root: &Path, id: &str, private_manifest: Option<&str>) {
    let package = root.join(id);
    fs::create_dir_all(&package).unwrap();
    fs::write(package.join("SKILL.md"), "---\nname: fixture\n---\n").unwrap();
    if let Some(manifest) = private_manifest {
        fs::write(package.join("catalyst-skill.toml"), manifest).unwrap();
    }
}

fn one_package(origin: &str) -> String {
    format!(
        r#"
schema_version = 1

[[packages]]
id = "research"
path = "research"
kind = "skill"
origin = "{origin}"
exposure = "user"
"#
    )
}

fn assert_invalid(root: &Path, contents: &str, expected: &str) {
    let error = PackageCatalogFile::load(root, contents).unwrap_err();
    assert!(
        error.to_string().contains(expected),
        "expected `{expected}` in `{error}`"
    );
}

#[test]
fn parser_accepts_exact_kebab_case_values_and_rejects_unknown_fields() {
    let temp = tempfile::tempdir().unwrap();
    create_package(temp.path(), "research", Some(PRIVATE_MANIFEST));

    let catalog = PackageCatalogFile::load(temp.path(), &one_package("catalyst")).unwrap();
    let package = catalog.get("research").unwrap();
    assert_eq!(package.kind, PackageKind::Skill);
    assert_eq!(package.exposure, PackageExposure::User);

    assert_invalid(
        temp.path(),
        &format!("{}\nunknown = true\n", one_package("catalyst")),
        "unknown field",
    );
}

#[test]
fn parser_rejects_retired_expert_team_kind() {
    let error = PackageCatalogFile::parse(
        r#"
schema_version = 1

[[packages]]
id = "research-team"
path = "research-team"
kind = "expert-team"
origin = "catalyst"
exposure = "user"
"#,
    )
    .unwrap_err();

    assert!(
        error.to_string().contains("unknown variant `expert-team`"),
        "expected retired package kind to be rejected, got `{error}`"
    );
}

#[test]
fn parser_rejects_retired_team_only_exposure() {
    let error = PackageCatalogFile::parse(
        r#"
schema_version = 1

[[packages]]
id = "research"
path = "research"
kind = "skill"
origin = "catalyst"
exposure = "team-only"
"#,
    )
    .unwrap_err();

    assert!(
        error.to_string().contains("unknown variant `team-only`"),
        "expected retired exposure to be rejected, got `{error}`"
    );
}

#[test]
fn parser_rejects_a_missing_directory_or_a_missing_private_manifest() {
    let missing_root = tempfile::tempdir().unwrap();
    assert_invalid(
        missing_root.path(),
        &one_package("catalyst"),
        "package directory",
    );

    // Cataloging is what makes a package private, so an entry without a release manifest is a
    // mistake rather than a second delivery kind.
    let no_manifest = tempfile::tempdir().unwrap();
    create_package(no_manifest.path(), "research", None);
    assert_invalid(
        no_manifest.path(),
        &one_package("catalyst"),
        "catalyst-skill.toml",
    );
}

#[test]
fn parser_rejects_private_manifest_identity_mismatches() {
    let temp = tempfile::tempdir().unwrap();
    create_package(
        temp.path(),
        "research",
        Some(&PRIVATE_MANIFEST.replace("skill_id = \"research\"", "skill_id = \"other\"")),
    );

    assert_invalid(
        temp.path(),
        &one_package("catalyst"),
        "does not match package id",
    );
}

#[test]
fn root_catalog_covers_all_packaged_skills_and_data_sync_shadows() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../skills");
    let contents = fs::read_to_string(root.join("catalog.toml")).unwrap();
    let catalog = PackageCatalogFile::load(&root, &contents).unwrap();
    let skill_directory_ids = fs::read_dir(&root)
        .unwrap()
        .map(|entry| entry.unwrap())
        .filter(|entry| {
            entry.file_type().unwrap().is_dir()
                && !entry.file_name().to_string_lossy().starts_with('_')
        })
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect::<BTreeSet<_>>();
    let catalog_skill_ids = catalog
        .iter()
        .filter(|package| {
            matches!(
                package.kind,
                PackageKind::Skill | PackageKind::InternalSkill
            )
        })
        .map(|package| package.id.clone())
        .collect::<BTreeSet<_>>();

    let data_sync_shadows = BTreeSet::<String>::new();
    assert_eq!(skill_directory_ids, &catalog_skill_ids | &data_sync_shadows);
    for id in &data_sync_shadows {
        assert!(root.join(id).join("SKILL.md").is_file());
        assert!(!root.join(id).join("catalyst-skill.toml").exists());
    }
    // Public Skills are not cataloged at all any more — they ship from `public-skills/` as a
    // Runtime asset — so "every entry is private" is now structural rather than a field value.
    for package in catalog.iter() {
        assert!(
            root.join(&package.path)
                .join("catalyst-skill.toml")
                .is_file(),
            "cataloged package `{}` must be private",
            package.id
        );
    }

    assert!(catalog.iter().all(|package| package.origin == "catalyst"));
}

/// `reserved` is the exposure a product surface owns, and it has to behave unlike `internal`.
///
/// PPT Pro pins `catalyst-ppt-pro` for every turn in its own threads, and it finds the deployed
/// version by looking the package up in the capability catalog. `internal` drops a package from
/// that catalog, so marking it internal would hide it from the user *and* take PPT Pro down with
/// it. `reserved` keeps it catalogued while telling every list to leave it out.
#[test]
fn reserved_packages_stay_in_the_catalog_but_out_of_the_model_s_list() {
    let catalog = PackageCatalogFile::parse(
        r#"
schema_version = 2

packages = [
  { id = "shown", path = "shown", kind = "skill", origin = "catalyst", exposure = "user" },
  { id = "owned", path = "owned", kind = "skill", origin = "catalyst", exposure = "reserved" },
  { id = "gone", path = "gone", kind = "skill", origin = "catalyst", exposure = "internal" },
]
"#,
    )
    .expect("reserved is a valid exposure");

    assert_eq!(catalog.len(), 3, "reserved is still a catalogued package");
    assert_eq!(
        catalog.get("owned").map(|package| package.exposure),
        Some(PackageExposure::Reserved),
    );
    assert!(
        PackageExposure::User.is_listed_for_the_model(),
        "an ordinary skill is listed"
    );
    for hidden in [PackageExposure::Reserved, PackageExposure::Internal] {
        assert!(
            !hidden.is_listed_for_the_model(),
            "{hidden:?} must not reach the model's skills list"
        );
    }
}

/// The shipped catalog is the contract PPT Pro relies on, so assert it directly.
#[test]
fn the_shipped_catalog_exposes_ppt_pro_to_ordinary_chat() {
    let catalog = PackageCatalogFile::parse(include_str!("../../../skills/catalog.toml"))
        .expect("the shipped catalog parses");

    let ppt_pro = catalog
        .get("catalyst-ppt-pro")
        .expect("PPT Pro resolves this package by id, so it must stay catalogued");
    assert_eq!(ppt_pro.exposure, PackageExposure::User);
    assert!(
        !catalyst_private_skills::skills_hidden_from_the_model().contains("catalyst-ppt-pro"),
        "ordinary chat must be able to load the same Skill"
    );
}

//! Public Skills live in their own source tree.
//!
//! They used to sit in `skills/` alongside the private ones, told apart by a `delivery` field in
//! `catalog.toml`. That field existed only because the two kinds shared a directory: nothing read
//! it except code filtering public packages back out. Separating the trees removed the field, and
//! these tests hold the separation in place — a public Skill that drifts back into `skills/` would
//! be packed into the encrypted bundle and demand a capability nobody can be granted.

use std::fs;
use std::path::PathBuf;

use catalyst_private_skills::PackageCatalogFile;
use catalyst_private_skills::PublicSkillMetadata;
use walkdir::WalkDir;

const PUBLIC_SKILLS: [&str; 1] = ["fireworks-tech-graph"];

fn repository_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn load_private_catalog() -> (PathBuf, catalyst_package_catalog::PackageCatalog) {
    let skills_root = repository_root().join("skills");
    let catalog = PackageCatalogFile::load(
        &skills_root,
        &fs::read_to_string(skills_root.join("catalog.toml")).unwrap(),
    )
    .unwrap();
    (skills_root, catalog)
}

#[test]
fn public_skills_ship_from_their_own_tree_and_carry_no_private_manifest() {
    let root = repository_root().join("public-skills");

    for skill_id in PUBLIC_SKILLS {
        let skill_root = root.join(skill_id);
        assert!(
            skill_root.join("SKILL.md").is_file(),
            "{skill_id} must be a Skill directory"
        );
        assert!(
            skill_root.join("LICENSE").is_file(),
            "{skill_id} ships in the clear and must carry its licence"
        );
        // A private manifest here would be silently ignored: nothing packs this tree.
        assert!(
            !skill_root.join("catalyst-skill.toml").exists(),
            "{skill_id} must not declare a private release manifest"
        );

        let skill_md = fs::read_to_string(skill_root.join("SKILL.md")).unwrap();
        let (metadata, _) = PublicSkillMetadata::parse(&skill_md).unwrap();
        assert_eq!(metadata.name, skill_id);

        // The Runtime asset is unpacked into `$CODEX_HOME/skills`; a symlink would either dangle
        // there or point outside the Skill.
        for entry in WalkDir::new(&skill_root) {
            let entry = entry.unwrap();
            assert!(
                !entry.file_type().is_symlink(),
                "{skill_id} contains symlink: {}",
                entry.path().display()
            );
        }
    }
}

#[test]
fn the_private_catalog_does_not_mention_public_skills() {
    let (skills_root, catalog) = load_private_catalog();

    for skill_id in PUBLIC_SKILLS {
        assert!(
            catalog.get(skill_id).is_none(),
            "{skill_id} is public and must not be cataloged as a private package"
        );
        assert!(
            !skills_root.join(skill_id).exists(),
            "{skill_id} must not live in the private Skill tree"
        );
    }
}

/// The catalog lost its delivery axis, so the invariant that used to be a field value is now
/// structural: every entry must be a private package.
#[test]
fn every_cataloged_package_is_private() {
    let (skills_root, catalog) = load_private_catalog();

    for package in catalog.iter() {
        assert!(
            skills_root
                .join(&package.path)
                .join("catalyst-skill.toml")
                .is_file(),
            "cataloged package `{}` must carry a private release manifest",
            package.id
        );
    }
}

/// The installer copies whole directories into `$CODEX_HOME/skills`, so a stray folder here would
/// become a broken Skill entry in every session.
///
/// Deliberately not a fixed roster: adding a public Skill is meant to be dropping a directory here
/// and nothing else, and a list to update would put the registration step straight back.
#[test]
fn the_public_tree_holds_only_skill_directories() {
    let root = repository_root().join("public-skills");
    let mut found = 0;
    for entry in fs::read_dir(&root).unwrap() {
        let entry = entry.unwrap();
        let path = entry.path();
        if path
            .file_name()
            .is_some_and(|name| name == ".catalyst-retired-skills.json")
        {
            continue;
        }
        assert!(
            path.is_dir(),
            "unexpected file in the public Skill tree: {}",
            path.display()
        );
        assert!(
            path.join("SKILL.md").is_file(),
            "{} is not a Skill directory",
            path.display()
        );
        assert!(
            !path.join("catalyst-skill.toml").exists(),
            "{} declares a private manifest nothing will read",
            path.display()
        );
        found += 1;
    }
    assert!(found > 0, "the public Skill tree must not be empty");
}

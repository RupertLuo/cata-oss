use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

use catalyst_private_skills::PrivateSkillError;
use catalyst_private_skills::PrivateSkillManifest;
use catalyst_private_skills::PublicSkillMetadata;

const SKILL_MD: &str = "---\nname: evidence-draft\ndescription: Draft with evidence\nmetadata:\n  short-description: Evidence draft\n---\n\n# Secret body\n";

const MANIFEST: &str = r#"
schema_version = 2
skill_id = "evidence-draft"
version = "1.0.0"
required_capability = "skill.evidence-draft"

[runtime]
files = ["assets/docx-profile.yaml", "assets/base.docx", "scripts/render.js"]
"#;

#[test]
fn parses_public_metadata_and_private_runtime_manifest() {
    let fixture = Fixture::new(SKILL_MD, MANIFEST);

    let manifest = PrivateSkillManifest::load(fixture.root()).unwrap();
    assert_eq!(manifest.skill_id, "evidence-draft");
    assert_eq!(
        manifest.runtime.files,
        [
            "assets/docx-profile.yaml",
            "assets/base.docx",
            "scripts/render.js"
        ]
    );

    let (public, body) = PublicSkillMetadata::parse(&fixture.skill_md()).unwrap();
    assert_eq!(public.name, "evidence-draft");
    assert_eq!(public.description, "Draft with evidence");
    assert_eq!(public.short_description.as_deref(), Some("Evidence draft"));
    assert_eq!(body, "# Secret body\n");
}

#[test]
fn parses_dependencies_in_canonical_order() {
    let fixture = Fixture::new(
        SKILL_MD,
        r#"
schema_version = 2
skill_id = "evidence-draft"
version = "1.0.0"
required_capability = "skill.evidence-draft"
dependencies = ["source-review", "citation-check"]
"#,
    );

    let manifest = PrivateSkillManifest::load(fixture.root()).unwrap();

    assert_eq!(
        manifest.dependencies,
        BTreeSet::from(["citation-check".to_string(), "source-review".to_string()])
    );
    let canonical = toml::to_string(&manifest).unwrap();
    assert!(canonical.contains("dependencies = [\"citation-check\", \"source-review\"]"));
}

#[test]
fn rejects_duplicate_dependencies_without_silently_deduplicating() {
    let fixture = Fixture::new(
        SKILL_MD,
        r#"
schema_version = 2
skill_id = "evidence-draft"
version = "1.0.0"
required_capability = "skill.evidence-draft"
dependencies = ["citation-check", "citation-check"]
"#,
    );

    let error = PrivateSkillManifest::load(fixture.root()).unwrap_err();

    assert!(matches!(error, PrivateSkillError::Manifest(_)));
    assert!(
        error
            .to_string()
            .contains("duplicate dependency `citation-check`")
    );
}

#[test]
fn rejects_self_and_invalid_dependencies() {
    for (dependency, reason) in [
        ("evidence-draft", "must not depend on itself"),
        (
            "invalid:child",
            "dependency contains unsupported characters",
        ),
    ] {
        let manifest = format!(
            r#"
schema_version = 2
skill_id = "evidence-draft"
version = "1.0.0"
required_capability = "skill.evidence-draft"
dependencies = ["{dependency}"]
"#
        );
        let fixture = Fixture::new(SKILL_MD, &manifest);

        let error = PrivateSkillManifest::load(fixture.root()).unwrap_err();

        assert!(matches!(error, PrivateSkillError::Manifest(_)));
        assert!(error.to_string().contains(reason), "{error}");
    }
}

#[test]
fn rejects_missing_manifest_fields() {
    let fixture = Fixture::new(
        SKILL_MD,
        r#"
schema_version = 2
skill_id = "evidence-draft"
version = "1.0.0"
"#,
    );

    assert!(PrivateSkillManifest::load(fixture.root()).is_err());
}

#[test]
fn rejects_retired_schema_version_one() {
    let fixture = Fixture::new(
        SKILL_MD,
        &MANIFEST.replace("schema_version = 2", "schema_version = 1"),
    );

    let error = PrivateSkillManifest::load(fixture.root()).unwrap_err();

    assert!(error.to_string().contains("schema_version must be 2"));
}

#[test]
fn rejects_unknown_public_metadata() {
    for skill_md in [
        "---\nname: demo\ndescription: Demo\ninternal-rule: secret\n---\nBody\n",
        "---\nname: demo\ndescription: Demo\nmetadata:\n  short-description: Short\n  private-note: secret\n---\nBody\n",
    ] {
        assert!(PublicSkillMetadata::parse(skill_md).is_err());
    }
}

#[test]
fn rejects_the_retired_runtime_scripts_shape() {
    let fixture = Fixture::new(
        SKILL_MD,
        r#"
schema_version = 2
skill_id = "evidence-draft"
version = "1.0.0"
required_capability = "skill.evidence-draft"

[runtime.scripts."scripts/render.js"]
files = []
packages = []
"#,
    );

    assert!(PrivateSkillManifest::load(fixture.root()).is_err());
}

#[test]
fn rejects_absolute_runtime_paths() {
    let absolute = std::env::temp_dir()
        .join("outside.js")
        .to_string_lossy()
        .replace('\\', "/");
    let manifest = format!(
        r#"
schema_version = 2
skill_id = "evidence-draft"
version = "1.0.0"
required_capability = "skill.evidence-draft"

[runtime]
files = ["{absolute}"]
"#
    );
    let fixture = Fixture::new(SKILL_MD, &manifest);

    assert!(PrivateSkillManifest::load(fixture.root()).is_err());
}

#[test]
fn rejects_parent_components() {
    let fixture = Fixture::new(
        SKILL_MD,
        r#"
schema_version = 2
skill_id = "evidence-draft"
version = "1.0.0"
required_capability = "skill.evidence-draft"

[runtime]
files = ["scripts/../render.js"]
"#,
    );

    assert!(PrivateSkillManifest::load(fixture.root()).is_err());
}

#[test]
fn rejects_runtime_file_outside_skill_root() {
    let fixture = Fixture::new(
        SKILL_MD,
        r#"
schema_version = 2
skill_id = "evidence-draft"
version = "1.0.0"
required_capability = "skill.evidence-draft"

[runtime]
files = ["../outside.docx"]
"#,
    );

    assert!(PrivateSkillManifest::load(fixture.root()).is_err());
}

#[test]
fn rejects_path_like_ids_and_invalid_versions() {
    for manifest in [
        MANIFEST.replace("evidence-draft\"\nversion", "../evidence\"\nversion"),
        MANIFEST.replace("version = \"1.0.0\"", "version = \"latest\""),
        MANIFEST.replace("skill.evidence-draft", "skill/evidence-draft"),
    ] {
        let fixture = Fixture::new(SKILL_MD, &manifest);
        assert!(PrivateSkillManifest::load(fixture.root()).is_err());
    }
}

/// The managed `node-document` renderer was retired together with the
/// `private_skills.render_document` tool. A manifest that still declares its
/// fields must fail loudly rather than be silently ignored.
#[test]
fn rejects_retired_managed_runtime_declarations() {
    let retired_manifests = [
        format!("{MANIFEST}executor = \"node-document\"\n"),
        format!("{MANIFEST}tools = [\"officecli\"]\n"),
        format!("{MANIFEST}timeout_seconds = 600\n"),
    ];

    for manifest in retired_manifests {
        let fixture = Fixture::new(SKILL_MD, &manifest);
        assert!(
            PrivateSkillManifest::load(fixture.root()).is_err(),
            "retired managed declaration parsed:\n{manifest}"
        );
    }
}

struct Fixture {
    root: tempfile::TempDir,
}

impl Fixture {
    fn new(skill_md: &str, manifest: &str) -> Self {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("scripts")).unwrap();
        fs::create_dir_all(root.path().join("assets")).unwrap();
        fs::write(root.path().join("SKILL.md"), skill_md).unwrap();
        fs::write(root.path().join("catalyst-skill.toml"), manifest).unwrap();
        fs::write(
            root.path().join("scripts/render.js"),
            "console.log('ok');\n",
        )
        .unwrap();
        fs::write(root.path().join("assets/base.docx"), b"fixture").unwrap();
        fs::write(
            root.path().join("assets/docx-profile.yaml"),
            b"id: evidence-draft\n",
        )
        .unwrap();
        Self { root }
    }

    fn root(&self) -> &Path {
        self.root.path()
    }

    fn skill_md(&self) -> String {
        fs::read_to_string(self.root().join("SKILL.md")).unwrap()
    }
}

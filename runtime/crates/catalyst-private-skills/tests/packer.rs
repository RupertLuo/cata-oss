use std::fs;
use std::io::Cursor;
use std::io::Read;
use std::path::Path;
use std::process::Command;

use catalyst_private_skills::BUNDLE_FORMAT_VERSION;
use catalyst_private_skills::PackRequest;
use catalyst_private_skills::PrivateSkillError;
use catalyst_private_skills::decrypt_skill;
use catalyst_private_skills::pack_skill_release;
use catalyst_private_skills::pack_skills;
use catalyst_private_skills::parse_bundle;
use catalyst_private_skills::skill_payload_aad;
use sha2::Digest;

const PRIVATE_MARKER: &[u8] = b"PRIVATE-PACKER-MARKER-6b7d1a";

#[test]
fn an_uncataloged_skill_directory_is_never_packed() {
    let fixture = Fixture::new();
    fixture.add_skill(
        "private-alpha",
        "private-alpha",
        "1.0.0",
        "Private alpha",
        "private body PRIVATE-PACKER-MARKER-6b7d1a",
    );
    fixture.add_public_skill("public-beta", "public body PUBLIC-BUNDLE-MARKER-91cd");
    fixture.write_package_catalog();

    let result = pack_skills(PackRequest {
        source: fixture.root().to_path_buf(),
    })
    .unwrap();

    assert_eq!(
        result
            .encrypted
            .catalog
            .iter()
            .map(|entry| entry.skill_id.as_str())
            .collect::<Vec<_>>(),
        vec!["private-alpha"]
    );
    // The packer has no public path any more: it packs the catalog, and the catalog is private by
    // construction. A public Skill left in this tree would therefore be encrypted and gated behind
    // a capability that is never granted — so it must not be packed, and must not be reachable.
    assert!(
        result
            .encrypted
            .catalog
            .iter()
            .all(|entry| entry.skill_id != "public-beta")
    );
    let bundle = &result.encrypted.bundle;
    assert!(
        !bundle
            .windows(b"PUBLIC-BUNDLE-MARKER-91cd".len())
            .any(|window| window == b"PUBLIC-BUNDLE-MARKER-91cd"),
        "an uncataloged Skill must not reach the bundle"
    );
}

#[test]
fn packs_two_skills_without_plaintext_and_round_trips_release_key() {
    let fixture = Fixture::new();
    fixture.add_skill(
        "alpha",
        "alpha",
        "1.0.0",
        "Alpha public description",
        "alpha private body PRIVATE-PACKER-MARKER-6b7d1a",
    );
    fixture.add_skill(
        "beta",
        "beta",
        "1.0.0",
        "Beta public description",
        "beta private body PRIVATE-PACKER-MARKER-6b7d1a",
    );

    let result = pack_skills(PackRequest {
        source: fixture.root().to_path_buf(),
    })
    .unwrap();

    assert_eq!(result.catalog.len(), 2);
    assert_ne!(
        result.releases[0].ciphertext_sha256,
        result.releases[1].ciphertext_sha256
    );
    assert!(
        !result
            .bundle
            .windows(PRIVATE_MARKER.len())
            .any(|window| window == PRIVATE_MARKER)
    );
    assert!(contains(&result.bundle, b"Alpha public description"));
    assert!(contains(&result.bundle, b"Beta public description"));
    assert_eq!(result.keys.len(), 2);

    let parsed = parse_bundle(&result.bundle).unwrap();
    assert_eq!(parsed.entries(), result.catalog);
    let entry = &result.catalog[0];
    let published = result
        .keys
        .iter()
        .find(|key| key.identity.skill_id == entry.skill_id)
        .unwrap();
    assert_eq!(published.required_capability, entry.required_capability);
    let data_key = published.data_key().unwrap();
    let payload = parsed.encrypted_payload(entry).unwrap();
    let aad = skill_payload_aad(
        entry.package_kind,
        &entry.public,
        &entry.skill_id,
        &entry.version,
        &entry.required_capability,
        &entry.dependencies,
    )
    .unwrap();
    let plaintext = decrypt_skill(&payload, &data_key, &aad).unwrap();
    assert!(archive_contains(&plaintext, PRIVATE_MARKER));
    // The published key file is the one secret artifact packing produces; it must
    // not leak the key through a debug log line.
    assert!(!format!("{published:?}").contains(published.encoded_data_key()));
}

#[test]
fn bundle_format_five_round_trips_canonical_dependencies() {
    let fixture = Fixture::new();
    fixture.add_skill("child-b", "child-b", "1.0.0", "Child B", "private");
    fixture.add_skill("child-a", "child-a", "1.0.0", "Child A", "private");
    fixture.add_skill_with_dependencies(
        "parent",
        "parent",
        "1.0.0",
        "Parent",
        "private",
        &["child-b", "child-a"],
    );

    let packed = pack_skills(PackRequest {
        source: fixture.root().to_path_buf(),
    })
    .unwrap();
    let parsed = parse_bundle(&packed.bundle).unwrap();
    let parent = parsed
        .entries()
        .iter()
        .find(|entry| entry.skill_id == "parent")
        .unwrap();

    assert_eq!(BUNDLE_FORMAT_VERSION, 5);
    assert_eq!(
        parent.dependencies,
        ["child-a".to_string(), "child-b".to_string()]
            .into_iter()
            .collect()
    );
    assert!(
        packed
            .bundle
            .windows(b"\"dependencies\":[\"child-a\",\"child-b\"]".len())
            .any(|window| window == b"\"dependencies\":[\"child-a\",\"child-b\"]")
    );

    let data_key = packed
        .keys
        .iter()
        .find(|key| key.identity.skill_id == "parent")
        .unwrap()
        .data_key()
        .unwrap();
    let payload = parsed.encrypted_payload(parent).unwrap();
    let mut tampered_dependencies = parent.dependencies.clone();
    tampered_dependencies.remove("child-a");
    let tampered_aad = skill_payload_aad(
        parent.package_kind,
        &parent.public,
        &parent.skill_id,
        &parent.version,
        &parent.required_capability,
        &tampered_dependencies,
    )
    .unwrap();
    assert!(decrypt_skill(&payload, &data_key, &tampered_aad).is_err());
}

#[test]
fn rejects_missing_skill_dependencies() {
    let fixture = Fixture::new();
    fixture.add_skill_with_dependencies(
        "parent",
        "parent",
        "1.0.0",
        "Parent",
        "private",
        &["missing-child"],
    );

    let error = pack_skills(PackRequest {
        source: fixture.root().to_path_buf(),
    })
    .unwrap_err();

    assert!(matches!(error, PrivateSkillError::Manifest(_)));
    assert_eq!(
        error.to_string(),
        "invalid private Skill manifest: Skill `parent` dependency `missing-child` is missing"
    );
}

#[test]
fn rejects_dependency_cycles_deterministically() {
    let fixture = Fixture::new();
    fixture.add_skill_with_dependencies(
        "parent",
        "parent",
        "1.0.0",
        "Parent",
        "private",
        &["child"],
    );
    fixture.add_skill_with_dependencies("child", "child", "1.0.0", "Child", "private", &["parent"]);

    let error = pack_skills(PackRequest {
        source: fixture.root().to_path_buf(),
    })
    .unwrap_err();

    assert!(matches!(error, PrivateSkillError::Manifest(_)));
    assert_eq!(
        error.to_string(),
        "invalid private Skill manifest: Skill dependency cycle: child -> parent -> child"
    );
}

/// A published key is looked up by its release identity, so a bundle whose
/// ciphertext no longer matches cannot borrow a current release's key. This is
/// the property the authorization service enforces on every key request.
#[test]
fn published_keys_are_addressed_by_the_exact_release_identity() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha", "alpha", "1.0.0", "Alpha", "private");
    let result = pack_skills(PackRequest {
        source: fixture.root().to_path_buf(),
    })
    .unwrap();

    let published = &result.keys[0];
    assert_eq!(published.identity, result.releases[0]);
    assert_eq!(
        published.identity.ciphertext_sha256,
        result.catalog[0].ciphertext_sha256
    );
}

/// Capability tiering does not rest on the key lookup alone: `required_capability`
/// is part of the payload AAD, so re-labelling a Skill to a capability the caller
/// happens to hold makes it undecryptable even with the correct data key.
#[test]
fn rebinding_a_package_to_another_capability_breaks_decryption() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha", "alpha", "1.0.0", "Alpha", "private");
    let result = pack_skills(PackRequest {
        source: fixture.root().to_path_buf(),
    })
    .unwrap();
    let parsed = parse_bundle(&result.bundle).unwrap();
    let entry = &result.catalog[0];
    let data_key = result.keys[0].data_key().unwrap();
    let payload = parsed.encrypted_payload(entry).unwrap();

    let tampered = skill_payload_aad(
        entry.package_kind,
        &entry.public,
        &entry.skill_id,
        &entry.version,
        "skill.other",
        &entry.dependencies,
    )
    .unwrap();

    assert!(decrypt_skill(&payload, &data_key, &tampered).is_err());
}

#[test]
fn rejects_duplicate_skill_ids_across_versions() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha-v1", "alpha", "1.0.0", "Alpha", "first");
    fixture.add_skill("alpha-v2", "alpha", "2.0.0", "Alpha", "second");

    assert!(
        pack_skills(PackRequest {
            source: fixture.root().to_path_buf(),
        })
        .is_err()
    );
}

#[test]
fn rejects_same_release_version_with_different_content() {
    let fixture = Fixture::new();
    fixture.add_skill("first", "alpha", "1.0.0", "Alpha", "first body");
    fixture.add_skill("second", "alpha", "1.0.0", "Alpha", "different body");

    assert!(
        pack_skills(PackRequest {
            source: fixture.root().to_path_buf(),
        })
        .is_err()
    );
}

#[test]
fn an_uncataloged_skill_without_a_private_manifest_fails_closed() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha", "alpha", "1.0.0", "Alpha", "private");
    fixture.add_unported_skill("beta");

    assert!(
        pack_skills(PackRequest {
            source: fixture.root().to_path_buf(),
        })
        .is_err(),
        "a Skill directory without a private manifest must fail closed"
    );
}

#[test]
fn packs_private_resources_with_paths_longer_than_legacy_tar_headers() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha", "alpha", "1.0.0", "Alpha", "private");
    let long_resource = fixture
        .root()
        .join("alpha")
        .join("references")
        .join("nested-resource-directory-name-that-keeps-going")
        .join("another-long-resource-directory-for-mature-skill-sources")
        .join("private-reference-material.md");
    fs::create_dir_all(long_resource.parent().unwrap()).unwrap();
    fs::write(&long_resource, "private long-path reference").unwrap();

    let packed = pack_skills(PackRequest {
        source: fixture.root().to_path_buf(),
    })
    .unwrap();

    assert_eq!(packed.catalog.len(), 1);
}

#[test]
fn cli_packs_and_inspects_only_public_index_data() {
    let fixture = Fixture::new();
    fixture.add_skill(
        "alpha",
        "alpha",
        "1.0.0",
        "Alpha public description",
        "private body PRIVATE-PACKER-MARKER-6b7d1a",
    );
    let output = tempfile::tempdir().unwrap();
    let bundle_path = output.path().join("private-skills.bundle");
    let keys_path = output.path().join("skill-keys.json");

    let pack = Command::new(env!("CARGO_BIN_EXE_catalyst-skill-pack"))
        .args([
            "pack",
            "--source",
            fixture.root().to_str().unwrap(),
            "--bundle-out",
            bundle_path.to_str().unwrap(),
            "--keys-out",
            keys_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        pack.status.success(),
        "{}",
        String::from_utf8_lossy(&pack.stderr)
    );
    assert!(bundle_path.is_file());
    assert!(keys_path.is_file());

    let inspect = Command::new(env!("CARGO_BIN_EXE_catalyst-skill-pack"))
        .args(["inspect", "--bundle", bundle_path.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(
        inspect.status.success(),
        "{}",
        String::from_utf8_lossy(&inspect.stderr)
    );
    assert!(contains(&inspect.stdout, b"Alpha public description"));
    assert!(!contains(&inspect.stdout, PRIVATE_MARKER));

    let metadata_only = Command::new(env!("CARGO_BIN_EXE_catalyst-skill-pack"))
        .args([
            "inspect",
            "--bundle",
            bundle_path.to_str().unwrap(),
            "--metadata-only",
        ])
        .output()
        .unwrap();
    assert!(metadata_only.status.success());
    assert!(contains(&metadata_only.stdout, b"\"skill_id\": \"alpha\""));
    assert!(contains(&metadata_only.stdout, b"\"version\": \"1.0.0\""));
    assert!(!contains(
        &metadata_only.stdout,
        b"Alpha public description"
    ));
    assert!(!contains(&fs::read(keys_path).unwrap(), PRIVATE_MARKER));
}

#[test]
fn release_scoped_package_identity_is_used_everywhere() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha", "alpha", "1.0.0", "Alpha", "private");

    let released = pack_skill_release(
        PackRequest {
            source: fixture.root().to_path_buf(),
        },
        7,
    )
    .unwrap();

    let entry = &released.catalog[0];
    assert_eq!(entry.version, "1.0.0+release.7");
    let published = &released.keys[0];
    assert_eq!(published.identity.version, entry.version);
    let data_key = published.data_key().unwrap();
    let parsed = parse_bundle(&released.bundle).unwrap();
    let payload = parsed.encrypted_payload(entry).unwrap();
    let aad = skill_payload_aad(
        entry.package_kind,
        &entry.public,
        &entry.skill_id,
        &entry.version,
        &entry.required_capability,
        &entry.dependencies,
    )
    .unwrap();
    let plaintext = decrypt_skill(&payload, &data_key, &aad).unwrap();
    assert!(archive_contains(
        &plaintext,
        b"version = \"1.0.0+release.7\""
    ));

    let ordinary = pack_skills(PackRequest {
        source: fixture.root().to_path_buf(),
    })
    .unwrap();
    assert_eq!(ordinary.catalog[0].version, "1.0.0");
}

#[test]
fn cli_pack_release_writes_canonical_manifest_for_emitted_bundle() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha", "alpha", "1.0.0", "Alpha", "private");
    fixture.write_private_package_catalog("alpha", "alpha");
    let output = tempfile::tempdir().unwrap();
    let bundle_path = output.path().join("private-skills.bundle");
    let keys_path = output.path().join("skill-keys.json");
    let manifest_path = output.path().join("private-skills-manifest.json");

    let pack = Command::new(env!("CARGO_BIN_EXE_catalyst-skill-pack"))
        .args([
            "pack-release",
            "--source",
            fixture.root().to_str().unwrap(),
            "--bundle-out",
            bundle_path.to_str().unwrap(),
            "--keys-out",
            keys_path.to_str().unwrap(),
            "--manifest-out",
            manifest_path.to_str().unwrap(),
            "--release-id",
            "skills-test-1",
            "--release-sequence",
            "7",
            "--created-at",
            "2026-07-11T00:00:00Z",
            "--minimum-app-server-version",
            "0.1.0",
            "--maximum-app-server-version",
            "0.1.0",
            "--minimum-private-protocol-version",
            "37",
            "--maximum-private-protocol-version",
            "37",
        ])
        .output()
        .unwrap();
    assert!(
        pack.status.success(),
        "{}",
        String::from_utf8_lossy(&pack.stderr)
    );

    let bundle = fs::read(&bundle_path).unwrap();
    let manifest_bytes = fs::read(&manifest_path).unwrap();
    assert!(manifest_bytes.ends_with(b"\n"));
    assert!(!manifest_bytes.contains(&b'\r'));
    let manifest: catalyst_private_skills::SkillReleaseManifest =
        serde_json::from_slice(&manifest_bytes).unwrap();
    assert_eq!(manifest.release_id, "skills-test-1");
    assert_eq!(manifest.release_sequence, 7);
    assert_eq!(manifest.package_count, 1);
    assert_eq!(manifest.bundle_length, bundle.len() as u64);
    assert_eq!(
        manifest.bundle_sha256,
        hex::encode(sha2::Sha256::digest(&bundle))
    );
    assert!(keys_path.is_file());
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}

fn archive_contains(compressed: &[u8], needle: &[u8]) -> bool {
    let decoded = zstd::stream::decode_all(Cursor::new(compressed)).unwrap();
    let mut archive = tar::Archive::new(Cursor::new(decoded));
    for entry in archive.entries().unwrap() {
        let mut contents = Vec::new();
        entry.unwrap().read_to_end(&mut contents).unwrap();
        if contains(&contents, needle) {
            return true;
        }
    }
    false
}

struct Fixture {
    root: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Self {
        Self {
            root: tempfile::tempdir().unwrap(),
        }
    }

    fn root(&self) -> &Path {
        self.root.path()
    }

    fn add_skill(
        &self,
        directory: &str,
        skill_id: &str,
        version: &str,
        description: &str,
        private_body: &str,
    ) {
        self.add_skill_with_dependencies(
            directory,
            skill_id,
            version,
            description,
            private_body,
            &[],
        );
    }

    fn add_skill_with_dependencies(
        &self,
        directory: &str,
        skill_id: &str,
        version: &str,
        description: &str,
        private_body: &str,
        dependencies: &[&str],
    ) {
        let root = self.root().join(directory);
        fs::create_dir_all(root.join("references")).unwrap();
        fs::write(
            root.join("SKILL.md"),
            format!(
                "---\nname: {skill_id}\ndescription: {description}\nmetadata:\n  short-description: {skill_id} short\n---\n\n{private_body}\n"
            ),
        )
        .unwrap();
        fs::write(
            root.join("catalyst-skill.toml"),
            format!(
                "schema_version = 2\nskill_id = \"{skill_id}\"\nversion = \"{version}\"\nrequired_capability = \"skill.{skill_id}\"\ndependencies = [{}]\n",
                dependencies
                    .iter()
                    .map(|dependency| format!("\"{dependency}\""))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        )
        .unwrap();
        fs::write(
            root.join("references/private.md"),
            [private_body.as_bytes(), b"\n", PRIVATE_MARKER].concat(),
        )
        .unwrap();
    }

    fn add_unported_skill(&self, skill_id: &str) {
        let root = self.root().join(skill_id);
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join("SKILL.md"),
            format!("---\nname: {skill_id}\ndescription: Porting fixture\n---\n\nprivate\n"),
        )
        .unwrap();
    }

    fn add_public_skill(&self, skill_id: &str, body: &str) {
        let root = self.root().join(skill_id);
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join("SKILL.md"),
            format!("---\nname: {skill_id}\ndescription: Public fixture\n---\n\n{body}\n"),
        )
        .unwrap();
    }

    /// A catalog that lists only the private package, while an uncataloged Skill directory sits
    /// beside it. That is the shape the split produces, and the one the packer must respect.
    fn write_package_catalog(&self) {
        fs::write(
            self.root().join("catalog.toml"),
            r#"schema_version = 1

[[packages]]
id = "private-alpha"
path = "private-alpha"
kind = "skill"
origin = "catalyst"
exposure = "user"
"#,
        )
        .unwrap();
    }

    fn write_private_package_catalog(&self, id: &str, path: &str) {
        fs::write(
            self.root().join("catalog.toml"),
            format!(
                r#"schema_version = 1

[[packages]]
id = "{id}"
path = "{path}"
kind = "skill"
origin = "catalyst"
exposure = "user"
"#,
            ),
        )
        .unwrap();
    }
}

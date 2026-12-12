// Boundary: Skill Release packaging tests; verifies private archives reject unsafe or host-generated inputs without exercising Runtime behavior.

use std::fs;
use std::io::Cursor;
use std::path::Path;

use catalyst_private_skills::BUNDLE_FORMAT_VERSION;
use catalyst_private_skills::PrivateSkillManifest;
use catalyst_private_skills::ReleaseIdentity;
use catalyst_private_skills::RuntimeManifest;
use catalyst_private_skills::build_archive;
use catalyst_private_skills::decrypt_skill;
use catalyst_private_skills::encrypt_skill;
use rand_chacha::ChaCha20Rng;
use rand_chacha::rand_core::SeedableRng;

#[test]
fn each_skill_uses_an_independent_authenticated_payload() {
    let mut rng = ChaCha20Rng::from_seed([7; 32]);
    let first = encrypt_skill(b"first secret", b"skill-a|1.0.0|cap-a", &mut rng).unwrap();
    let second = encrypt_skill(b"second secret", b"skill-b|1.0.0|cap-b", &mut rng).unwrap();

    assert_eq!(
        decrypt_skill(&first.payload, &first.key, b"skill-a|1.0.0|cap-a")
            .unwrap()
            .as_slice(),
        b"first secret"
    );
    assert_eq!(
        decrypt_skill(&second.payload, &second.key, b"skill-b|1.0.0|cap-b")
            .unwrap()
            .as_slice(),
        b"second secret"
    );
    assert!(decrypt_skill(&first.payload, &second.key, b"skill-a|1.0.0|cap-a").is_err());
    assert!(decrypt_skill(&second.payload, &first.key, b"skill-b|1.0.0|cap-b").is_err());
}

#[test]
fn bundle_format_version_is_five() {
    assert_eq!(BUNDLE_FORMAT_VERSION, 5);
}

#[test]
fn rejects_modified_ciphertext() {
    let mut rng = ChaCha20Rng::from_seed([11; 32]);
    let encrypted = encrypt_skill(b"secret", b"metadata", &mut rng).unwrap();
    let mut modified = encrypted.payload.clone();
    modified.ciphertext[0] ^= 0x80;

    assert!(decrypt_skill(&modified, &encrypted.key, b"metadata").is_err());
}

#[test]
fn rejects_changed_description_or_capability() {
    let mut rng = ChaCha20Rng::from_seed([13; 32]);
    let encrypted = encrypt_skill(
        b"secret",
        b"alpha-doc|Draft with evidence|skill.alpha-doc",
        &mut rng,
    )
    .unwrap();

    assert!(
        decrypt_skill(
            &encrypted.payload,
            &encrypted.key,
            b"alpha-doc|Changed description|skill.alpha-doc",
        )
        .is_err()
    );
    assert!(
        decrypt_skill(
            &encrypted.payload,
            &encrypted.key,
            b"alpha-doc|Draft with evidence|skill.other",
        )
        .is_err()
    );
}

#[test]
fn rejects_swapped_payloads() {
    let mut rng = ChaCha20Rng::from_seed([17; 32]);
    let first = encrypt_skill(b"first", b"skill-a", &mut rng).unwrap();
    let second = encrypt_skill(b"second", b"skill-b", &mut rng).unwrap();

    assert!(decrypt_skill(&second.payload, &first.key, b"skill-a").is_err());
    assert!(decrypt_skill(&first.payload, &second.key, b"skill-b").is_err());
}

#[test]
fn canonical_archive_is_stable_and_has_fixed_metadata() {
    let first = Fixture::new(false);
    let second = Fixture::new(true);
    let first_manifest = PrivateSkillManifest::load(first.root()).unwrap();
    let second_manifest = PrivateSkillManifest::load(second.root()).unwrap();

    let first_archive = build_archive(first.root(), "# Private body\n", &first_manifest).unwrap();
    let second_archive =
        build_archive(second.root(), "# Private body\n", &second_manifest).unwrap();
    assert_eq!(first_archive, second_archive);

    let decoded = zstd::stream::decode_all(Cursor::new(first_archive)).unwrap();
    let mut archive = tar::Archive::new(Cursor::new(decoded));
    let mut entries = Vec::new();
    for entry in archive.entries().unwrap() {
        let mut entry = entry.unwrap();
        let path = entry.path().unwrap().to_string_lossy().replace('\\', "/");
        let mode = entry.header().mode().unwrap();
        let mtime = entry.header().mtime().unwrap();
        let uid = entry.header().uid().unwrap();
        let gid = entry.header().gid().unwrap();
        let mut contents = Vec::new();
        std::io::Read::read_to_end(&mut entry, &mut contents).unwrap();
        entries.push((path, mode, mtime, uid, gid, contents));
    }

    let paths: Vec<_> = entries.iter().map(|entry| entry.0.as_str()).collect();
    assert_eq!(
        paths,
        [
            "SKILL.body.md",
            "assets/base.docx",
            "catalyst-skill.toml",
            "references/guide.md",
            "scripts/render.js",
        ]
    );
    assert!(!paths.contains(&"SKILL.md"));
    assert!(
        entries
            .iter()
            .all(|entry| entry.2 == 0 && entry.3 == 0 && entry.4 == 0)
    );
    assert!(entries.iter().all(|entry| entry.1 == 0o600));
}

#[test]
fn archive_rejects_manifest_path_traversal() {
    let fixture = Fixture::new(false);
    let manifest = PrivateSkillManifest {
        schema_version: 2,
        skill_id: "alpha-doc".to_string(),
        version: "1.0.0".to_string(),
        required_capability: "skill.alpha-doc".to_string(),
        dependencies: Default::default(),
        runtime: RuntimeManifest {
            files: vec!["../outside.js".to_string()],
        },
    };

    assert!(build_archive(fixture.root(), "secret", &manifest).is_err());
}

#[test]
fn archive_rejects_python_bytecode_caches() {
    let fixture = Fixture::new(false);
    let cache = fixture.root().join("scripts/__pycache__");
    fs::create_dir_all(&cache).unwrap();
    fs::write(cache.join("worker.cpython-314.pyc"), b"host cache").unwrap();
    let manifest = PrivateSkillManifest::load(fixture.root()).unwrap();

    let error = build_archive(fixture.root(), "secret", &manifest).unwrap_err();

    assert!(error.to_string().contains("Python bytecode caches"));
}

#[test]
#[cfg_attr(
    windows,
    ignore = "requires Windows Developer Mode or symbolic-link privilege"
)]
fn archive_rejects_symlink_input() {
    let fixture = Fixture::new(false);
    let outside = tempfile::NamedTempFile::new().unwrap();
    let link = fixture.root().join("references/link.md");
    create_file_symlink(outside.path(), &link).expect("create symlink fixture");
    let manifest = PrivateSkillManifest::load(fixture.root()).unwrap();

    assert!(build_archive(fixture.root(), "secret", &manifest).is_err());
}

#[test]
fn release_identity_uses_ciphertext_digest() {
    let identity = ReleaseIdentity::new("alpha-doc", "1.0.0", b"ciphertext");

    assert_eq!(identity.skill_id, "alpha-doc");
    assert_eq!(identity.version, "1.0.0");
    assert_eq!(
        identity.ciphertext_sha256,
        "305531dcc50ebca31cf1d5b31e9fc76ed51f66b3b6dd5a030c6539ae6532f979"
    );
}

#[cfg(unix)]
fn create_file_symlink(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

#[cfg(windows)]
fn create_file_symlink(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::windows::fs::symlink_file(target, link)
}

struct Fixture {
    root: tempfile::TempDir,
}

impl Fixture {
    fn new(reverse_order: bool) -> Self {
        let root = tempfile::tempdir().unwrap();
        for directory in ["scripts", "assets", "references"] {
            fs::create_dir_all(root.path().join(directory)).unwrap();
        }

        let files = [
            ("SKILL.md", "public metadata and private body\n"),
            (
                "catalyst-skill.toml",
                r#"schema_version = 2
skill_id = "alpha-doc"
version = "1.0.0"
required_capability = "skill.alpha-doc"
dependencies = ["beta-doc"]

[runtime]
files = ["assets/base.docx", "references/guide.md", "scripts/render.js"]
"#,
            ),
            ("scripts/render.js", "console.log('private');\n"),
            ("assets/base.docx", "private template\n"),
            ("references/guide.md", "private guide\n"),
        ];
        if reverse_order {
            for (path, contents) in files.iter().rev() {
                fs::write(root.path().join(path), contents).unwrap();
            }
        } else {
            for (path, contents) in files {
                fs::write(root.path().join(path), contents).unwrap();
            }
        }
        Self { root }
    }

    fn root(&self) -> &Path {
        self.root.path()
    }
}

use std::fs;

use catalyst_private_skills::{
    BUNDLE_FORMAT_VERSION, SkillReleaseCompatibility, SkillReleaseError, load_skill_release,
};
use semver::Version;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::TempDir;

const PRIVATE_PROTOCOL_VERSION: u32 = 39;

fn empty_bundle() -> Vec<u8> {
    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"CATSKL01");
    bytes.extend_from_slice(&BUNDLE_FORMAT_VERSION.to_le_bytes());
    bytes.extend_from_slice(&2_u64.to_le_bytes());
    bytes.extend_from_slice(b"[]");
    bytes
}

fn manifest_for(bundle: &[u8]) -> Value {
    json!({
        "schemaVersion": 2,
        "releaseId": "skills-v2026.07.11.1",
        "releaseSequence": 42,
        "createdAt": "2026-07-11T00:00:00Z",
        "bundleFormatVersion": BUNDLE_FORMAT_VERSION,
        "bundleLength": bundle.len(),
        "bundleSha256": hex::encode(Sha256::digest(bundle)),
        "packageCount": 0,
        "minimumAppServerVersion": "0.1.0",
        "maximumAppServerVersion": "0.1.99",
        "minimumPrivateProtocolVersion": PRIVATE_PROTOCOL_VERSION,
        "maximumPrivateProtocolVersion": PRIVATE_PROTOCOL_VERSION
    })
}

fn write_release(manifest: &Value, bundle: &[u8]) -> TempDir {
    let root = tempfile::tempdir().unwrap();
    let mut manifest_bytes = serde_json::to_vec(manifest).unwrap();
    manifest_bytes.push(b'\n');
    fs::write(
        root.path().join("private-skills-manifest.json"),
        &manifest_bytes,
    )
    .unwrap();
    fs::write(root.path().join("private-skills.bundle"), bundle).unwrap();
    root
}

fn compatibility() -> SkillReleaseCompatibility {
    SkillReleaseCompatibility {
        app_server_version: Version::parse("0.1.0").unwrap(),
        private_protocol_version: PRIVATE_PROTOCOL_VERSION,
    }
}

#[test]
fn loads_a_compatible_release() {
    let bundle = empty_bundle();
    let root = write_release(&manifest_for(&bundle), &bundle);

    let loaded = load_skill_release(root.path(), &compatibility()).unwrap();

    assert_eq!(loaded.manifest.release_id, "skills-v2026.07.11.1");
    assert_eq!(loaded.manifest.release_sequence, 42);
    assert_eq!(loaded.bundle, bundle);
}

/// There is no signature to check, so a truncated or swapped bundle has to be
/// caught by the length and structure checks instead.
#[test]
fn rejects_a_bundle_that_does_not_match_the_manifest_it_shipped_with() {
    let bundle = empty_bundle();
    let mut truncated = bundle.clone();
    truncated.pop();
    let root = write_release(&manifest_for(&bundle), &truncated);

    let error = load_skill_release(root.path(), &compatibility()).unwrap_err();

    assert_eq!(error, SkillReleaseError::BundleLengthMismatch);
}

#[test]
fn rejects_a_bundle_whose_package_count_disagrees_with_the_manifest() {
    let bundle = empty_bundle();
    let mut manifest = manifest_for(&bundle);
    manifest["packageCount"] = json!(3);
    let root = write_release(&manifest, &bundle);

    let error = load_skill_release(root.path(), &compatibility()).unwrap_err();

    assert_eq!(error, SkillReleaseError::CatalogMismatch);
}

#[test]
fn rejects_structurally_invalid_bundle_bytes() {
    let bundle = empty_bundle();
    let mut corrupted = bundle.clone();
    let last = corrupted.len() - 1;
    corrupted[last] ^= 0xff;
    let mut manifest = manifest_for(&bundle);
    manifest["bundleLength"] = json!(corrupted.len());
    let root = write_release(&manifest, &corrupted);

    let error = load_skill_release(root.path(), &compatibility()).unwrap_err();

    assert_eq!(error, SkillReleaseError::BundleInvalid);
}

#[test]
fn rejects_an_app_server_outside_the_declared_range() {
    let bundle = empty_bundle();
    let root = write_release(&manifest_for(&bundle), &bundle);
    let newer = SkillReleaseCompatibility {
        app_server_version: Version::parse("0.2.0").unwrap(),
        private_protocol_version: PRIVATE_PROTOCOL_VERSION,
    };

    let error = load_skill_release(root.path(), &newer).unwrap_err();

    assert_eq!(error, SkillReleaseError::Incompatible);
}

#[test]
fn rejects_a_protocol_version_outside_the_declared_range() {
    let bundle = empty_bundle();
    let root = write_release(&manifest_for(&bundle), &bundle);
    let other_protocol = SkillReleaseCompatibility {
        app_server_version: Version::parse("0.1.0").unwrap(),
        private_protocol_version: PRIVATE_PROTOCOL_VERSION + 5,
    };

    let error = load_skill_release(root.path(), &other_protocol).unwrap_err();

    assert_eq!(error, SkillReleaseError::Incompatible);
}

/// A release packed for an older bundle format cannot be read by this build, and
/// saying so beats reporting a corrupt bundle.
#[test]
fn rejects_a_release_packed_for_another_bundle_format() {
    let bundle = empty_bundle();
    let mut manifest = manifest_for(&bundle);
    manifest["bundleFormatVersion"] = json!(BUNDLE_FORMAT_VERSION - 1);
    let root = write_release(&manifest, &bundle);

    let error = load_skill_release(root.path(), &compatibility()).unwrap_err();

    assert_eq!(error, SkillReleaseError::Incompatible);
}

#[test]
fn rejects_a_manifest_from_an_unknown_schema() {
    let bundle = empty_bundle();
    let mut manifest = manifest_for(&bundle);
    manifest["schemaVersion"] = json!(1);
    let root = write_release(&manifest, &bundle);

    let error = load_skill_release(root.path(), &compatibility()).unwrap_err();

    assert_eq!(error, SkillReleaseError::ManifestInvalid);
}

#[test]
fn rejects_a_missing_release() {
    let root = tempfile::tempdir().unwrap();

    let error = load_skill_release(root.path(), &compatibility()).unwrap_err();

    assert_eq!(error, SkillReleaseError::ManifestInvalid);
}

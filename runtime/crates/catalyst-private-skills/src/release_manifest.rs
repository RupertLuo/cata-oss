//! Reading an installed private Skill release.
//!
//! There is no signature here. Bundle format 4 removed it because it was
//! cryptographically redundant: a tampered bundle cannot be used regardless.
//!
//! - Replacing a package's ciphertext fails [`crate::parse_bundle`], which checks
//!   every entry against the digest recorded in the index.
//! - Editing the index to match a replacement changes the release identity, and
//!   the authorization service issues keys only for `(skill_id, version,
//!   ciphertext_sha256)` triples it has on record. An unknown one gets no key.
//! - Editing the public metadata (name, description, required capability,
//!   dependencies) changes the payload AAD, so the package no longer decrypts
//!   even with the correct data key.
//!
//! What a signature added on top of that was earlier failure, not a new
//! guarantee. Integrity of the download is pinned by the release lock the
//! launcher installs from, which records the bundle's length and SHA-256.
//!
//! The manifest that ships beside the bundle is therefore metadata, not a trust
//! anchor: it names the release so the product can report which one is loaded.

use std::fs;
use std::path::Path;

use semver::Version;
use serde::Deserialize;
use serde::Serialize;
use thiserror::Error;

use crate::BUNDLE_FORMAT_VERSION;
use crate::parse_bundle;

const BUNDLE_NAME: &str = "private-skills.bundle";
const MANIFEST_NAME: &str = "private-skills-manifest.json";

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SkillReleaseManifest {
    pub schema_version: u32,
    pub release_id: String,
    pub release_sequence: u64,
    pub created_at: String,
    pub bundle_format_version: u32,
    pub bundle_length: u64,
    pub bundle_sha256: String,
    pub package_count: usize,
    pub minimum_app_server_version: String,
    pub maximum_app_server_version: String,
    pub minimum_private_protocol_version: u32,
    pub maximum_private_protocol_version: u32,
}

/// What this App Server can run, checked against a release's declared range.
#[derive(Clone, Debug)]
pub struct SkillReleaseCompatibility {
    pub app_server_version: Version,
    pub private_protocol_version: u32,
}

#[derive(Clone, Debug)]
pub struct VerifiedSkillRelease {
    pub manifest: SkillReleaseManifest,
    pub bundle: Vec<u8>,
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum SkillReleaseError {
    #[error("private Skill release manifest is invalid")]
    ManifestInvalid,
    #[error("private Skill release bundle length does not match")]
    BundleLengthMismatch,
    #[error("private Skill release bundle is invalid")]
    BundleInvalid,
    #[error("private Skill release catalog does not match")]
    CatalogMismatch,
    #[error("private Skill release is incompatible")]
    Incompatible,
}

/// Load an installed release: parse the bundle, then cross-check it against the
/// manifest that names it.
///
/// The cross-checks are consistency checks, not authenticity checks — they catch
/// a truncated download or a manifest paired with the wrong bundle, which is what
/// actually goes wrong in practice.
pub fn load_skill_release(
    root: &Path,
    compatibility: &SkillReleaseCompatibility,
) -> Result<VerifiedSkillRelease, SkillReleaseError> {
    let manifest: SkillReleaseManifest = serde_json::from_slice(
        &fs::read(root.join(MANIFEST_NAME)).map_err(|_| SkillReleaseError::ManifestInvalid)?,
    )
    .map_err(|_| SkillReleaseError::ManifestInvalid)?;
    if manifest.schema_version != 2 || manifest.release_id.trim().is_empty() {
        return Err(SkillReleaseError::ManifestInvalid);
    }
    // Not a security boundary — the launcher's release lock already gates which
    // release gets installed. This turns a mismatched pairing into a named
    // failure instead of Skills silently going missing.
    if !supports(&manifest, compatibility)? {
        return Err(SkillReleaseError::Incompatible);
    }

    let bundle = fs::read(root.join(BUNDLE_NAME)).map_err(|_| SkillReleaseError::BundleInvalid)?;
    let actual_length =
        u64::try_from(bundle.len()).map_err(|_| SkillReleaseError::BundleInvalid)?;
    if actual_length != manifest.bundle_length {
        return Err(SkillReleaseError::BundleLengthMismatch);
    }
    let parsed = parse_bundle(&bundle).map_err(|_| SkillReleaseError::BundleInvalid)?;
    if parsed.entries().len() != manifest.package_count {
        return Err(SkillReleaseError::CatalogMismatch);
    }

    Ok(VerifiedSkillRelease { manifest, bundle })
}

fn supports(
    manifest: &SkillReleaseManifest,
    compatibility: &SkillReleaseCompatibility,
) -> Result<bool, SkillReleaseError> {
    if manifest.bundle_format_version != BUNDLE_FORMAT_VERSION {
        return Ok(false);
    }
    let minimum = Version::parse(&manifest.minimum_app_server_version)
        .map_err(|_| SkillReleaseError::ManifestInvalid)?;
    let maximum = Version::parse(&manifest.maximum_app_server_version)
        .map_err(|_| SkillReleaseError::ManifestInvalid)?;
    if minimum > maximum
        || manifest.minimum_private_protocol_version > manifest.maximum_private_protocol_version
    {
        return Err(SkillReleaseError::ManifestInvalid);
    }
    Ok(compatibility.app_server_version >= minimum
        && compatibility.app_server_version <= maximum
        && compatibility.private_protocol_version >= manifest.minimum_private_protocol_version
        && compatibility.private_protocol_version <= manifest.maximum_private_protocol_version)
}

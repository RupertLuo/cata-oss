use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use serde::Deserialize;

const ASSET_PREFIX: &str =
    "https://api.github.com/repos/RupertLuo/catalyst-codex-private/releases/assets/";

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProtocolBuildIdentity {
    pub catalyst_package_version: String,
    pub codex_revision: String,
    pub private_protocol_version: u32,
    #[serde(alias = "schemaDigest")]
    pub protocol_schema_digest: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RuntimeReleaseLock {
    schema_version: u32,
    signing_key_id: String,
    signing_public_key_pem: String,
    platforms: BTreeMap<String, RuntimePlatformIdentity>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RuntimePlatformIdentity {
    release_tag: String,
    runtime_version: String,
    catalyst_package_version: String,
    codex_revision: String,
    private_skill_bundle_format: u32,
    private_protocol_version: u32,
    protocol_schema_digest: String,
    source_commit: String,
    archive: AssetLock,
    manifest: AssetLock,
    signature: AssetLock,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AssetLock {
    url: String,
    length: u64,
    sha256: String,
}

pub fn identity_source(manifest_dir: &Path, local_override: Option<&OsStr>) -> PathBuf {
    local_override
        .map(PathBuf::from)
        .unwrap_or_else(|| manifest_dir.join("../../runtime/runtime-release.lock.json"))
}

pub fn runtime_platform_for_target(os: &str, arch: &str) -> Result<&'static str, String> {
    match (os, arch) {
        ("windows", "x86_64") => Ok("windows-x64"),
        ("macos", "aarch64") => Ok("darwin-arm64"),
        ("macos", "x86_64") => Ok("darwin-x64"),
        _ => Err(format!("unsupported Runtime target: {os}/{arch}")),
    }
}

pub fn production_identity(bytes: &[u8], platform: &str) -> Result<ProtocolBuildIdentity, String> {
    let lock: RuntimeReleaseLock = serde_json::from_slice(bytes)
        .map_err(|error| format!("parse exact Runtime Release lock schema v3: {error}"))?;
    if lock.schema_version != 3
        || lock.signing_key_id.trim().is_empty()
        || !lock.signing_public_key_pem.contains("BEGIN PUBLIC KEY")
        || lock.platforms.is_empty()
        || lock.platforms.iter().any(|(name, identity)| {
            !matches!(name.as_str(), "windows-x64" | "darwin-arm64" | "darwin-x64")
                || !identity.valid()
        })
    {
        return Err("invalid Runtime Release lock schema v3".to_string());
    }
    let identity = lock
        .platforms
        .get(platform)
        .ok_or_else(|| format!("Runtime Release lock is missing {platform}"))?;
    Ok(ProtocolBuildIdentity {
        catalyst_package_version: identity.catalyst_package_version.clone(),
        codex_revision: identity.codex_revision.clone(),
        private_protocol_version: identity.private_protocol_version,
        protocol_schema_digest: identity.protocol_schema_digest.clone(),
    })
}

pub fn local_identity(bytes: &[u8]) -> Result<ProtocolBuildIdentity, String> {
    let identity: ProtocolBuildIdentity = serde_json::from_slice(bytes)
        .map_err(|error| format!("parse exact local Runtime protocol identity: {error}"))?;
    if identity.catalyst_package_version.trim().is_empty()
        || !is_hex(&identity.codex_revision, 40)
        || identity.private_protocol_version == 0
        || !is_hex(&identity.protocol_schema_digest, 64)
    {
        return Err("invalid local Runtime protocol identity".to_string());
    }
    Ok(identity)
}

impl RuntimePlatformIdentity {
    fn valid(&self) -> bool {
        self.release_tag == format!("runtime-v{}", self.runtime_version)
            && valid_version(&self.runtime_version)
            && valid_version(&self.catalyst_package_version)
            && is_hex(&self.codex_revision, 40)
            && self.private_skill_bundle_format > 0
            && self.private_protocol_version > 0
            && is_hex(&self.protocol_schema_digest, 64)
            && is_hex(&self.source_commit, 40)
            && self.archive.valid()
            && self.manifest.valid()
            && self.signature.valid()
    }
}

impl AssetLock {
    fn valid(&self) -> bool {
        self.url.starts_with(ASSET_PREFIX) && self.length > 0 && is_hex(&self.sha256, 64)
    }
}

fn valid_version(value: &str) -> bool {
    let mut parts = value.splitn(2, '-');
    let core = parts.next().unwrap_or_default();
    core.split('.').count() == 3
        && core
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
        && parts.next().is_none_or(|suffix| {
            !suffix.is_empty()
                && suffix
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
        })
}

fn is_hex(value: &str, length: usize) -> bool {
    value.len() == length && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::runtime_platform_for_target;

    #[test]
    fn maps_supported_cargo_targets_to_runtime_platforms() {
        assert_eq!(
            runtime_platform_for_target("windows", "x86_64").unwrap(),
            "windows-x64"
        );
        assert_eq!(
            runtime_platform_for_target("macos", "aarch64").unwrap(),
            "darwin-arm64"
        );
        assert_eq!(
            runtime_platform_for_target("macos", "x86_64").unwrap(),
            "darwin-x64"
        );
    }

    #[test]
    fn rejects_unknown_cargo_targets() {
        assert!(runtime_platform_for_target("linux", "x86_64").is_err());
        assert!(runtime_platform_for_target("windows", "aarch64").is_err());
    }
}

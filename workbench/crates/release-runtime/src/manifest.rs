use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::ReleaseInstallError;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, Eq, Ord, PartialEq, PartialOrd)]
#[serde(rename_all = "kebab-case")]
pub enum RuntimePlatform {
    WindowsX64,
    DarwinArm64,
    DarwinX64,
}

impl RuntimePlatform {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::WindowsX64 => "windows-x64",
            Self::DarwinArm64 => "darwin-arm64",
            Self::DarwinX64 => "darwin-x64",
        }
    }

    pub fn current() -> Result<Self, ReleaseInstallError> {
        match (std::env::consts::OS, std::env::consts::ARCH) {
            ("windows", "x86_64") => Ok(Self::WindowsX64),
            ("macos", "aarch64") => Ok(Self::DarwinArm64),
            ("macos", "x86_64") => Ok(Self::DarwinX64),
            _ => Err(ReleaseInstallError::UnsupportedPlatform),
        }
    }

    pub(crate) const fn supports_dev_updates(self) -> bool {
        matches!(self, Self::WindowsX64 | Self::DarwinArm64)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AssetLock {
    pub url: String,
    pub length: u64,
    pub sha256: String,
}

impl AssetLock {
    pub(crate) fn validate(&self) -> Result<(), ReleaseInstallError> {
        if !(self.url.starts_with("https://") || self.url.starts_with("http://"))
            || self.length == 0
            || !is_sha256(&self.sha256)
        {
            return Err(ReleaseInstallError::LockInvalid);
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimePlatformAssets {
    pub release_tag: String,
    pub runtime_version: String,
    pub catalyst_package_version: String,
    pub codex_revision: String,
    pub private_skill_bundle_format: u32,
    pub private_protocol_version: u32,
    pub protocol_schema_digest: String,
    pub source_commit: String,
    pub archive: AssetLock,
    pub manifest: AssetLock,
    pub signature: AssetLock,
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeReleaseLock {
    pub schema_version: u32,
    pub signing_key_id: String,
    pub signing_public_key_pem: String,
    pub platforms: BTreeMap<RuntimePlatform, RuntimePlatformAssets>,
}

impl RuntimeReleaseLock {
    pub fn platform(&self, platform: RuntimePlatform) -> Option<&RuntimePlatformAssets> {
        self.platforms.get(&platform)
    }

    pub(crate) fn validate(&self) -> Result<(), ReleaseInstallError> {
        if self.schema_version != 3
            || self.signing_key_id.trim().is_empty()
            || !self.signing_public_key_pem.contains("BEGIN PUBLIC KEY")
            || self.platforms.is_empty()
        {
            return Err(ReleaseInstallError::LockInvalid);
        }
        for assets in self.platforms.values() {
            if assets.release_tag != format!("runtime-v{}", assets.runtime_version)
                || !is_version(&assets.runtime_version)
                || !is_version(&assets.catalyst_package_version)
                || !is_git_revision(&assets.codex_revision)
                || assets.private_skill_bundle_format == 0
                || assets.private_protocol_version == 0
                || !is_sha256(&assets.protocol_schema_digest)
                || !is_git_revision(&assets.source_commit)
            {
                return Err(ReleaseInstallError::LockInvalid);
            }
            assets.archive.validate()?;
            assets.manifest.validate()?;
            assets.signature.validate()?;
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RuntimeManifest {
    pub schema_version: u32,
    pub runtime_version: String,
    pub platform: RuntimePlatform,
    pub created_at: String,
    pub source_commit: String,
    pub codex_revision: String,
    pub catalyst_package_version: Option<String>,
    pub private_skill_bundle_format: u32,
    pub private_protocol_version: u32,
    pub protocol_schema_digest: String,
    pub files: Vec<RuntimeFile>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RuntimeFile {
    pub path: String,
    pub length: u64,
    pub sha256: String,
}

impl RuntimeFile {
    pub(crate) fn has_valid_digest(&self) -> bool {
        is_sha256(&self.sha256)
            && (self.length != 0
                || self.sha256.eq_ignore_ascii_case(
                    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                ))
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SkillManifest {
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

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SignatureDocument {
    pub key_id: String,
    pub signature: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Schema 2 drops the signing trust root: a Skill Release is no longer signed,
/// because the digests recorded here already pin exactly what gets installed,
/// and a tampered bundle cannot be decrypted regardless.
pub struct SkillReleaseLock {
    pub schema_version: u32,
    pub release_id: String,
    pub release_sequence: u64,
    pub bundle_format_version: u32,
    pub minimum_app_server_version: String,
    pub maximum_app_server_version: String,
    pub minimum_private_protocol_version: u32,
    pub maximum_private_protocol_version: u32,
    pub bundle: AssetLock,
    pub manifest: AssetLock,
}

impl SkillReleaseLock {
    pub(crate) fn validate(&self) -> Result<(), ReleaseInstallError> {
        if self.schema_version != 2
            || self.release_id.trim().is_empty()
            || self.release_sequence == 0
            || self.bundle_format_version == 0
            || self.minimum_app_server_version.trim().is_empty()
            || self.maximum_app_server_version.trim().is_empty()
            || self.minimum_private_protocol_version == 0
            || self.minimum_private_protocol_version > self.maximum_private_protocol_version
        {
            return Err(ReleaseInstallError::LockInvalid);
        }
        self.bundle.validate()?;
        self.manifest.validate()?;
        Ok(())
    }
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn is_git_revision(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn is_version(value: &str) -> bool {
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

#[cfg(test)]
mod tests {
    use super::{RuntimePlatform, RuntimeReleaseLock};
    use serde_json::{Value, json};

    fn lock_value() -> Value {
        let asset = || {
            json!({
                "url": "https://api.github.com/repos/RupertLuo/catalyst-codex-private/releases/assets/1",
                "length": 1,
                "sha256": "a".repeat(64),
            })
        };
        json!({
            "schemaVersion": 3,
            "signingKeyId": "runtime-key",
            "signingPublicKeyPem": "-----BEGIN PUBLIC KEY-----\nfixture\n-----END PUBLIC KEY-----\n",
            "platforms": {
                "windows-x64": {
                    "releaseTag": "runtime-v0.1.0-dev.20",
                    "runtimeVersion": "0.1.0-dev.20",
                    "catalystPackageVersion": "0.1.0",
                    "codexRevision": "b".repeat(40),
                    "privateSkillBundleFormat": 3,
                    "privateProtocolVersion": 40,
                    "protocolSchemaDigest": "c".repeat(64),
                    "sourceCommit": "d".repeat(40),
                    "archive": asset(),
                    "manifest": asset(),
                    "signature": asset(),
                }
            }
        })
    }

    fn invalid(value: Value) -> bool {
        serde_json::from_value::<RuntimeReleaseLock>(value)
            .map(|lock| lock.validate().is_err())
            .unwrap_or(true)
    }

    #[test]
    fn exact_schema_v3_rejects_semantic_and_nested_shape_drift() {
        let mut cases = Vec::new();
        let mut schema_two = lock_value();
        schema_two["schemaVersion"] = 2.into();
        cases.push(schema_two);
        let mut empty_platforms = lock_value();
        empty_platforms["platforms"] = json!({});
        cases.push(empty_platforms);
        let mut illegal_version = lock_value();
        illegal_version["platforms"]["windows-x64"]["releaseTag"] = "runtime-vbad".into();
        illegal_version["platforms"]["windows-x64"]["runtimeVersion"] = "bad".into();
        cases.push(illegal_version);
        let mut empty_signing_root = lock_value();
        empty_signing_root["signingKeyId"] = "".into();
        cases.push(empty_signing_root);
        let mut nested_unknown = lock_value();
        nested_unknown["platforms"]["windows-x64"]["unexpected"] = true.into();
        cases.push(nested_unknown);

        for candidate in cases {
            assert!(invalid(candidate));
        }
    }

    #[test]
    fn platform_selection_reports_a_missing_target() {
        let mut value = lock_value();
        let windows = value["platforms"]
            .as_object_mut()
            .unwrap()
            .remove("windows-x64")
            .unwrap();
        value["platforms"]["darwin-arm64"] = windows;
        let lock: RuntimeReleaseLock = serde_json::from_value(value).unwrap();
        assert!(lock.validate().is_ok());
        assert!(lock.platform(RuntimePlatform::WindowsX64).is_none());
    }
}

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

use reqwest::Url;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

use crate::RuntimePlatform;

const LOCK_MAX_BYTES: u64 = 1024 * 1024;
const ARCHIVE_MAX_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const UNPACKED_MAX_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const FILE_COUNT_MAX: u64 = 100_000;
const PUBLIC_HOST: &str = "catalyst-desktop-runtime-prod-hz.oss-cn-hangzhou.aliyuncs.com";
const PUBLIC_PREFIX_V1: &str = "/desktop-runtime/v1";
const PUBLIC_PREFIX_V3: &str = "/desktop-runtime/v3";

#[derive(Clone, Copy, Debug, Deserialize, Serialize, Eq, Ord, PartialEq, PartialOrd)]
#[serde(rename_all = "lowercase")]
pub enum DesktopComponentName {
    Python,
    Pandoc,
    Node,
    Powershell,
    Funasr,
}

impl DesktopComponentName {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Python => "python",
            Self::Pandoc => "pandoc",
            Self::Node => "node",
            Self::Powershell => "powershell",
            Self::Funasr => "funasr",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesktopRuntimeComponent {
    pub name: DesktopComponentName,
    pub content_id: String,
    pub url: String,
    pub length: u64,
    pub sha256: String,
    pub manifest_sha256: String,
    pub file_count: u64,
    pub unpacked_length: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesktopRuntimePlatform {
    pub component_set_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest_digest: Option<String>,
    pub components: Vec<DesktopRuntimeComponent>,
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesktopRuntimeLock {
    pub schema_version: u32,
    pub published: bool,
    pub signing_key_id: String,
    pub signing_public_key_pem: String,
    pub platforms: BTreeMap<RuntimePlatform, DesktopRuntimePlatform>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DesktopRuntimeSelection {
    pub platform: RuntimePlatform,
    pub signing_key_id: String,
    pub signing_public_key_pem: String,
    pub component_set_id: String,
    pub lock_digest: String,
    pub components: Vec<DesktopRuntimeComponent>,
}

#[derive(Clone, Copy, Debug, Error, Eq, PartialEq)]
pub enum DesktopRuntimeLockError {
    #[error("desktop Runtime lock could not be read")]
    Io,
    #[error("desktop Runtime lock is invalid")]
    Invalid,
    #[error("desktop Runtime lock is not published")]
    Inactive,
    #[error("desktop Runtime platform is unsupported")]
    UnsupportedPlatform,
}

impl DesktopRuntimeLockError {
    pub const fn code(self) -> &'static str {
        match self {
            Self::Io => "desktop_runtime_lock_io",
            Self::Invalid => "desktop_runtime_lock_invalid",
            Self::Inactive => "desktop_runtime_lock_inactive",
            Self::UnsupportedPlatform => "desktop_runtime_platform_unsupported",
        }
    }
}

pub fn load_desktop_runtime_lock(
    path: &Path,
    platform: RuntimePlatform,
) -> Result<DesktopRuntimeSelection, DesktopRuntimeLockError> {
    let metadata = fs::metadata(path).map_err(|_| DesktopRuntimeLockError::Io)?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > LOCK_MAX_BYTES {
        return Err(DesktopRuntimeLockError::Invalid);
    }
    let document = fs::read(path).map_err(|_| DesktopRuntimeLockError::Io)?;
    let lock: DesktopRuntimeLock =
        serde_json::from_slice(&document).map_err(|_| DesktopRuntimeLockError::Invalid)?;
    let lock_digest = format!("{:x}", Sha256::digest(&document));
    lock.select_with_lock_digest(platform, lock_digest)
}

impl DesktopRuntimeLock {
    pub fn select(
        &self,
        platform: RuntimePlatform,
    ) -> Result<DesktopRuntimeSelection, DesktopRuntimeLockError> {
        let lock_digest = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(self).map_err(|_| DesktopRuntimeLockError::Invalid)?)
        );
        self.select_with_lock_digest(platform, lock_digest)
    }

    fn select_with_lock_digest(
        &self,
        platform: RuntimePlatform,
        lock_digest: String,
    ) -> Result<DesktopRuntimeSelection, DesktopRuntimeLockError> {
        if !matches!(self.schema_version, 2 | 3)
            || self.signing_key_id.trim().is_empty()
            || !self.signing_public_key_pem.contains("BEGIN PUBLIC KEY")
            || !self.signing_public_key_pem.contains("END PUBLIC KEY")
            || self.platforms.is_empty()
        {
            return Err(DesktopRuntimeLockError::Invalid);
        }
        if !matches!(
            platform,
            RuntimePlatform::DarwinArm64 | RuntimePlatform::WindowsX64
        ) {
            return Err(DesktopRuntimeLockError::UnsupportedPlatform);
        }
        let selected = self
            .platforms
            .get(&platform)
            .ok_or(DesktopRuntimeLockError::UnsupportedPlatform)?;
        selected.validate(platform, self.schema_version)?;
        if !self.published {
            return Err(DesktopRuntimeLockError::Inactive);
        }
        Ok(DesktopRuntimeSelection {
            platform,
            signing_key_id: self.signing_key_id.clone(),
            signing_public_key_pem: self.signing_public_key_pem.clone(),
            component_set_id: selected.component_set_id.clone(),
            lock_digest,
            components: selected.components.clone(),
        })
    }
}

impl DesktopRuntimePlatform {
    fn validate(
        &self,
        platform: RuntimePlatform,
        schema_version: u32,
    ) -> Result<(), DesktopRuntimeLockError> {
        let manifest_valid = match (schema_version, self.manifest_digest.as_deref()) {
            (2, Some(digest)) => is_lower_sha256(digest),
            (3, None) => true,
            _ => false,
        };
        if !is_lower_sha256(&self.component_set_id) || !manifest_valid {
            return Err(DesktopRuntimeLockError::Invalid);
        }
        let required = required_components(platform);
        let actual = self
            .components
            .iter()
            .map(|component| component.name)
            .collect::<BTreeSet<_>>();
        if actual.len() != self.components.len() || actual != required {
            return Err(DesktopRuntimeLockError::Invalid);
        }
        for component in &self.components {
            component.validate(platform, schema_version)?;
        }
        let expected_set_id = if schema_version == 2 {
            desktop_component_set_id(platform, &self.components)
        } else {
            desktop_component_set_id_v2(platform, &self.components)
        };
        if expected_set_id != self.component_set_id {
            return Err(DesktopRuntimeLockError::Invalid);
        }
        Ok(())
    }
}

pub fn desktop_component_set_id(
    platform: RuntimePlatform,
    components: &[DesktopRuntimeComponent],
) -> String {
    let mut selected = components
        .iter()
        .map(|component| {
            serde_json::json!({
                "contentId": component.content_id,
                "name": component.name.as_str(),
            })
        })
        .collect::<Vec<_>>();
    selected.sort_by(|left, right| {
        left["name"]
            .as_str()
            .unwrap_or_default()
            .cmp(right["name"].as_str().unwrap_or_default())
    });
    let document = serde_json::json!({
        "components": selected,
        "platform": platform.as_str(),
        "schemaVersion": 1,
    });
    let mut digest = Sha256::new();
    digest.update(b"catalyst-desktop-component-set-v1\0");
    digest.update(serde_json::to_vec(&document).expect("component-set document serializes"));
    format!("{:x}", digest.finalize())
}

pub fn desktop_component_set_id_v2(
    platform: RuntimePlatform,
    components: &[DesktopRuntimeComponent],
) -> String {
    let mut selected = components
        .iter()
        .map(|component| {
            serde_json::json!({
                "contentId": component.content_id,
                "name": component.name.as_str(),
                "sha256": component.sha256,
            })
        })
        .collect::<Vec<_>>();
    selected.sort_by(|left, right| {
        left["name"]
            .as_str()
            .unwrap_or_default()
            .cmp(right["name"].as_str().unwrap_or_default())
    });
    let document = serde_json::json!({
        "components": selected,
        "platform": platform.as_str(),
        "schemaVersion": 2,
    });
    let mut digest = Sha256::new();
    digest.update(b"catalyst-desktop-component-set-v2\0");
    digest.update(serde_json::to_vec(&document).expect("component-set document serializes"));
    format!("{:x}", digest.finalize())
}

impl DesktopRuntimeComponent {
    fn validate(
        &self,
        platform: RuntimePlatform,
        schema_version: u32,
    ) -> Result<(), DesktopRuntimeLockError> {
        if !is_lower_sha256(&self.content_id)
            || self.content_id != self.manifest_sha256
            || !is_lower_sha256(&self.sha256)
            || !is_lower_sha256(&self.manifest_sha256)
            || self.length == 0
            || self.length > ARCHIVE_MAX_BYTES
            || self.file_count == 0
            || self.file_count > FILE_COUNT_MAX
            || self.unpacked_length == 0
            || self.unpacked_length > UNPACKED_MAX_BYTES
        {
            return Err(DesktopRuntimeLockError::Invalid);
        }
        let (prefix, archive_identity) = if schema_version == 2 {
            (PUBLIC_PREFIX_V1, self.content_id.as_str())
        } else {
            (PUBLIC_PREFIX_V3, self.sha256.as_str())
        };
        let expected_path = format!(
            "{}/{}/{}/{}/{}.zip",
            prefix,
            platform.as_str(),
            self.name.as_str(),
            self.content_id,
            archive_identity
        );
        let url = Url::parse(&self.url).map_err(|_| DesktopRuntimeLockError::Invalid)?;
        if !validate_public_url(&url, &expected_path) {
            return Err(DesktopRuntimeLockError::Invalid);
        }
        Ok(())
    }
}

fn validate_public_url(url: &Url, expected_path: &str) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some(PUBLIC_HOST)
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && url.path() == expected_path
}

fn required_components(_platform: RuntimePlatform) -> BTreeSet<DesktopComponentName> {
    BTreeSet::from([DesktopComponentName::Funasr])
}

fn is_lower_sha256(value: &str) -> bool {
    is_lower_hex(value, 64)
}

fn is_lower_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

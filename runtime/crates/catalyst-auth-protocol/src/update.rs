use std::fmt;

use semver::Version;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateChannel {
    Internal,
    Stable,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum WindowsSigningPolicy {
    UnsignedInternal,
    Authenticode {
        publisher: String,
        thumbprint: String,
    },
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum WindowsReleaseStatus {
    WindowsComplete,
    CrossPlatformComplete,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdatePlatform {
    Win32,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateArchitecture {
    X64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct UpdateCheckRequest {
    pub current_version: String,
    pub channel: UpdateChannel,
    pub platform: UpdatePlatform,
    pub arch: UpdateArchitecture,
    pub app_id: String,
    pub anonymous_device_id: String,
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(transparent)]
pub struct ScopedFeedUrl(String);

impl ScopedFeedUrl {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for ScopedFeedUrl {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("ScopedFeedUrl([REDACTED])")
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DesktopRelease {
    pub release_id: String,
    pub version: String,
    pub channel: UpdateChannel,
    pub app_id: String,
    pub platform: UpdatePlatform,
    pub arch: UpdateArchitecture,
    pub mandatory: bool,
    pub minimum_supported_version: String,
    pub rollout_percentage: u8,
    pub release_notes: String,
    pub feed_url: ScopedFeedUrl,
    pub token_expires_at: i64,
    pub asset_length: u64,
    pub asset_sha512: String,
    pub asset_sha256: String,
    pub signing_subject: String,
    pub release_status: WindowsReleaseStatus,
    pub source_commit: String,
    pub manifest_length: u64,
    pub manifest_sha256: String,
    pub manifest_key_id: String,
    pub manifest_signature: String,
    pub signing_policy: WindowsSigningPolicy,
}

impl DesktopRelease {
    pub fn validate_for(
        &self,
        request: &UpdateCheckRequest,
        now: i64,
    ) -> Result<(), ReleaseValidationError> {
        if self.app_id != request.app_id {
            return Err(ReleaseValidationError::WrongAppId);
        }
        if self.channel != request.channel {
            return Err(ReleaseValidationError::WrongChannel);
        }
        if self.platform != request.platform {
            return Err(ReleaseValidationError::WrongPlatform);
        }
        if self.arch != request.arch {
            return Err(ReleaseValidationError::WrongArchitecture);
        }
        if self.token_expires_at <= now {
            return Err(ReleaseValidationError::ExpiredCredential);
        }
        let current = Version::parse(&request.current_version)
            .map_err(|_| ReleaseValidationError::InvalidCurrentVersion)?;
        let offered = Version::parse(&self.version)
            .map_err(|_| ReleaseValidationError::InvalidReleaseVersion)?;
        let minimum = Version::parse(&self.minimum_supported_version)
            .map_err(|_| ReleaseValidationError::InvalidMinimumVersion)?;
        if !offered.pre.is_empty() {
            return Err(ReleaseValidationError::UnstableVersion);
        }
        if minimum > offered {
            return Err(ReleaseValidationError::InvalidMinimumVersion);
        }
        if current < minimum && !self.mandatory {
            return Err(ReleaseValidationError::MandatoryRequired);
        }
        if offered <= current {
            return Err(ReleaseValidationError::Downgrade);
        }
        if self.rollout_percentage > 100 {
            return Err(ReleaseValidationError::InvalidRollout);
        }
        if self.asset_length == 0 {
            return Err(ReleaseValidationError::InvalidAssetLength);
        }
        if self.asset_sha512.len() != 128
            || !self
                .asset_sha512
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(ReleaseValidationError::InvalidAssetDigest);
        }
        if !valid_hex_digest(&self.asset_sha256, 64) {
            return Err(ReleaseValidationError::InvalidAssetDigest);
        }
        if url::Url::parse(self.feed_url.expose()).map_or(true, |url| {
            url.scheme() != "https" || url.host_str().is_none()
        }) {
            return Err(ReleaseValidationError::InsecureFeedUrl);
        }
        if self.release_id.trim().is_empty()
            || self.signing_subject.trim().is_empty()
            || !valid_hex_digest(&self.source_commit, 40)
        {
            return Err(ReleaseValidationError::InvalidReleaseIdentity);
        }
        if self.manifest_length == 0
            || !valid_hex_digest(&self.manifest_sha256, 64)
            || self.manifest_key_id.trim().is_empty()
            || self.manifest_signature.trim().is_empty()
        {
            return Err(ReleaseValidationError::InvalidManifestIdentity);
        }
        match (&self.signing_policy, self.channel) {
            (WindowsSigningPolicy::UnsignedInternal, UpdateChannel::Internal) => {}
            (
                WindowsSigningPolicy::Authenticode {
                    publisher,
                    thumbprint,
                },
                UpdateChannel::Stable,
            ) if !publisher.trim().is_empty()
                && valid_hex_digest(thumbprint, 40)
                && self.signing_subject == *publisher => {}
            _ => return Err(ReleaseValidationError::InvalidSigningPolicy),
        }
        Ok(())
    }
}

fn valid_hex_digest(value: &str, length: usize) -> bool {
    value.len() == length && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct UpdateCheckResponse {
    pub release: Option<DesktopRelease>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReleaseValidationError {
    WrongAppId,
    WrongChannel,
    WrongPlatform,
    WrongArchitecture,
    ExpiredCredential,
    InvalidCurrentVersion,
    InvalidReleaseVersion,
    UnstableVersion,
    InvalidMinimumVersion,
    Downgrade,
    InvalidRollout,
    InvalidAssetLength,
    InvalidAssetDigest,
    InsecureFeedUrl,
    InvalidReleaseIdentity,
    InvalidManifestIdentity,
    InvalidSigningPolicy,
    MandatoryRequired,
}

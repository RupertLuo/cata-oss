use std::fmt;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum UpdateLifecycleStateSnapshot {
    Idle,
    Checking,
    Available,
    Downloading,
    Downloaded,
    WaitingForIdle,
    ReadyToInstall,
    Installing,
    Failed,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub enum UpdateRecoveryOutcome {
    Committed,
    RolledBack,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct UpdateRecoverySnapshot {
    pub release_id: String,
    pub version: String,
    pub outcome: UpdateRecoveryOutcome,
    #[ts(type = "number")]
    pub occurred_at: i64,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct UpdateReleaseSnapshot {
    pub release_id: String,
    pub version: String,
    pub mandatory: bool,
    pub minimum_supported_version: String,
    pub release_notes: String,
    #[ts(type = "number")]
    pub asset_length: u64,
    pub asset_sha512: String,
    pub asset_sha256: String,
    pub signing_subject: String,
    pub release_status: String,
    pub source_commit: String,
    #[ts(type = "number")]
    pub manifest_length: u64,
    pub manifest_sha256: String,
    pub manifest_key_id: String,
    pub manifest_signature: String,
    pub signing_policy: String,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct UpdateStatusResponse {
    pub current_version: String,
    pub state: UpdateLifecycleStateSnapshot,
    pub release: Option<UpdateReleaseSnapshot>,
    pub error_code: Option<String>,
    pub recovery: Option<UpdateRecoverySnapshot>,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct UpdateCheckParams {
    pub current_version: String,
    pub platform: String,
    pub arch: String,
    pub app_id: String,
    pub anonymous_device_id: String,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct UpdateReleaseIdParams {
    pub release_id: String,
}

#[derive(Clone, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct UpdateDownloadCredentialResponse {
    pub release_id: String,
    pub feed_url: String,
    #[ts(type = "number")]
    pub token_expires_at: i64,
}

impl UpdateDownloadCredentialResponse {
    pub fn new(release_id: String, feed_url: String, token_expires_at: i64) -> Self {
        Self {
            release_id,
            feed_url,
            token_expires_at,
        }
    }
}

impl fmt::Debug for UpdateDownloadCredentialResponse {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("UpdateDownloadCredentialResponse")
            .field("release_id", &self.release_id)
            .field("feed_url", &"[REDACTED]")
            .field("token_expires_at", &self.token_expires_at)
            .finish()
    }
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct UpdateDownloadedParams {
    pub release_id: String,
    pub previous_installer_sha512: String,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename_all = "camelCase")]
pub struct UpdatePrepareInstallResponse {
    pub ready: bool,
}

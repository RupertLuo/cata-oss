use serde::Deserialize;
use serde::Serialize;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DesktopPlatform {
    Windows,
    Macos,
    Linux,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DesktopArchitecture {
    X64,
    Arm64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopHandshakeRequest {
    pub desktop_version: String,
    pub protocol_version: u32,
    pub platform: DesktopPlatform,
    pub arch: DesktopArchitecture,
    pub capabilities: Vec<String>,
    pub schema_digest: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct DesktopHandshakeResponse {
    pub app_server_version: String,
    pub codex_revision: String,
    pub minimum_protocol_version: u32,
    pub maximum_protocol_version: u32,
    pub capabilities: Vec<String>,
    pub schema_digest: String,
}

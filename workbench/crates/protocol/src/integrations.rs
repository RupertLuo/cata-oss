use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PluginTrust {
    BuiltIn,
    Reviewed,
    ThirdParty,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginCapabilityRootSnapshot {
    pub id: String,
    pub display_name: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginCatalogEntrySnapshot {
    pub id: String,
    pub version: Option<String>,
    pub available_version: Option<String>,
    pub update_available: bool,
    pub display_name: String,
    pub description: Option<String>,
    pub trust: PluginTrust,
    pub installed: bool,
    pub enabled: bool,
    pub permissions: Vec<String>,
    pub capability_roots: Vec<PluginCapabilityRootSnapshot>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginCatalogListResponse {
    pub plugins: Vec<PluginCatalogEntrySnapshot>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PluginGrantScope {
    TurnOnly,
    ThreadDefault,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginGrantSnapshot {
    pub plugin_id: String,
    pub version: String,
    pub capability_root_id: String,
    pub scope: PluginGrantScope,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadPluginGrantsReadParams {
    pub thread_id: String,
}

impl ThreadPluginGrantsReadParams {
    pub fn new(thread_id: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadPluginGrantsUpdateParams {
    pub thread_id: String,
    pub expected_revision: i64,
    pub grants: Vec<PluginGrantSnapshot>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThreadPluginGrantsSnapshot {
    pub thread_id: String,
    pub revision: i64,
    pub grants: Vec<PluginGrantSnapshot>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum McpAuthStatus {
    Unsupported,
    NotLoggedIn,
    BearerToken,
    OAuth,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpServerRuntimeSnapshot {
    pub name: String,
    pub server_name: Option<String>,
    pub server_version: Option<String>,
    pub auth_status: McpAuthStatus,
    pub tool_names: Vec<String>,
    pub resource_count: usize,
    pub resource_template_count: usize,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpServerConfigSnapshot {
    pub name: String,
    pub enabled: bool,
    pub required: bool,
    pub transport: McpServerTransportSnapshot,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum McpServerTransportSnapshot {
    Stdio {
        command_label: String,
        argument_count: usize,
        environment_variables: Vec<String>,
        managed_recipe: Option<McpManagedRecipeSnapshot>,
    },
    Http {
        endpoint_label: String,
        bearer_token_environment_variable: Option<String>,
        header_environment_variables: BTreeMap<String, String>,
    },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpOauthStartSnapshot {
    pub authorization_url: String,
}

#[derive(Clone, Debug, Eq, Hash, PartialEq, Serialize)]
#[serde(transparent)]
pub struct McpServerName(String);

impl McpServerName {
    pub fn parse(value: impl Into<String>) -> Result<Self, IntegrationValidationError> {
        let value = value.into();
        validate_identifier(&value, 64)?;
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerConfigRequest {
    name: String,
    enabled: bool,
    required: bool,
    transport: McpServerTransportRequest,
}

impl McpServerConfigRequest {
    pub fn stdio_recipe(
        name: impl Into<String>,
        recipe: McpStdioRecipe,
        resolved_project_path: Option<String>,
    ) -> Result<Self, IntegrationValidationError> {
        let name = name.into();
        validate_identifier(&name, 64)?;
        let (command, args) = recipe.compile(resolved_project_path)?;
        Ok(Self {
            name,
            enabled: true,
            required: false,
            transport: McpServerTransportRequest::Stdio {
                command,
                args,
                env_vars: Vec::new(),
            },
        })
    }

    pub fn http(
        name: impl Into<String>,
        url: impl Into<String>,
        bearer_token_env_var: Option<String>,
        env_http_headers: Vec<McpHeaderEnvironmentVariable>,
    ) -> Result<Self, IntegrationValidationError> {
        Self::validate(RawMcpServerConfigRequest {
            name: name.into(),
            enabled: true,
            required: false,
            transport: RawMcpServerTransportRequest::Http {
                url: url.into(),
                bearer_token_env_var,
                env_http_headers,
            },
        })
    }

    pub fn with_state(mut self, enabled: bool, required: bool) -> Self {
        self.enabled = enabled;
        self.required = required;
        self
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn enabled(&self) -> bool {
        self.enabled
    }

    pub fn required(&self) -> bool {
        self.required
    }

    pub fn transport(&self) -> &McpServerTransportRequest {
        &self.transport
    }

    fn validate(raw: RawMcpServerConfigRequest) -> Result<Self, IntegrationValidationError> {
        validate_identifier(&raw.name, 64)?;
        let transport = match raw.transport {
            RawMcpServerTransportRequest::Http {
                url,
                bearer_token_env_var,
                env_http_headers,
            } => {
                validate_https_url(&url)?;
                if let Some(name) = bearer_token_env_var.as_deref() {
                    validate_environment_name(name)?;
                }
                if env_http_headers.len() > 64 {
                    return Err(IntegrationValidationError::TooManyValues);
                }
                let mut headers = BTreeMap::new();
                for header in env_http_headers {
                    validate_header_name(&header.header)?;
                    validate_environment_name(&header.environment_variable)?;
                    if headers
                        .insert(header.header, header.environment_variable)
                        .is_some()
                    {
                        return Err(IntegrationValidationError::DuplicateValue);
                    }
                }
                McpServerTransportRequest::Http {
                    url,
                    bearer_token_env_var,
                    env_http_headers: headers,
                }
            }
        };
        Ok(Self {
            name: raw.name,
            enabled: raw.enabled,
            required: raw.required,
            transport,
        })
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpManagedRecipeSnapshot {
    pub recipe: McpStdioRecipe,
    pub resolved_project_path: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum McpServerTransportRequest {
    Stdio {
        command: String,
        args: Vec<String>,
        env_vars: Vec<String>,
    },
    Http {
        url: String,
        bearer_token_env_var: Option<String>,
        env_http_headers: BTreeMap<String, String>,
    },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawMcpServerConfigRequest {
    name: String,
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default)]
    required: bool,
    transport: RawMcpServerTransportRequest,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum RawMcpServerTransportRequest {
    Http {
        url: String,
        #[serde(default)]
        bearer_token_env_var: Option<String>,
        #[serde(default)]
        env_http_headers: Vec<McpHeaderEnvironmentVariable>,
    },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpHeaderEnvironmentVariable {
    pub header: String,
    pub environment_variable: String,
}

#[derive(Clone, Debug, Eq, Error, PartialEq)]
pub enum IntegrationValidationError {
    #[error("invalid identifier")]
    InvalidIdentifier,
    #[error("invalid command")]
    InvalidCommand,
    #[error("invalid URL")]
    InvalidUrl,
    #[error("invalid environment variable name")]
    InvalidEnvironmentVariable,
    #[error("invalid header name")]
    InvalidHeader,
    #[error("too many values")]
    TooManyValues,
    #[error("value is too long")]
    ValueTooLong,
    #[error("duplicate value")]
    DuplicateValue,
    #[error("inline credential values are not allowed")]
    InlineCredential,
    #[error("unsupported MCP stdio recipe")]
    UnsupportedRecipe,
    #[error("invalid MCP project reference")]
    InvalidProjectReference,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum McpStdioRecipe {
    FilesystemNpxV1,
    FetchUvxV1,
}

impl McpStdioRecipe {
    pub fn parse(id: &str, version: &str) -> Result<Self, IntegrationValidationError> {
        match (id, version) {
            ("filesystem-npx", "1") => Ok(Self::FilesystemNpxV1),
            ("fetch-uvx", "1") => Ok(Self::FetchUvxV1),
            _ => Err(IntegrationValidationError::UnsupportedRecipe),
        }
    }

    pub const fn id(self) -> &'static str {
        match self {
            Self::FilesystemNpxV1 => "filesystem-npx",
            Self::FetchUvxV1 => "fetch-uvx",
        }
    }

    pub const fn version(self) -> &'static str {
        "1"
    }

    pub const fn requires_project(self) -> bool {
        match self {
            Self::FilesystemNpxV1 => true,
            Self::FetchUvxV1 => false,
        }
    }

    fn compile(
        self,
        resolved_project_path: Option<String>,
    ) -> Result<(String, Vec<String>), IntegrationValidationError> {
        match (self, resolved_project_path) {
            (Self::FilesystemNpxV1, Some(project_path)) if !project_path.trim().is_empty() => Ok((
                "npx".into(),
                vec![
                    "-y".into(),
                    "@modelcontextprotocol/server-filesystem".into(),
                    project_path,
                ],
            )),
            (Self::FetchUvxV1, None) => Ok(("uvx".into(), vec!["mcp-server-fetch".into()])),
            _ => Err(IntegrationValidationError::InvalidProjectReference),
        }
    }
}

fn default_true() -> bool {
    true
}

fn validate_identifier(value: &str, max: usize) -> Result<(), IntegrationValidationError> {
    if value.is_empty()
        || value.chars().count() > max
        || !value
            .chars()
            .next()
            .is_some_and(|character| character.is_ascii_alphanumeric())
        || !value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
    {
        return Err(IntegrationValidationError::InvalidIdentifier);
    }
    Ok(())
}

fn validate_environment_name(value: &str) -> Result<(), IntegrationValidationError> {
    if value.is_empty()
        || value.chars().count() > 128
        || !value
            .chars()
            .next()
            .is_some_and(|character| character.is_ascii_uppercase() || character == '_')
        || !value.chars().all(|character| {
            character.is_ascii_uppercase() || character.is_ascii_digit() || character == '_'
        })
    {
        return Err(IntegrationValidationError::InvalidEnvironmentVariable);
    }
    Ok(())
}

fn validate_https_url(value: &str) -> Result<(), IntegrationValidationError> {
    if value.chars().count() > 2_048 || value.chars().any(char::is_whitespace) {
        return Err(IntegrationValidationError::InvalidUrl);
    }
    let Some(rest) = value.strip_prefix("https://") else {
        return Err(IntegrationValidationError::InvalidUrl);
    };
    let authority = rest.split('/').next().unwrap_or_default();
    if authority.is_empty() || authority.contains('@') || authority.starts_with('.') {
        return Err(IntegrationValidationError::InvalidUrl);
    }
    if rest.contains('?') || rest.contains('#') {
        return Err(IntegrationValidationError::InvalidUrl);
    }
    Ok(())
}

fn validate_header_name(value: &str) -> Result<(), IntegrationValidationError> {
    if value.is_empty()
        || value.chars().count() > 128
        || !value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
        || matches!(
            value.to_ascii_lowercase().as_str(),
            "authorization"
                | "proxy-authorization"
                | "cookie"
                | "set-cookie"
                | "x-api-key"
                | "api-key"
                | "x-auth-token"
                | "x-access-token"
        )
    {
        return Err(IntegrationValidationError::InvalidHeader);
    }
    Ok(())
}

#![allow(
    dead_code,
    reason = "strict wire adapters intentionally decode fields that never reach public projections"
)]

use std::collections::{BTreeMap, BTreeSet};

use catalyst_protocol::{
    McpAuthStatus, McpManagedRecipeSnapshot, McpOauthStartSnapshot, McpServerConfigRequest,
    McpServerConfigSnapshot, McpServerName, McpServerRuntimeSnapshot, McpServerTransportRequest,
    McpServerTransportSnapshot, McpStdioRecipe, PluginCatalogListResponse,
    ThreadPluginGrantsReadParams, ThreadPluginGrantsSnapshot, ThreadPluginGrantsUpdateParams,
};
use serde::{Deserialize, Serialize};

use crate::conversation::require_id;
use crate::{CodexRuntimeSession, SessionError};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PluginInstallOutcome {
    pub apps_needing_auth: usize,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct McpConfigWriteOutcome {
    pub overridden: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSkillSnapshot {
    pub name: String,
    pub description: String,
    pub short_description: Option<String>,
    pub interface: Option<LocalSkillInterface>,
    pub path: String,
    pub scope: String,
    pub enabled: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSkillInterface {
    pub display_name: Option<String>,
    pub short_description: Option<String>,
}

#[derive(Deserialize)]
struct SkillsListResponseWire {
    data: Vec<SkillsListEntryWire>,
}

#[derive(Deserialize)]
struct SkillsListEntryWire {
    skills: Vec<LocalSkillSnapshot>,
    #[serde(default)]
    errors: Vec<SkillErrorWire>,
}

#[derive(Deserialize)]
struct SkillErrorWire {
    path: String,
    message: String,
}

#[derive(Clone, Debug)]
pub struct LocalSkillCatalogSnapshot {
    pub skills: Vec<LocalSkillSnapshot>,
    pub incomplete: bool,
}

impl CodexRuntimeSession {
    pub async fn list_local_skills(&self) -> Result<Vec<LocalSkillSnapshot>, SessionError> {
        Ok(self.read_local_skill_catalog().await?.skills)
    }

    pub async fn read_local_skill_catalog(
        &self,
    ) -> Result<LocalSkillCatalogSnapshot, SessionError> {
        let response: SkillsListResponseWire = self
            .typed_request("skills/list", serde_json::json!({"forceReload": true}))
            .await?;
        let mut seen = BTreeSet::new();
        let incomplete = response.data.iter().any(|entry| !entry.errors.is_empty());
        let skills = response
            .data
            .into_iter()
            .flat_map(|entry| entry.skills)
            .filter(|skill| seen.insert(skill.path.clone()))
            .collect();
        Ok(LocalSkillCatalogSnapshot { skills, incomplete })
    }

    pub async fn set_local_skill_enabled(
        &self,
        path: &str,
        enabled: bool,
    ) -> Result<bool, SessionError> {
        let response: SkillsConfigWriteResponseWire = self
            .typed_request(
                "skills/config/write",
                SkillsConfigWriteParamsWire {
                    path: Some(path.into()),
                    name: None,
                    enabled,
                },
            )
            .await?;
        Ok(response.effective_enabled)
    }

    pub async fn set_skill_enabled(&self, name: &str, enabled: bool) -> Result<bool, SessionError> {
        McpServerName::parse(name).map_err(|_| SessionError::InvalidResponse)?;
        let response: SkillsConfigWriteResponseWire = self
            .typed_request(
                "skills/config/write",
                SkillsConfigWriteParamsWire {
                    path: None,
                    name: Some(name.to_string()),
                    enabled,
                },
            )
            .await?;
        Ok(response.effective_enabled)
    }

    pub async fn plugin_catalog(&self) -> Result<PluginCatalogListResponse, SessionError> {
        self.plugin_catalog_with_refresh(false).await
    }

    pub async fn refresh_plugin_catalog(&self) -> Result<PluginCatalogListResponse, SessionError> {
        self.plugin_catalog_with_refresh(true).await
    }

    async fn plugin_catalog_with_refresh(
        &self,
        refresh: bool,
    ) -> Result<PluginCatalogListResponse, SessionError> {
        self.typed_request(
            "catalyst/plugins/catalog/list",
            PluginCatalogListParamsWire { refresh },
        )
        .await
    }

    pub async fn read_skill_enablement_by_name(
        &self,
    ) -> Result<BTreeMap<String, bool>, SessionError> {
        let response: ConfigReadResponseWire = self
            .typed_request(
                "config/read",
                ConfigReadParamsWire {
                    include_layers: false,
                    cwd: None,
                },
            )
            .await?;
        let config = response
            .config
            .as_object()
            .ok_or(SessionError::InvalidResponse)?;
        let Some(skills) = config.get("skills").filter(|value| !value.is_null()) else {
            return Ok(BTreeMap::new());
        };
        let skills: SkillsConfigWire =
            serde_json::from_value(skills.clone()).map_err(|_| SessionError::InvalidResponse)?;
        let mut enablement = BTreeMap::new();
        for skill in skills.config {
            match (skill.path, skill.name) {
                (Some(_), None) => {}
                (None, Some(name)) => {
                    if enablement.insert(name, skill.enabled).is_some() {
                        return Err(SessionError::InvalidResponse);
                    }
                }
                _ => return Err(SessionError::InvalidResponse),
            }
        }
        Ok(enablement)
    }

    pub async fn read_thread_plugin_grants(
        &self,
        thread_id: &str,
    ) -> Result<ThreadPluginGrantsSnapshot, SessionError> {
        let response: ThreadPluginGrantsSnapshot = self
            .typed_request(
                "catalyst/plugins/thread/grants/read",
                ThreadPluginGrantsReadParams::new(thread_id),
            )
            .await?;
        require_id(&response.thread_id, thread_id)?;
        Ok(response)
    }

    pub async fn update_thread_plugin_grants(
        &self,
        params: ThreadPluginGrantsUpdateParams,
    ) -> Result<ThreadPluginGrantsSnapshot, SessionError> {
        let thread_id = params.thread_id.clone();
        let response: ThreadPluginGrantsSnapshot = self
            .typed_request("catalyst/plugins/thread/grants/update", params)
            .await?;
        require_id(&response.thread_id, &thread_id)?;
        Ok(response)
    }

    pub async fn install_plugin_by_id(
        &self,
        plugin_id: &str,
    ) -> Result<PluginInstallOutcome, SessionError> {
        let response: PluginListResponseWire = self
            .typed_request(
                "plugin/list",
                PluginListParamsWire {
                    cwds: None,
                    marketplace_kinds: None,
                },
            )
            .await?;
        let mut candidates = response
            .marketplaces
            .into_iter()
            .flat_map(|marketplace| {
                marketplace
                    .plugins
                    .into_iter()
                    .filter(move |plugin| plugin.id == plugin_id)
                    .map(move |plugin| (marketplace.name.clone(), marketplace.path.clone(), plugin))
            })
            .filter(|(_, _, plugin)| {
                !plugin.installed
                    && plugin.install_policy == PluginInstallPolicyWire::Available
                    && plugin.availability == PluginAvailabilityWire::Available
            });
        let candidate = candidates.next().ok_or(SessionError::PluginNotFound)?;
        if candidates.next().is_some() {
            return Err(SessionError::PluginSourceAmbiguous);
        }
        let (marketplace_name, marketplace_path, plugin) = candidate;
        let (marketplace_path, remote_marketplace_name) = match plugin.source {
            PluginSourceWire::Remote => {
                if marketplace_path.is_some() {
                    return Err(SessionError::InvalidResponse);
                }
                (None, Some(marketplace_name))
            }
            PluginSourceWire::Local { .. }
            | PluginSourceWire::Git { .. }
            | PluginSourceWire::Npm { .. } => (
                Some(marketplace_path.ok_or(SessionError::InvalidResponse)?),
                None,
            ),
        };
        let installed: PluginInstallResponseWire = self
            .typed_request(
                "plugin/install",
                PluginInstallParamsWire {
                    marketplace_path,
                    remote_marketplace_name,
                    plugin_name: plugin.name,
                },
            )
            .await?;
        Ok(PluginInstallOutcome {
            apps_needing_auth: installed.apps_needing_auth.len(),
        })
    }

    pub async fn uninstall_plugin(&self, plugin_id: &str) -> Result<(), SessionError> {
        let _: PluginUninstallResponseWire = self
            .typed_request(
                "plugin/uninstall",
                PluginUninstallParamsWire {
                    plugin_id: plugin_id.to_string(),
                },
            )
            .await?;
        Ok(())
    }

    pub async fn list_mcp_server_status(
        &self,
        thread_id: Option<&str>,
    ) -> Result<Vec<McpServerRuntimeSnapshot>, SessionError> {
        let response: ListMcpServerStatusResponseWire = self
            .typed_request(
                "mcpServerStatus/list",
                ListMcpServerStatusParamsWire {
                    cursor: None,
                    limit: None,
                    detail: McpServerStatusDetailWire::ToolsAndAuthOnly,
                    thread_id: thread_id.map(str::to_string),
                },
            )
            .await?;
        if response.next_cursor.is_some() {
            return Err(SessionError::InvalidResponse);
        }
        let mut snapshots = response
            .data
            .into_iter()
            .map(|status| {
                let mut tool_names = status.tools.into_keys().collect::<Vec<_>>();
                tool_names.sort();
                McpServerRuntimeSnapshot {
                    name: status.name,
                    server_name: status
                        .server_info
                        .as_ref()
                        .map(|server| server.name.clone()),
                    server_version: status.server_info.map(|server| server.version),
                    auth_status: status.auth_status.into(),
                    tool_names,
                    resource_count: status.resources.len(),
                    resource_template_count: status.resource_templates.len(),
                }
            })
            .collect::<Vec<_>>();
        snapshots.sort_by(|left, right| left.name.cmp(&right.name));
        Ok(snapshots)
    }

    pub async fn read_mcp_server_configs(
        &self,
    ) -> Result<Vec<McpServerConfigSnapshot>, SessionError> {
        let response: ConfigReadResponseWire = self
            .typed_request(
                "config/read",
                ConfigReadParamsWire {
                    include_layers: false,
                    cwd: None,
                },
            )
            .await?;
        let config = response
            .config
            .as_object()
            .ok_or(SessionError::InvalidResponse)?;
        let servers = config
            .get("mcp_servers")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({}));
        let servers: BTreeMap<String, McpServerConfigWire> =
            serde_json::from_value(servers).map_err(|_| SessionError::InvalidResponse)?;
        servers
            .into_iter()
            .map(|(name, server)| sanitize_mcp_server(name, server))
            .collect()
    }

    pub async fn write_mcp_server_config(
        &self,
        request: McpServerConfigRequest,
    ) -> Result<McpConfigWriteOutcome, SessionError> {
        let outcome = self.write_mcp_server_config_value(request).await?;
        self.reload_mcp_servers().await?;
        Ok(outcome)
    }

    pub async fn write_mcp_server_config_value(
        &self,
        request: McpServerConfigRequest,
    ) -> Result<McpConfigWriteOutcome, SessionError> {
        let key_path = format!("mcp_servers.{}", request.name());
        let value = mcp_config_value(&request);
        let response: ConfigWriteResponseWire = self
            .typed_request(
                "config/value/write",
                ConfigValueWriteParamsWire {
                    key_path,
                    value,
                    merge_strategy: MergeStrategyWire::Replace,
                    file_path: None,
                    expected_version: None,
                },
            )
            .await?;
        let overridden = response.status == WriteStatusWire::OkOverridden;
        Ok(McpConfigWriteOutcome { overridden })
    }

    pub async fn remove_mcp_server(
        &self,
        name: &McpServerName,
    ) -> Result<McpConfigWriteOutcome, SessionError> {
        let outcome = self.remove_mcp_server_value(name).await?;
        self.reload_mcp_servers().await?;
        Ok(outcome)
    }

    pub async fn remove_mcp_server_value(
        &self,
        name: &McpServerName,
    ) -> Result<McpConfigWriteOutcome, SessionError> {
        let response: ConfigWriteResponseWire = self
            .typed_request(
                "config/value/write",
                ConfigValueWriteParamsWire {
                    key_path: format!("mcp_servers.{}", name.as_str()),
                    value: serde_json::Value::Null,
                    merge_strategy: MergeStrategyWire::Replace,
                    file_path: None,
                    expected_version: None,
                },
            )
            .await?;
        let overridden = response.status == WriteStatusWire::OkOverridden;
        Ok(McpConfigWriteOutcome { overridden })
    }

    pub async fn start_mcp_oauth(
        &self,
        name: &str,
        thread_id: Option<&str>,
    ) -> Result<McpOauthStartSnapshot, SessionError> {
        let name = McpServerName::parse(name).map_err(|_| SessionError::InvalidResponse)?;
        let response: McpOauthLoginResponseWire = self
            .typed_request(
                "mcpServer/oauth/login",
                McpOauthLoginParamsWire {
                    name: name.as_str().to_string(),
                    thread_id: thread_id.map(str::to_string),
                    scopes: Some(Vec::new()),
                    timeout_secs: None,
                },
            )
            .await?;
        if !valid_oauth_authorization_url(&response.authorization_url) {
            return Err(SessionError::InvalidResponse);
        }
        Ok(McpOauthStartSnapshot {
            authorization_url: response.authorization_url,
        })
    }

    pub async fn reload_mcp_servers(&self) -> Result<(), SessionError> {
        let _: McpServerRefreshResponseWire = self
            .typed_request("config/mcpServer/reload", Option::<()>::None)
            .await?;
        Ok(())
    }
}

fn mcp_config_value(request: &McpServerConfigRequest) -> serde_json::Value {
    let mut value = serde_json::Map::new();
    match request.transport() {
        McpServerTransportRequest::Stdio {
            command,
            args,
            env_vars,
        } => {
            value.insert("command".into(), serde_json::json!(command));
            value.insert("args".into(), serde_json::json!(args));
            value.insert("env_vars".into(), serde_json::json!(env_vars));
        }
        McpServerTransportRequest::Http {
            url,
            bearer_token_env_var,
            env_http_headers,
        } => {
            value.insert("url".into(), serde_json::json!(url));
            if let Some(name) = bearer_token_env_var {
                value.insert("bearer_token_env_var".into(), serde_json::json!(name));
            }
            value.insert(
                "env_http_headers".into(),
                serde_json::json!(env_http_headers),
            );
        }
    }
    value.insert("enabled".into(), serde_json::json!(request.enabled()));
    value.insert("required".into(), serde_json::json!(request.required()));
    serde_json::Value::Object(value)
}

fn sanitize_mcp_server(
    name: String,
    server: McpServerConfigWire,
) -> Result<McpServerConfigSnapshot, SessionError> {
    if server.bearer_token.is_some()
        || server
            .http_headers
            .as_ref()
            .is_some_and(|headers| !headers.is_empty())
    {
        return Err(SessionError::InvalidResponse);
    }
    let transport = match (server.command, server.url) {
        (Some(command), None) => {
            let has_environment = server.env.as_ref().is_some_and(|env| !env.is_empty())
                || !server.env_vars.is_empty();
            let managed_recipe = if has_environment {
                None
            } else {
                match (command.as_str(), server.args.as_slice()) {
                    ("npx", [yes, package, project_path])
                        if yes == "-y"
                            && package == "@modelcontextprotocol/server-filesystem"
                            && !project_path.is_empty() =>
                    {
                        Some(McpManagedRecipeSnapshot {
                            recipe: McpStdioRecipe::FilesystemNpxV1,
                            resolved_project_path: Some(project_path.clone()),
                        })
                    }
                    ("uvx", [package]) if package == "mcp-server-fetch" => {
                        Some(McpManagedRecipeSnapshot {
                            recipe: McpStdioRecipe::FetchUvxV1,
                            resolved_project_path: None,
                        })
                    }
                    _ => None,
                }
            };
            if command
                .rsplit(['/', '\\'])
                .next()
                .filter(|value| !value.is_empty())
                .is_none()
            {
                return Err(SessionError::InvalidResponse);
            }
            let command_label = match managed_recipe.as_ref().map(|recipe| recipe.recipe) {
                Some(McpStdioRecipe::FilesystemNpxV1) => "npx",
                Some(McpStdioRecipe::FetchUvxV1) => "uvx",
                None => "unmanaged stdio",
            }
            .to_string();
            let mut environment_variables = server
                .env
                .unwrap_or_default()
                .into_keys()
                .chain(
                    server
                        .env_vars
                        .into_iter()
                        .map(McpEnvironmentVariableWire::name),
                )
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect::<Vec<_>>();
            environment_variables.sort();
            if environment_variables
                .iter()
                .any(|name| !valid_environment_name(name))
            {
                return Err(SessionError::InvalidResponse);
            }
            McpServerTransportSnapshot::Stdio {
                command_label,
                argument_count: server.args.len(),
                environment_variables,
                managed_recipe,
            }
        }
        (None, Some(url)) => {
            if server
                .bearer_token_env_var
                .as_deref()
                .is_some_and(|name| !valid_environment_name(name))
            {
                return Err(SessionError::InvalidResponse);
            }
            let headers = server.env_http_headers.unwrap_or_default();
            if headers.iter().any(|(header, environment_variable)| {
                !valid_header_name(header)
                    || sensitive_header_name(header)
                    || !valid_environment_name(environment_variable)
            }) {
                return Err(SessionError::InvalidResponse);
            }
            McpServerTransportSnapshot::Http {
                endpoint_label: safe_endpoint_label(&url)?,
                bearer_token_environment_variable: server.bearer_token_env_var,
                header_environment_variables: headers,
            }
        }
        _ => return Err(SessionError::InvalidResponse),
    };
    Ok(McpServerConfigSnapshot {
        name,
        enabled: server.enabled.unwrap_or(true),
        required: server.required.unwrap_or(false),
        transport,
    })
}

fn safe_endpoint_label(url: &str) -> Result<String, SessionError> {
    if url.chars().count() > 2_048 || url.chars().any(char::is_whitespace) {
        return Err(SessionError::InvalidResponse);
    }
    let (scheme, rest) = url.split_once("://").ok_or(SessionError::InvalidResponse)?;
    if !matches!(scheme, "http" | "https") {
        return Err(SessionError::InvalidResponse);
    }
    if rest.contains('?') || rest.contains('#') {
        return Err(SessionError::InvalidResponse);
    }
    let authority = rest.split('/').next().unwrap_or_default();
    if authority.is_empty() || authority.contains('@') {
        return Err(SessionError::InvalidResponse);
    }
    Ok(format!("{scheme}://{rest}"))
}

fn valid_oauth_authorization_url(url: &str) -> bool {
    if url.chars().count() > 4_096 || url.chars().any(char::is_whitespace) {
        return false;
    }
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    !authority.is_empty()
        && !authority.contains('@')
        && !url.contains('#')
        && oauth_query_parameters_allowed(url)
}

fn valid_environment_name(value: &str) -> bool {
    !value.is_empty()
        && value.chars().count() <= 128
        && value
            .chars()
            .next()
            .is_some_and(|character| character.is_ascii_uppercase() || character == '_')
        && value.chars().all(|character| {
            character.is_ascii_uppercase() || character.is_ascii_digit() || character == '_'
        })
}

fn valid_header_name(value: &str) -> bool {
    !value.is_empty()
        && value.chars().count() <= 128
        && value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
}

fn sensitive_header_name(value: &str) -> bool {
    matches!(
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
}

fn oauth_query_parameters_allowed(value: &str) -> bool {
    let Some((_, query)) = value.split_once('?') else {
        return true;
    };
    if query.is_empty() {
        return false;
    }
    let mut seen = BTreeSet::new();
    query.split('&').all(|pair| {
        if pair.is_empty() {
            return false;
        }
        let raw_name = pair.split_once('=').map_or(pair, |(name, _)| name);
        let Some(name) = decode_oauth_parameter_name(raw_name) else {
            return false;
        };
        let allowed = matches!(
            name.as_str(),
            "response_type"
                | "client_id"
                | "redirect_uri"
                | "scope"
                | "state"
                | "code_challenge"
                | "code_challenge_method"
                | "resource"
                | "audience"
                | "prompt"
                | "login_hint"
                | "nonce"
                | "response_mode"
        );
        allowed && (name == "resource" || seen.insert(name))
    })
}

fn decode_oauth_parameter_name(value: &str) -> Option<String> {
    if value.is_empty() {
        return None;
    }
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                let high = decode_hex(*bytes.get(index + 1)?)?;
                let low = decode_hex(*bytes.get(index + 2)?)?;
                decoded.push((high << 4) | low);
                index += 3;
            }
            b'+' => {
                decoded.push(b' ');
                index += 1;
            }
            byte => {
                decoded.push(byte);
                index += 1;
            }
        }
    }
    let decoded = String::from_utf8(decoded).ok()?;
    decoded
        .chars()
        .all(|character| character.is_ascii_lowercase() || character == '_')
        .then_some(decoded)
}

fn decode_hex(value: u8) -> Option<u8> {
    match value {
        b'0'..=b'9' => Some(value - b'0'),
        b'a'..=b'f' => Some(value - b'a' + 10),
        b'A'..=b'F' => Some(value - b'A' + 10),
        _ => None,
    }
}

impl From<McpAuthStatusWire> for McpAuthStatus {
    fn from(value: McpAuthStatusWire) -> Self {
        match value {
            McpAuthStatusWire::Unsupported => Self::Unsupported,
            McpAuthStatusWire::NotLoggedIn => Self::NotLoggedIn,
            McpAuthStatusWire::BearerToken => Self::BearerToken,
            McpAuthStatusWire::OAuth => Self::OAuth,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PluginListParamsWire {
    cwds: Option<Vec<String>>,
    marketplace_kinds: Option<Vec<String>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PluginCatalogListParamsWire {
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    refresh: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PluginListResponseWire {
    marketplaces: Vec<PluginMarketplaceWire>,
    marketplace_load_errors: Vec<MarketplaceLoadErrorWire>,
    featured_plugin_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MarketplaceLoadErrorWire {
    marketplace_path: String,
    message: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PluginMarketplaceWire {
    name: String,
    path: Option<String>,
    interface: Option<MarketplaceInterfaceWire>,
    plugins: Vec<PluginSummaryWire>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MarketplaceInterfaceWire {
    display_name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PluginSummaryWire {
    id: String,
    remote_plugin_id: Option<String>,
    #[serde(default)]
    local_version: Option<String>,
    name: String,
    share_context: Option<PluginShareContextWire>,
    source: PluginSourceWire,
    installed: bool,
    enabled: bool,
    install_policy: PluginInstallPolicyWire,
    auth_policy: PluginAuthPolicyWire,
    #[serde(default)]
    availability: PluginAvailabilityWire,
    interface: Option<PluginInterfaceWire>,
    #[serde(default)]
    keywords: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PluginShareContextWire {
    remote_plugin_id: String,
    #[serde(default)]
    remote_version: Option<String>,
    discoverability: Option<serde_json::Value>,
    share_url: Option<String>,
    creator_account_user_id: Option<String>,
    creator_name: Option<String>,
    share_principals: Option<Vec<serde_json::Value>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PluginInterfaceWire {
    display_name: Option<String>,
    short_description: Option<String>,
    long_description: Option<String>,
    developer_name: Option<String>,
    category: Option<String>,
    capabilities: Vec<String>,
    website_url: Option<String>,
    privacy_policy_url: Option<String>,
    terms_of_service_url: Option<String>,
    default_prompt: Option<Vec<String>>,
    brand_color: Option<String>,
    composer_icon: Option<String>,
    composer_icon_url: Option<String>,
    logo: Option<String>,
    logo_dark: Option<String>,
    logo_url: Option<String>,
    logo_url_dark: Option<String>,
    screenshots: Vec<String>,
    screenshot_urls: Vec<String>,
}

#[derive(Deserialize, Eq, PartialEq)]
enum PluginInstallPolicyWire {
    #[serde(rename = "NOT_AVAILABLE")]
    NotAvailable,
    #[serde(rename = "AVAILABLE")]
    Available,
    #[serde(rename = "INSTALLED_BY_DEFAULT")]
    InstalledByDefault,
}

#[derive(Deserialize)]
enum PluginAuthPolicyWire {
    #[serde(rename = "ON_INSTALL")]
    OnInstall,
    #[serde(rename = "ON_USE")]
    OnUse,
}

#[derive(Default, Deserialize, Eq, PartialEq)]
enum PluginAvailabilityWire {
    #[default]
    #[serde(rename = "AVAILABLE", alias = "ENABLED")]
    Available,
    #[serde(rename = "DISABLED_BY_ADMIN")]
    DisabledByAdmin,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum PluginSourceWire {
    Local {
        path: String,
    },
    Git {
        url: String,
        path: Option<String>,
        #[serde(rename = "ref")]
        ref_name: Option<String>,
        sha: Option<String>,
    },
    Npm {
        package: String,
        version: Option<String>,
        registry: Option<String>,
    },
    Remote,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PluginInstallParamsWire {
    marketplace_path: Option<String>,
    remote_marketplace_name: Option<String>,
    plugin_name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PluginInstallResponseWire {
    auth_policy: PluginAuthPolicyWire,
    apps_needing_auth: Vec<AppSummaryWire>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AppSummaryWire {
    id: String,
    name: String,
    description: Option<String>,
    install_url: Option<String>,
    category: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PluginUninstallParamsWire {
    plugin_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PluginUninstallResponseWire {}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SkillsConfigWriteParamsWire {
    path: Option<String>,
    name: Option<String>,
    enabled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SkillsConfigWriteResponseWire {
    effective_enabled: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ListMcpServerStatusParamsWire {
    cursor: Option<String>,
    limit: Option<u32>,
    detail: McpServerStatusDetailWire,
    thread_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum McpServerStatusDetailWire {
    ToolsAndAuthOnly,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListMcpServerStatusResponseWire {
    data: Vec<McpServerStatusWire>,
    next_cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct McpServerStatusWire {
    name: String,
    // Thread connection state is inventory metadata, not local configuration authority.
    #[serde(rename = "runtimeStatus")]
    _runtime_status: Option<String>,
    // Runtime inventory includes plugin attribution; it does not establish local authority.
    #[serde(rename = "pluginId")]
    _plugin_id: Option<String>,
    server_info: Option<McpServerInfoWire>,
    tools: BTreeMap<String, serde_json::Value>,
    resources: Vec<serde_json::Value>,
    resource_templates: Vec<serde_json::Value>,
    auth_status: McpAuthStatusWire,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct McpServerInfoWire {
    name: String,
    title: Option<String>,
    version: String,
    description: Option<String>,
    icons: Option<Vec<serde_json::Value>>,
    website_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum McpAuthStatusWire {
    Unsupported,
    NotLoggedIn,
    BearerToken,
    #[serde(rename = "oauth")]
    OAuth,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConfigReadParamsWire {
    include_layers: bool,
    cwd: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConfigReadResponseWire {
    config: serde_json::Value,
    origins: BTreeMap<String, serde_json::Value>,
    layers: Option<Vec<serde_json::Value>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SkillsConfigWire {
    bundled: Option<BundledSkillsConfigWire>,
    include_instructions: Option<bool>,
    #[serde(default)]
    config: Vec<SkillConfigWire>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BundledSkillsConfigWire {
    enabled: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SkillConfigWire {
    path: Option<String>,
    name: Option<String>,
    enabled: bool,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum McpEnvironmentVariableWire {
    Name(String),
    Config {
        name: String,
        #[serde(default)]
        source: Option<String>,
    },
}

impl McpEnvironmentVariableWire {
    fn name(self) -> String {
        match self {
            Self::Name(name) | Self::Config { name, .. } => name,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct McpServerConfigWire {
    command: Option<String>,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    env: Option<BTreeMap<String, String>>,
    #[serde(default)]
    env_vars: Vec<McpEnvironmentVariableWire>,
    cwd: Option<String>,
    http_headers: Option<BTreeMap<String, String>>,
    env_http_headers: Option<BTreeMap<String, String>>,
    url: Option<String>,
    bearer_token: Option<String>,
    bearer_token_env_var: Option<String>,
    environment_id: Option<String>,
    auth: Option<String>,
    startup_timeout_sec: Option<f64>,
    startup_timeout_ms: Option<u64>,
    tool_timeout_sec: Option<f64>,
    enabled: Option<bool>,
    required: Option<bool>,
    supports_parallel_tool_calls: Option<bool>,
    default_tools_approval_mode: Option<String>,
    enabled_tools: Option<Vec<String>>,
    disabled_tools: Option<Vec<String>>,
    scopes: Option<Vec<String>>,
    oauth: Option<serde_json::Value>,
    oauth_resource: Option<String>,
    name: Option<String>,
    #[serde(default)]
    tools: BTreeMap<String, serde_json::Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConfigValueWriteParamsWire {
    key_path: String,
    value: serde_json::Value,
    merge_strategy: MergeStrategyWire,
    file_path: Option<String>,
    expected_version: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum MergeStrategyWire {
    Replace,
}

#[derive(Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
enum WriteStatusWire {
    Ok,
    OkOverridden,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConfigWriteResponseWire {
    status: WriteStatusWire,
    version: String,
    file_path: String,
    overridden_metadata: Option<serde_json::Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct McpServerRefreshResponseWire {}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct McpOauthLoginParamsWire {
    name: String,
    thread_id: Option<String>,
    scopes: Option<Vec<String>>,
    timeout_secs: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct McpOauthLoginResponseWire {
    authorization_url: String,
}

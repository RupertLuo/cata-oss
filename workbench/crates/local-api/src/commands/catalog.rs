use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::SkillReferenceResource;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CapabilityKindResource {
    Skill,
    InternalSkill,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityResource {
    pub id: String,
    pub version: String,
    pub kind: CapabilityKindResource,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PluginTrustResource {
    BuiltIn,
    Reviewed,
    ThirdParty,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginCapabilityRootResource {
    pub id: String,
    pub display_name: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationPluginResource {
    pub id: String,
    pub version: Option<String>,
    pub available_version: Option<String>,
    pub update_available: bool,
    pub display_name: String,
    pub description: Option<String>,
    pub trust: PluginTrustResource,
    pub installed: bool,
    pub enabled: bool,
    pub permissions: Vec<String>,
    pub capability_roots: Vec<PluginCapabilityRootResource>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationSkillResource {
    pub id: String,
    pub version: String,
    pub display_name: String,
    pub description: String,
    pub short_description: Option<String>,
    pub explicit_only: bool,
    pub enabled: bool,
    pub source: String,
    pub protected: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationCatalogResource {
    pub skills: Vec<IntegrationSkillResource>,
    pub plugins: Vec<IntegrationPluginResource>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub local_skills_incomplete: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum McpAuthStatusResource {
    Unsupported,
    NotLoggedIn,
    BearerToken,
    OAuth,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum McpServerTransportResource {
    Stdio {
        command_label: String,
        argument_count: usize,
        environment_variables: Vec<String>,
        management: McpStdioManagementResource,
    },
    Http {
        endpoint_label: String,
        bearer_token_environment_variable: Option<String>,
        header_environment_variables: BTreeMap<String, String>,
    },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerResource {
    pub name: String,
    pub enabled: Option<bool>,
    pub required: Option<bool>,
    pub transport: Option<McpServerTransportResource>,
    pub server_name: Option<String>,
    pub server_version: Option<String>,
    pub auth_status: Option<McpAuthStatusResource>,
    pub tool_names: Vec<String>,
    pub resource_count: usize,
    pub resource_template_count: usize,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationMcpResource {
    pub servers: Vec<McpServerResource>,
    pub stdio_recipes: Vec<McpStdioRecipeResource>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum McpStdioManagementResource {
    Recipe {
        recipe_id: String,
        recipe_version: String,
        project: Option<McpProjectReferenceResource>,
    },
    Unmanaged,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpProjectReferenceResource {
    pub project_id: String,
    pub relative_path: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStdioRecipeResource {
    pub id: String,
    pub version: String,
    pub display_name: String,
    pub runtime_label: String,
    pub package_label: String,
    pub requires_project: bool,
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct McpServerUpsertRequest {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub required: bool,
    pub transport: McpServerTransportRequest,
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(
    tag = "type",
    deny_unknown_fields,
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum McpServerTransportRequest {
    StdioRecipe {
        recipe_id: String,
        recipe_version: String,
        #[serde(default)]
        project: Option<McpProjectReferenceRequest>,
    },
    Http {
        url: String,
        #[serde(default)]
        bearer_token_env_var: Option<String>,
        #[serde(default)]
        env_http_headers: Vec<McpHeaderEnvironmentVariableRequest>,
    },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct McpProjectReferenceRequest {
    pub project_id: String,
    pub relative_path: String,
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct McpHeaderEnvironmentVariableRequest {
    pub header: String,
    pub environment_variable: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SkillEnabledRequest {
    pub enabled: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpOauthStartResource {
    pub authorization_url: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ThreadSkillDefaultsUpdateRequest {
    pub expected_revision: i64,
    pub skills: Vec<SkillReferenceResource>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSkillDefaultsResource {
    pub thread_id: String,
    pub revision: i64,
    pub skills: Vec<SkillReferenceResource>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PluginGrantScopeResource {
    TurnOnly,
    ThreadDefault,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PluginGrantResource {
    pub plugin_id: String,
    pub version: String,
    pub capability_root_id: String,
    pub scope: PluginGrantScopeResource,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ThreadPluginGrantsUpdateRequest {
    pub expected_revision: i64,
    pub grants: Vec<PluginGrantResource>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadPluginGrantsResource {
    pub thread_id: String,
    pub revision: i64,
    pub grants: Vec<PluginGrantResource>,
}

fn default_true() -> bool {
    true
}

//! Strict TOML file schema; runtime types are produced by the parser.

use serde::Deserialize;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct LocalCatalogFile {
    pub(super) version: u32,
    pub(super) model_roles: LocalModelRoles,
    pub(super) providers: Vec<LocalProvider>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct LocalModelRoles {
    pub(super) compact: String,
    pub(super) title: String,
    pub(super) schedule_text: String,
    pub(super) schedule_vision: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct LocalProvider {
    pub(super) id: String,
    pub(super) display_name: String,
    #[serde(default)]
    pub(super) base_url: Option<String>,
    pub(super) credential_env: String,
    pub(super) transport: LocalTransport,
    #[serde(default)]
    pub(super) policy_id: Option<String>,
    #[serde(default)]
    pub(super) adapter_id: Option<String>,
    #[serde(default)]
    pub(super) kind: LocalProviderKind,
    #[serde(default = "default_true")]
    pub(super) production_ready: bool,
    pub(super) models: Vec<LocalModel>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum LocalProviderKind {
    #[default]
    ModelProvider,
    SearchService,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum LocalTransport {
    Responses,
    Adapter,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct LocalModel {
    pub(super) id: String,
    pub(super) display_name: String,
    #[serde(default)]
    pub(super) description: String,
    pub(super) upstream_model_id: String,
    #[serde(default)]
    pub(super) is_default: bool,
    pub(super) capabilities: LocalCapabilities,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct LocalCapabilities {
    pub(super) context_window: i64,
    pub(super) max_output_tokens: u32,
    #[serde(default)]
    pub(super) supports_images: bool,
    #[serde(default)]
    pub(super) supports_parallel_tool_calls: bool,
    #[serde(default)]
    pub(super) supports_search_tool: bool,
    #[serde(default)]
    pub(super) supports_reasoning_summaries: bool,
    pub(super) reasoning_efforts: Vec<String>,
}

fn default_true() -> bool {
    true
}

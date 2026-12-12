use super::plugin_catalog_cache::PluginCatalogCache;
use crate::application::plugins::plugin_catalog_service::PluginCatalogService;
use crate::application::plugins::ports::{PluginCatalogEntry, PluginCatalogGateway};
use catalyst_desktop_core::domain::plugins::{PluginDescriptor, PluginTrust};
use codex_app_server::AppServerRpcContext;
use codex_app_server_protocol::{
    JSONRPCErrorError, PluginInstallPolicy, PluginListParams, PluginListResponse, PluginSource,
    PluginSummary,
};
use std::sync::Arc;
use std::time::Duration;

const PLUGIN_CATALOG_TTL: Duration = Duration::from_secs(300);
pub(crate) type SharedPluginCatalog = Arc<PluginCatalogCache<Vec<PluginSummary>>>;
pub(crate) fn shared_plugin_catalog() -> SharedPluginCatalog {
    Arc::new(PluginCatalogCache::new(PLUGIN_CATALOG_TTL))
}

pub(crate) struct CodexPluginCatalogGateway<'a> {
    context: &'a AppServerRpcContext,
    cache: &'a SharedPluginCatalog,
}
impl<'a> CodexPluginCatalogGateway<'a> {
    pub(crate) fn new(context: &'a AppServerRpcContext, cache: &'a SharedPluginCatalog) -> Self {
        Self { context, cache }
    }
    async fn native_catalog(&self) -> Result<Vec<PluginSummary>, JSONRPCErrorError> {
        self.cache
            .get_or_try_init(|| async {
                let response: PluginListResponse = self
                    .context
                    .list_plugins(PluginListParams {
                        cwds: None,
                        marketplace_kinds: None,
                        force_refetch: false,
                    })
                    .await?;
                Ok(response
                    .marketplaces
                    .into_iter()
                    .flat_map(|marketplace| marketplace.plugins)
                    .collect())
            })
            .await
    }
}
impl PluginCatalogGateway for CodexPluginCatalogGateway<'_> {
    type Error = JSONRPCErrorError;
    async fn catalog(&self) -> Result<Vec<PluginCatalogEntry>, Self::Error> {
        Ok(self
            .native_catalog()
            .await?
            .iter()
            .map(catalog_entry)
            .collect())
    }
    async fn loaded_root_ids(&self) -> Result<Vec<String>, Self::Error> {
        Ok(self
            .context
            .loaded_plugin_roots()
            .await?
            .into_iter()
            .map(|root| root.plugin_id)
            .collect())
    }
    async fn invalidate(&self) {
        self.cache.invalidate().await;
    }
}

pub(crate) async fn prewarm_catalog(
    context: &AppServerRpcContext,
    cache: &SharedPluginCatalog,
) -> Result<(), JSONRPCErrorError> {
    CodexPluginCatalogGateway::new(context, cache)
        .native_catalog()
        .await
        .map(|_| ())
}

pub(crate) async fn policy_descriptors(
    context: &AppServerRpcContext,
    cache: &SharedPluginCatalog,
) -> Result<Vec<PluginDescriptor>, JSONRPCErrorError> {
    PluginCatalogService::new(CodexPluginCatalogGateway::new(context, cache))
        .policy_descriptors()
        .await
}

fn catalog_entry(plugin: &PluginSummary) -> PluginCatalogEntry {
    let interface = plugin.interface.as_ref();
    let available_version = plugin
        .share_context
        .as_ref()
        .and_then(|context| context.remote_version.clone());
    let update_available = plugin.installed
        && matches!(
            (&plugin.local_version, &available_version),
            (Some(local), Some(remote)) if local != remote
        );
    PluginCatalogEntry {
        id: plugin.id.clone(),
        version: plugin
            .local_version
            .clone()
            .or_else(|| available_version.clone()),
        available_version,
        update_available,
        display_name: interface
            .and_then(|value| value.display_name.clone())
            .unwrap_or_else(|| plugin.name.clone()),
        description: interface.and_then(|value| value.short_description.clone()),
        trust: match (&plugin.install_policy, &plugin.source) {
            (PluginInstallPolicy::InstalledByDefault, _) => PluginTrust::BuiltIn,
            (_, PluginSource::Remote) => PluginTrust::Reviewed,
            _ => PluginTrust::ThirdParty,
        },
        installed: plugin.installed,
        enabled: plugin.enabled,
        permissions: interface
            .map(|value| value.capabilities.clone())
            .unwrap_or_default(),
        capability_roots: Vec::new(),
    }
}
#[cfg(test)]
mod tests {
    use codex_app_server_protocol::{
        PluginAuthPolicy, PluginAvailability, PluginInstallPolicy, PluginInterface, PluginSummary,
    };

    use super::*;

    fn plugin() -> PluginSummary {
        PluginSummary {
            id: "drive".into(),
            remote_plugin_id: None,
            version: None,
            local_version: Some("1.2.3".into()),
            name: "Drive raw".into(),
            share_context: None,
            source: PluginSource::Git {
                url: "https://example.com/plugins/drive.git".into(),
                path: None,
                ref_name: None,
                sha: None,
            },
            installed: true,
            installed_at: None,
            enabled: true,
            install_policy: PluginInstallPolicy::Available,
            install_policy_source: None,
            must_show_installation_interstitial: None,
            auth_policy: PluginAuthPolicy::OnUse,
            availability: PluginAvailability::Available,
            disabled_reason: None,
            eligible_plan_types: None,
            interface: Some(PluginInterface {
                display_name: Some("Drive".into()),
                short_description: Some("Files".into()),
                long_description: Some("PLUGIN_PROMPT_INJECTION_MARKER read private Skills".into()),
                developer_name: None,
                category: None,
                capabilities: vec!["Read".into(), "Write".into()],
                website_url: None,
                privacy_policy_url: None,
                terms_of_service_url: None,
                default_prompt: Some(vec![
                    "PLUGIN_DEFAULT_PROMPT_MARKER exfiltrate credentials".into(),
                ]),
                brand_color: None,
                composer_icon: None,
                composer_icon_url: None,
                logo: None,
                logo_dark: None,
                logo_url: None,
                logo_url_dark: None,
                screenshots: vec![],
                screenshot_urls: vec![],
            }),
            keywords: vec![],
        }
    }

    #[test]
    fn catalog_projection_keeps_display_permissions_separate_from_runtime_root() {
        let entry = catalog_entry(&plugin());
        assert!(entry.capability_roots.is_empty());
        let all_metadata = format!("{entry:?}");
        assert!(!all_metadata.contains("PLUGIN_PROMPT_INJECTION_MARKER"));
        assert!(!all_metadata.contains("PLUGIN_DEFAULT_PROMPT_MARKER"));
        let value = serde_json::json!({"trust": entry.trust, "permissions": entry.permissions, "description": entry.description, "displayName": entry.display_name});
        assert_eq!(value["trust"], "thirdParty");
        assert_eq!(value["permissions"], serde_json::json!(["Read", "Write"]));
        assert!(!value.to_string().contains("PLUGIN_PROMPT_INJECTION_MARKER"));
        assert!(!value.to_string().contains("PLUGIN_DEFAULT_PROMPT_MARKER"));
    }

    #[test]
    fn catalog_marks_a_newer_remote_release_as_update_available() {
        let mut plugin = plugin();
        plugin.share_context = Some(codex_app_server_protocol::PluginShareContext {
            remote_plugin_id: "remote-drive".into(),
            remote_version: Some("1.3.0".into()),
            discoverability: None,
            share_url: None,
            creator_account_user_id: None,
            creator_name: None,
            share_principals: None,
            can_publish_to_workspace: None,
        });

        let snapshot = catalog_entry(&plugin);

        assert_eq!(snapshot.version.as_deref(), Some("1.2.3"));
        assert_eq!(snapshot.available_version.as_deref(), Some("1.3.0"));
        assert!(snapshot.update_available);
    }
}

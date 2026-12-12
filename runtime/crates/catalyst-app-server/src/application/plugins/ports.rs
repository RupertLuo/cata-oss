use catalyst_desktop_core::domain::plugins::{PluginCapabilityRoot, PluginTrust};
use std::future::Future;

/// Allowlisted catalog metadata. Native manifests and prompt fields never enter policy.
#[derive(Clone, Debug)]
pub(crate) struct PluginCatalogEntry {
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
    pub capability_roots: Vec<PluginCapabilityRoot>,
}

/// Transport errors remain opaque to the application and are projected by the controller.
pub(crate) trait PluginCatalogGateway {
    type Error;
    fn catalog(&self) -> impl Future<Output = Result<Vec<PluginCatalogEntry>, Self::Error>> + Send;
    fn loaded_root_ids(&self) -> impl Future<Output = Result<Vec<String>, Self::Error>> + Send;
    fn invalidate(&self) -> impl Future<Output = ()> + Send;
}

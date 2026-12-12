use std::collections::BTreeMap;

use super::ports::{PluginCatalogEntry, PluginCatalogGateway};
use catalyst_desktop_core::domain::plugins::{PluginCapabilityRoot, PluginDescriptor};

pub(crate) struct PluginCatalogService<G> {
    gateway: G,
}

/// Retains native ordering for default-grant validation, including duplicate IDs.
pub(crate) struct PluginDefaultsCatalog(pub(super) Vec<PluginCatalogEntry>);

impl<G: PluginCatalogGateway> PluginCatalogService<G> {
    pub(crate) fn new(gateway: G) -> Self {
        Self { gateway }
    }

    pub(crate) async fn list(&self, refresh: bool) -> Result<Vec<PluginCatalogEntry>, G::Error> {
        if refresh {
            self.gateway.invalidate().await;
        }
        let roots = self.gateway.loaded_root_ids().await?;
        let plugins = self.gateway.catalog().await?;
        let mut catalog: BTreeMap<String, PluginCatalogEntry> = BTreeMap::new();
        for plugin in plugins {
            let plugin = with_loaded_roots(plugin, &roots);
            match catalog.get(&plugin.id) {
                Some(existing) if existing.installed || !plugin.installed => {}
                _ => {
                    catalog.insert(plugin.id.clone(), plugin);
                }
            }
        }
        Ok(catalog.into_values().collect())
    }

    pub(crate) async fn prepare_defaults(&self) -> Result<PluginDefaultsCatalog, G::Error> {
        // Updates historically load catalog first; preserve this failure precedence.
        let plugins = self.gateway.catalog().await?;
        let roots = self.gateway.loaded_root_ids().await?;
        Ok(PluginDefaultsCatalog(
            plugins
                .into_iter()
                .map(|plugin| with_loaded_roots(plugin, &roots))
                .collect(),
        ))
    }

    pub(crate) async fn policy_descriptors(&self) -> Result<Vec<PluginDescriptor>, G::Error> {
        let roots = self.gateway.loaded_root_ids().await?;
        let plugins = self.gateway.catalog().await?;
        let mut descriptors: BTreeMap<String, PluginDescriptor> = BTreeMap::new();
        for plugin in plugins {
            let Some(descriptor) = policy_descriptor(with_loaded_roots(plugin, &roots)) else {
                continue;
            };
            match descriptors.get(&descriptor.id) {
                Some(existing) if existing.installed || !descriptor.installed => {}
                _ => {
                    descriptors.insert(descriptor.id.clone(), descriptor);
                }
            }
        }
        Ok(descriptors.into_values().collect())
    }
}

fn with_loaded_roots(mut plugin: PluginCatalogEntry, roots: &[String]) -> PluginCatalogEntry {
    plugin.capability_roots = if plugin.installed && roots.contains(&plugin.id) {
        vec![PluginCapabilityRoot {
            id: plugin.id.clone(),
            display_name: plugin.display_name.clone(),
        }]
    } else {
        Vec::new()
    };
    plugin
}

fn policy_descriptor(plugin: PluginCatalogEntry) -> Option<PluginDescriptor> {
    let version = plugin.version?;
    let roots = plugin
        .capability_roots
        .into_iter()
        .map(|root| PluginCapabilityRoot::new(root.id, root.display_name))
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    PluginDescriptor::new(
        plugin.id,
        version,
        plugin.trust,
        plugin.installed,
        plugin.enabled,
        roots,
    )
    .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use catalyst_desktop_core::domain::plugins::PluginTrust;
    use std::sync::{Arc, Mutex};

    struct Gateway {
        events: Arc<Mutex<Vec<&'static str>>>,
        plugins: Vec<PluginCatalogEntry>,
        fail_catalog: bool,
    }
    impl PluginCatalogGateway for Gateway {
        type Error = &'static str;
        async fn catalog(&self) -> Result<Vec<PluginCatalogEntry>, Self::Error> {
            self.events.lock().unwrap().push("catalog");
            if self.fail_catalog {
                Err("native catalog failed")
            } else {
                Ok(self.plugins.clone())
            }
        }
        async fn loaded_root_ids(&self) -> Result<Vec<String>, Self::Error> {
            self.events.lock().unwrap().push("roots");
            Ok(vec!["drive".to_string()])
        }
        async fn invalidate(&self) {
            self.events.lock().unwrap().push("invalidate");
        }
    }
    fn entry(installed: bool) -> PluginCatalogEntry {
        PluginCatalogEntry {
            id: "drive".to_string(),
            version: Some("1.2.3".to_string()),
            available_version: None,
            update_available: false,
            display_name: "Drive".to_string(),
            description: None,
            trust: PluginTrust::ThirdParty,
            installed,
            enabled: installed,
            permissions: vec!["Read".to_string()],
            capability_roots: vec![],
        }
    }

    #[tokio::test]
    async fn refresh_invalidates_before_loading_and_prefers_installed_duplicate() {
        let events = Arc::new(Mutex::new(vec![]));
        let service = PluginCatalogService::new(Gateway {
            events: events.clone(),
            plugins: vec![entry(false), entry(true)],
            fail_catalog: false,
        });
        let plugins = service.list(true).await.unwrap();
        assert_eq!(*events.lock().unwrap(), ["invalidate", "roots", "catalog"]);
        assert_eq!(plugins.len(), 1);
        assert!(plugins[0].installed);
        assert_eq!(plugins[0].capability_roots[0].id, "drive");
        assert_eq!(plugins[0].permissions, ["Read"]);
    }

    #[tokio::test]
    async fn defaults_load_catalog_before_roots_and_keep_original_duplicate_order() {
        let events = Arc::new(Mutex::new(vec![]));
        let service = PluginCatalogService::new(Gateway {
            events: events.clone(),
            plugins: vec![entry(false), entry(true)],
            fail_catalog: false,
        });
        let catalog = service.prepare_defaults().await.unwrap();
        assert_eq!(*events.lock().unwrap(), ["catalog", "roots"]);
        assert_eq!(catalog.0.len(), 2);
        assert!(!catalog.0[0].installed);
        assert!(catalog.0[0].capability_roots.is_empty());
        assert_eq!(catalog.0[1].capability_roots[0].id, "drive");
    }

    #[tokio::test]
    async fn catalog_failure_prevents_loading_roots_for_default_updates() {
        let events = Arc::new(Mutex::new(vec![]));
        let service = PluginCatalogService::new(Gateway {
            events: events.clone(),
            plugins: vec![],
            fail_catalog: true,
        });
        assert!(matches!(
            service.prepare_defaults().await,
            Err("native catalog failed")
        ));
        assert_eq!(*events.lock().unwrap(), ["catalog"]);
    }

    #[tokio::test]
    async fn policy_descriptors_use_loaded_roots_and_skip_invalid_versions() {
        let events = Arc::new(Mutex::new(vec![]));
        let mut invalid = entry(true);
        invalid.version = None;
        let service = PluginCatalogService::new(Gateway {
            events: events.clone(),
            plugins: vec![invalid, entry(false), entry(true)],
            fail_catalog: false,
        });
        let descriptors = service.policy_descriptors().await.unwrap();
        assert_eq!(*events.lock().unwrap(), ["roots", "catalog"]);
        assert_eq!(descriptors.len(), 1);
        assert!(descriptors[0].installed);
        assert_eq!(descriptors[0].version, "1.2.3");
        assert_eq!(descriptors[0].capability_roots.len(), 1);
        assert_eq!(descriptors[0].capability_roots[0].id, "drive");
        assert_ne!(descriptors[0].capability_roots[0].id, "Read");
    }
}

use super::plugin_catalog_service::PluginDefaultsCatalog;
use catalyst_desktop_core::application::ports::plugin_grant_repository::{
    PluginGrantRepository, PluginGrantRepositoryError, ThreadPluginGrantSnapshot,
};
use catalyst_desktop_core::domain::placements::ThreadId;
use catalyst_desktop_core::domain::plugins::{ExternalCapabilityGrant, GrantScope};
use std::sync::Arc;

pub(crate) struct PluginGrantService {
    repository: Arc<dyn PluginGrantRepository + Send + Sync>,
}

#[derive(Debug)]
pub(crate) enum PluginGrantError {
    Policy(PluginGrantPolicyError),
    Repository(PluginGrantRepositoryError),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum PluginGrantPolicyError {
    TurnOnlyGrantNotPersistable,
    UnknownPlugin,
    NotInstalled,
    Disabled,
    VersionUnavailable,
    VersionMismatch,
    UnknownCapability,
}

impl PluginGrantService {
    pub(crate) fn new(repository: Arc<dyn PluginGrantRepository + Send + Sync>) -> Self {
        Self { repository }
    }
    pub(crate) fn read(
        &self,
        thread_id: &ThreadId,
    ) -> Result<ThreadPluginGrantSnapshot, PluginGrantRepositoryError> {
        self.repository.read(thread_id)
    }
    pub(crate) fn replace_defaults(
        &self,
        catalog: &PluginDefaultsCatalog,
        thread_id: &ThreadId,
        expected_revision: i64,
        grants: &[ExternalCapabilityGrant],
        updated_at: i64,
    ) -> Result<ThreadPluginGrantSnapshot, PluginGrantError> {
        validate_thread_defaults(catalog, grants).map_err(PluginGrantError::Policy)?;
        self.repository
            .replace_thread_defaults(thread_id, expected_revision, grants, updated_at)
            .map_err(PluginGrantError::Repository)
    }
}

fn validate_thread_defaults(
    catalog: &PluginDefaultsCatalog,
    grants: &[ExternalCapabilityGrant],
) -> Result<(), PluginGrantPolicyError> {
    for grant in grants {
        if grant.scope != GrantScope::ThreadDefault {
            return Err(PluginGrantPolicyError::TurnOnlyGrantNotPersistable);
        }
        let plugin = catalog
            .0
            .iter()
            .find(|plugin| plugin.id == grant.plugin_id)
            .ok_or(PluginGrantPolicyError::UnknownPlugin)?;
        if !plugin.installed {
            return Err(PluginGrantPolicyError::NotInstalled);
        }
        if !plugin.enabled {
            return Err(PluginGrantPolicyError::Disabled);
        }
        let version = plugin
            .version
            .as_ref()
            .ok_or(PluginGrantPolicyError::VersionUnavailable)?;
        if version != &grant.version {
            return Err(PluginGrantPolicyError::VersionMismatch);
        }
        if !plugin
            .capability_roots
            .iter()
            .any(|root| root.id == grant.capability_root_id)
        {
            return Err(PluginGrantPolicyError::UnknownCapability);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application::plugins::ports::PluginCatalogEntry;
    use catalyst_desktop_core::application::ports::plugin_grant_repository::{
        AcceptedPluginGrantRun, PluginGrantRunSnapshot,
    };
    use catalyst_desktop_core::domain::plugins::{PluginCapabilityRoot, PluginTrust};
    use std::sync::Mutex;

    fn plugin() -> PluginCatalogEntry {
        PluginCatalogEntry {
            id: "drive".to_string(),
            version: Some("1.2.3".to_string()),
            available_version: None,
            update_available: false,
            display_name: "Drive".to_string(),
            description: None,
            trust: PluginTrust::ThirdParty,
            installed: true,
            enabled: true,
            permissions: vec!["Read".to_string()],
            capability_roots: vec![PluginCapabilityRoot::new("drive", "Drive").unwrap()],
        }
    }
    fn grant() -> ExternalCapabilityGrant {
        ExternalCapabilityGrant::new("drive", "1.2.3", "drive", GrantScope::ThreadDefault).unwrap()
    }
    #[derive(Default)]
    struct Repository {
        writes: Mutex<Vec<(ThreadId, i64, Vec<ExternalCapabilityGrant>, i64)>>,
        stale: bool,
    }
    impl PluginGrantRepository for Repository {
        fn read(
            &self,
            thread: &ThreadId,
        ) -> Result<ThreadPluginGrantSnapshot, PluginGrantRepositoryError> {
            Ok(ThreadPluginGrantSnapshot {
                thread_id: thread.clone(),
                revision: 8,
                grants: vec![],
            })
        }
        fn replace_thread_defaults(
            &self,
            thread: &ThreadId,
            revision: i64,
            grants: &[ExternalCapabilityGrant],
            at: i64,
        ) -> Result<ThreadPluginGrantSnapshot, PluginGrantRepositoryError> {
            self.writes
                .lock()
                .unwrap()
                .push((thread.clone(), revision, grants.to_vec(), at));
            if self.stale {
                return Err(PluginGrantRepositoryError::StaleRevision {
                    current_revision: 9,
                });
            }
            Ok(ThreadPluginGrantSnapshot {
                thread_id: thread.clone(),
                revision: revision + 1,
                grants: grants.to_vec(),
            })
        }
        fn record_accepted(
            &self,
            _: &AcceptedPluginGrantRun,
        ) -> Result<(), PluginGrantRepositoryError> {
            unreachable!("defaults service must not create Turn state")
        }
        fn run(
            &self,
            _: &str,
        ) -> Result<Option<PluginGrantRunSnapshot>, PluginGrantRepositoryError> {
            unreachable!("defaults service must not query Turn state")
        }
    }

    #[test]
    fn rejected_version_does_not_write_defaults() {
        let repository = Arc::new(Repository::default());
        let service = PluginGrantService::new(repository.clone());
        let changed = ExternalCapabilityGrant {
            version: "9.0.0".to_string(),
            ..grant()
        };
        let result = service.replace_defaults(
            &PluginDefaultsCatalog(vec![plugin()]),
            &ThreadId::new("thread"),
            8,
            &[changed],
            123,
        );
        assert!(matches!(
            result,
            Err(PluginGrantError::Policy(
                PluginGrantPolicyError::VersionMismatch
            ))
        ));
        assert!(repository.writes.lock().unwrap().is_empty());
    }

    #[test]
    fn accepted_defaults_preserve_revision_and_timestamp_and_surface_stale_revision() {
        let repository = Arc::new(Repository {
            stale: true,
            ..Repository::default()
        });
        let service = PluginGrantService::new(repository.clone());
        let thread = ThreadId::new("thread");
        let result = service.replace_defaults(
            &PluginDefaultsCatalog(vec![plugin()]),
            &thread,
            8,
            &[grant()],
            123,
        );
        assert!(matches!(
            result,
            Err(PluginGrantError::Repository(
                PluginGrantRepositoryError::StaleRevision {
                    current_revision: 9
                }
            ))
        ));
        assert_eq!(
            *repository.writes.lock().unwrap(),
            [(thread, 8, vec![grant()], 123)]
        );
    }

    #[test]
    fn defaults_require_installed_enabled_exact_version_and_loaded_capability() {
        let baseline = plugin();
        for (candidate, expected) in [
            (
                PluginCatalogEntry {
                    installed: false,
                    ..baseline.clone()
                },
                PluginGrantPolicyError::NotInstalled,
            ),
            (
                PluginCatalogEntry {
                    enabled: false,
                    ..baseline.clone()
                },
                PluginGrantPolicyError::Disabled,
            ),
            (
                PluginCatalogEntry {
                    version: None,
                    ..baseline.clone()
                },
                PluginGrantPolicyError::VersionUnavailable,
            ),
            (
                PluginCatalogEntry {
                    capability_roots: vec![],
                    ..baseline.clone()
                },
                PluginGrantPolicyError::UnknownCapability,
            ),
        ] {
            assert_eq!(
                validate_thread_defaults(&PluginDefaultsCatalog(vec![candidate]), &[grant()]),
                Err(expected)
            );
        }
        assert_eq!(
            validate_thread_defaults(&PluginDefaultsCatalog(vec![]), &[grant()]),
            Err(PluginGrantPolicyError::UnknownPlugin)
        );
        let turn_only = ExternalCapabilityGrant {
            scope: GrantScope::TurnOnly,
            ..grant()
        };
        assert_eq!(
            validate_thread_defaults(&PluginDefaultsCatalog(vec![]), &[turn_only]),
            Err(PluginGrantPolicyError::TurnOnlyGrantNotPersistable)
        );
        let display_permission = ExternalCapabilityGrant {
            capability_root_id: "Read".to_string(),
            ..grant()
        };
        assert_eq!(
            validate_thread_defaults(
                &PluginDefaultsCatalog(vec![baseline]),
                &[display_permission]
            ),
            Err(PluginGrantPolicyError::UnknownCapability)
        );
    }

    #[test]
    fn default_validation_keeps_first_duplicate_precedence() {
        let uninstalled = PluginCatalogEntry {
            installed: false,
            ..plugin()
        };
        assert_eq!(
            validate_thread_defaults(
                &PluginDefaultsCatalog(vec![uninstalled, plugin()]),
                &[grant()]
            ),
            Err(PluginGrantPolicyError::NotInstalled)
        );
    }
}

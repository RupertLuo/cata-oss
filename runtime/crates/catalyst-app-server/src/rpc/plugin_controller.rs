use super::router::{CatalystRpcFuture, CatalystRpcHandler};
use super::support::{parse_params, serialize};
use crate::application::plugins::plugin_catalog_service::PluginCatalogService;
use crate::application::plugins::plugin_grant_service::{
    PluginGrantError, PluginGrantPolicyError, PluginGrantService,
};
use crate::application::plugins::ports::PluginCatalogEntry;
use crate::infrastructure::codex::plugin_catalog_gateway::{
    CodexPluginCatalogGateway, SharedPluginCatalog,
};
use catalyst_app_server_protocol::{
    PLUGIN_CATALOG_LIST_METHOD, PluginCapabilityRootSnapshot, PluginCatalogEntrySnapshot,
    PluginCatalogListParams, PluginCatalogListResponse, PluginGrantScopeSnapshot,
    PluginGrantSnapshot, PluginTrustSnapshot, THREAD_PLUGIN_GRANTS_READ_METHOD,
    THREAD_PLUGIN_GRANTS_UPDATE_METHOD, ThreadPluginGrantsReadParams,
    ThreadPluginGrantsSnapshotResponse, ThreadPluginGrantsUpdateParams,
};
use catalyst_desktop_core::application::ports::plugin_grant_repository::{
    PluginGrantRepositoryError, ThreadPluginGrantSnapshot,
};
use catalyst_desktop_core::domain::placements::ThreadId;
use catalyst_desktop_core::domain::plugins::{ExternalCapabilityGrant, GrantScope, PluginTrust};
use std::time::{SystemTime, UNIX_EPOCH};

const METHODS: &[&str] = &[
    PLUGIN_CATALOG_LIST_METHOD,
    THREAD_PLUGIN_GRANTS_READ_METHOD,
    THREAD_PLUGIN_GRANTS_UPDATE_METHOD,
];

pub(crate) struct PluginController {
    grants: PluginGrantService,
    catalog: SharedPluginCatalog,
}

impl std::fmt::Debug for PluginController {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("PluginController")
            .finish_non_exhaustive()
    }
}

impl PluginController {
    pub(crate) fn new(grants: PluginGrantService, catalog: SharedPluginCatalog) -> Self {
        Self { grants, catalog }
    }
}

impl CatalystRpcHandler for PluginController {
    fn methods(&self) -> &'static [&'static str] {
        METHODS
    }

    fn handle<'a>(
        &'a self,
        context: &'a codex_app_server::AppServerRpcContext,
        method: &'a str,
        params: Option<serde_json::Value>,
    ) -> CatalystRpcFuture<'a> {
        Box::pin(async move {
            match method {
                PLUGIN_CATALOG_LIST_METHOD => {
                    let request: PluginCatalogListParams =
                        parse_params(Some(params.unwrap_or_else(|| serde_json::json!({}))))?;
                    let catalog = PluginCatalogService::new(CodexPluginCatalogGateway::new(
                        context,
                        &self.catalog,
                    ));
                    serialize(PluginCatalogListResponse {
                        plugins: catalog
                            .list(request.refresh)
                            .await?
                            .into_iter()
                            .map(catalog_snapshot)
                            .collect(),
                    })
                }
                THREAD_PLUGIN_GRANTS_READ_METHOD => {
                    let request: ThreadPluginGrantsReadParams = parse_params(params)?;
                    serialize(grant_response(
                        self.grants
                            .read(&ThreadId::new(request.thread_id))
                            .map_err(plugin_grant_error)?,
                    ))
                }
                THREAD_PLUGIN_GRANTS_UPDATE_METHOD => {
                    let request: ThreadPluginGrantsUpdateParams = parse_params(params)?;
                    let catalog = PluginCatalogService::new(CodexPluginCatalogGateway::new(
                        context,
                        &self.catalog,
                    ));
                    let defaults_catalog = catalog.prepare_defaults().await?;
                    let grants = request
                        .grants
                        .into_iter()
                        .map(domain_grant)
                        .collect::<Result<Vec<_>, _>>()?;
                    serialize(grant_response(
                        self.grants
                            .replace_defaults(
                                &defaults_catalog,
                                &ThreadId::new(request.thread_id),
                                request.expected_revision,
                                &grants,
                                now(),
                            )
                            .map_err(plugin_service_error)?,
                    ))
                }
                _ => Err(super::support::method_not_found()),
            }
        })
    }
}

fn catalog_snapshot(plugin: PluginCatalogEntry) -> PluginCatalogEntrySnapshot {
    PluginCatalogEntrySnapshot {
        id: plugin.id,
        version: plugin.version,
        available_version: plugin.available_version,
        update_available: plugin.update_available,
        display_name: plugin.display_name,
        description: plugin.description,
        trust: match plugin.trust {
            PluginTrust::BuiltIn => PluginTrustSnapshot::BuiltIn,
            PluginTrust::Reviewed => PluginTrustSnapshot::Reviewed,
            PluginTrust::ThirdParty => PluginTrustSnapshot::ThirdParty,
        },
        installed: plugin.installed,
        enabled: plugin.enabled,
        permissions: plugin.permissions,
        capability_roots: plugin
            .capability_roots
            .into_iter()
            .map(|root| PluginCapabilityRootSnapshot {
                id: root.id,
                display_name: root.display_name,
            })
            .collect(),
    }
}

fn plugin_service_error(error: PluginGrantError) -> codex_app_server_protocol::JSONRPCErrorError {
    match error {
        PluginGrantError::Repository(error) => plugin_grant_error(error),
        PluginGrantError::Policy(error) => plugin_policy_error(match error {
            PluginGrantPolicyError::TurnOnlyGrantNotPersistable => {
                "turn_only_grant_not_persistable"
            }
            PluginGrantPolicyError::UnknownPlugin => "unknown_plugin",
            PluginGrantPolicyError::NotInstalled => "plugin_not_installed",
            PluginGrantPolicyError::Disabled => "plugin_disabled",
            PluginGrantPolicyError::VersionUnavailable => "plugin_version_unavailable",
            PluginGrantPolicyError::VersionMismatch => "plugin_version_mismatch",
            PluginGrantPolicyError::UnknownCapability => "plugin_capability_unknown",
        }),
    }
}

fn domain_grant(
    grant: PluginGrantSnapshot,
) -> Result<ExternalCapabilityGrant, codex_app_server_protocol::JSONRPCErrorError> {
    ExternalCapabilityGrant::new(
        grant.plugin_id,
        grant.version,
        grant.capability_root_id,
        match grant.scope {
            PluginGrantScopeSnapshot::TurnOnly => GrantScope::TurnOnly,
            PluginGrantScopeSnapshot::ThreadDefault => GrantScope::ThreadDefault,
        },
    )
    .map_err(|_| plugin_policy_error("invalid_plugin_grant"))
}

fn grant_response(snapshot: ThreadPluginGrantSnapshot) -> ThreadPluginGrantsSnapshotResponse {
    ThreadPluginGrantsSnapshotResponse {
        thread_id: snapshot.thread_id.as_str().to_string(),
        revision: snapshot.revision,
        grants: snapshot.grants.into_iter().map(grant_snapshot).collect(),
    }
}

fn grant_snapshot(grant: ExternalCapabilityGrant) -> PluginGrantSnapshot {
    PluginGrantSnapshot {
        plugin_id: grant.plugin_id,
        version: grant.version,
        capability_root_id: grant.capability_root_id,
        scope: match grant.scope {
            GrantScope::TurnOnly => PluginGrantScopeSnapshot::TurnOnly,
            GrantScope::ThreadDefault => PluginGrantScopeSnapshot::ThreadDefault,
        },
    }
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn plugin_grant_error(
    error: PluginGrantRepositoryError,
) -> codex_app_server_protocol::JSONRPCErrorError {
    let code = match error {
        PluginGrantRepositoryError::StaleRevision { .. } => "plugin_grant_revision_stale",
        PluginGrantRepositoryError::TurnOnlyGrantNotPersistable => {
            "turn_only_grant_not_persistable"
        }
        PluginGrantRepositoryError::ConflictingTurn => "plugin_grant_turn_conflict",
        PluginGrantRepositoryError::Storage => "plugin_grant_storage_unavailable",
    };
    plugin_policy_error(code)
}

fn plugin_policy_error(code: &'static str) -> codex_app_server_protocol::JSONRPCErrorError {
    codex_app_server_protocol::JSONRPCErrorError {
        code: -32000,
        message: "Catalyst Plugin policy rejected the request.".to_string(),
        data: Some(serde_json::json!({
            "code": code,
            "action": "Review the installed Plugin version, enabled state, and explicit grant."
        })),
    }
}

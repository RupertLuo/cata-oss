use std::sync::Arc;
use std::time::Duration;

use crate::application::skills::capability_catalog_service::{
    CapabilityCatalogService, CapabilityPackage, CapabilityPrewarmError,
};
use crate::application::skills::ports::SkillReference;
use catalyst_app_server_protocol::{
    CAPABILITY_CATALOG_LIST_METHOD, CAPABILITY_PREWARM_METHOD, CapabilityCatalogListResponse,
    CapabilityDeliverySnapshot, CapabilityExposureSnapshot, CapabilityInvocationPolicySnapshot,
    CapabilityMetadataSnapshot, CapabilityPackageKindSnapshot, CapabilityPackageSnapshot,
    CapabilityPrewarmParams, CapabilityPrewarmResponse,
};
use catalyst_desktop_core::domain::capabilities::{PackageExposure, PackageKind};

use super::router::{CatalystRpcFuture, CatalystRpcHandler};
use super::support::{ensure_no_params, invalid_params, method_not_found, parse_params, serialize};

const METHODS: &[&str] = &[
    CAPABILITY_CATALOG_LIST_METHOD,
    CAPABILITY_PREWARM_METHOD,
    catalyst_app_server_protocol::TEMPLATE_COMPILE_METHOD,
];
pub(crate) struct CapabilityController {
    service: CapabilityCatalogService,
    plugin_catalog: crate::infrastructure::codex::plugin_catalog_gateway::SharedPluginCatalog,
    template_compiler: Option<Arc<catalyst_private_skills::TemplateCompiler>>,
    template_account: Option<Arc<catalyst_auth_client::CatalystAuthClient>>,
}
impl std::fmt::Debug for CapabilityController {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CapabilityController")
            .finish_non_exhaustive()
    }
}
impl CapabilityController {
    pub(crate) fn new(
        service: CapabilityCatalogService,
        plugin_catalog: crate::infrastructure::codex::plugin_catalog_gateway::SharedPluginCatalog,
    ) -> Self {
        Self {
            service,
            plugin_catalog,
            template_compiler: None,
            template_account: None,
        }
    }
    pub(crate) fn with_template_compiler(
        mut self,
        compiler: Option<Arc<catalyst_private_skills::TemplateCompiler>>,
        account: Arc<catalyst_auth_client::CatalystAuthClient>,
    ) -> Self {
        self.template_compiler = compiler;
        self.template_account = Some(account);
        self
    }
    #[cfg(test)]
    pub(crate) fn empty() -> Self {
        Self::new(
            CapabilityCatalogService::new(Ok(vec![]), None),
            crate::infrastructure::codex::plugin_catalog_gateway::shared_plugin_catalog(),
        )
    }
    #[cfg(test)]
    fn for_test(provider: Arc<catalyst_private_skills::PrivateSkillProvider>) -> Self {
        use crate::infrastructure::codex::plugin_catalog_gateway::shared_plugin_catalog;
        use crate::infrastructure::skills::private_skill_release_gateway::PrivateSkillReleaseGateway;
        let access = Arc::new(PrivateSkillReleaseGateway::new(provider, None));
        let service = CapabilityCatalogService::new(Ok(vec![]), Some(access));
        Self::new(service, shared_plugin_catalog())
    }
}

impl CatalystRpcHandler for CapabilityController {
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
                catalyst_app_server_protocol::TEMPLATE_COMPILE_METHOD => {
                    let params: catalyst_app_server_protocol::TemplateCompileParams =
                        parse_params(params)?;
                    // Resolve the exact authorized release through the normal capability gate.
                    self.service
                        .prewarm(vec![SkillReference {
                            id: "catalyst-ppt-pro".into(),
                            version: params.version.clone(),
                        }])
                        .await
                        .map_err(|_| prewarm_unavailable())?;
                    let compiler = self.template_compiler.as_ref().ok_or_else(|| {
                        template_compile_unavailable("template_compiler_unavailable")
                    })?;
                    compiler
                        .compile(
                            &params.version,
                            std::path::Path::new(&params.source),
                            std::path::Path::new(&params.output),
                            async { true },
                        )
                        .await
                        .map_err(|code| {
                            tracing::warn!(code, "PPT template compiler failed");
                            codex_app_server_protocol::JSONRPCErrorError {
                                code: -32000,
                                message: "PPT template compilation failed.".into(),
                                data: Some(serde_json::json!({"code": code})),
                            }
                        })?;
                    serialize(catalyst_app_server_protocol::TemplateCompileResponse {
                        compiled: true,
                    })
                }
                CAPABILITY_CATALOG_LIST_METHOD => {
                    ensure_no_params(params)?;
                    let context = context.clone();
                    let plugin_catalog = Arc::clone(&self.plugin_catalog);
                    tokio::spawn(async move {
                        let _ = tokio::time::timeout(
                            Duration::from_secs(2),
                            crate::infrastructure::codex::plugin_catalog_gateway::prewarm_catalog(
                                &context,
                                &plugin_catalog,
                            ),
                        )
                        .await;
                    });
                    serialize(catalog_snapshot(
                        self.service.list().map_err(|_| catalog_unavailable())?,
                    ))
                }
                CAPABILITY_PREWARM_METHOD => {
                    let params: CapabilityPrewarmParams = parse_params(params)?;
                    let requested = params
                        .releases
                        .into_iter()
                        .map(|release| SkillReference {
                            id: release.id,
                            version: release.version,
                        })
                        .collect();
                    let ready =
                        self.service
                            .prewarm(requested)
                            .await
                            .map_err(|error| match error {
                                CapabilityPrewarmError::InvalidParams => invalid_params(),
                                CapabilityPrewarmError::Unavailable => prewarm_unavailable(),
                            })?;
                    serialize(CapabilityPrewarmResponse {
                        ready: ready
                            .into_iter()
                            .map(
                                |release| catalyst_app_server_protocol::SkillReferenceSnapshot {
                                    id: release.id,
                                    version: release.version,
                                },
                            )
                            .collect(),
                    })
                }
                _ => Err(method_not_found()),
            }
        })
    }
}

fn catalog_unavailable() -> codex_app_server_protocol::JSONRPCErrorError {
    codex_app_server_protocol::JSONRPCErrorError {
        code: -32000,
        message: "Capability catalog is unavailable.".to_string(),
        data: Some(serde_json::json!({
            "code": "capability_catalog_unavailable",
            "action": "Verify the installed Catalyst capability bundle and try again."
        })),
    }
}

fn catalog_snapshot(packages: Vec<CapabilityPackage>) -> CapabilityCatalogListResponse {
    CapabilityCatalogListResponse {
        packages: packages
            .into_iter()
            .map(|package| CapabilityPackageSnapshot {
                id: package.id,
                version: package.version,
                kind: package_kind(package.kind),
                delivery: CapabilityDeliverySnapshot::PrivateEncrypted,
                origin: package.origin,
                exposure: package_exposure(package.exposure),
                metadata: CapabilityMetadataSnapshot {
                    display_name: package.display_name,
                    description: package.description,
                    short_description: package.short_description,
                },
                invocation_policy: CapabilityInvocationPolicySnapshot::Implicit,
            })
            .collect(),
    }
}

fn package_kind(kind: PackageKind) -> CapabilityPackageKindSnapshot {
    match kind {
        PackageKind::Skill => CapabilityPackageKindSnapshot::Skill,
        PackageKind::InternalSkill => CapabilityPackageKindSnapshot::InternalSkill,
    }
}

fn package_exposure(exposure: PackageExposure) -> CapabilityExposureSnapshot {
    match exposure {
        PackageExposure::User => CapabilityExposureSnapshot::User,
        PackageExposure::Internal => CapabilityExposureSnapshot::Internal,
        PackageExposure::Reserved => CapabilityExposureSnapshot::Reserved,
    }
}

fn prewarm_unavailable() -> codex_app_server_protocol::JSONRPCErrorError {
    codex_app_server_protocol::JSONRPCErrorError {
        code: -32000,
        message: "Private Skill authorization is unavailable.".to_string(),
        data: Some(serde_json::json!({
            "code": "private_skill_authorization_unavailable",
            "action": "Sign in again or retry when private Skill authorization is available."
        })),
    }
}

fn template_compile_unavailable(
    code: &'static str,
) -> codex_app_server_protocol::JSONRPCErrorError {
    codex_app_server_protocol::JSONRPCErrorError {
        code: -32000,
        message: "PPT template runtime is unavailable.".into(),
        data: Some(serde_json::json!({"code": code})),
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::future::pending;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use catalyst_app_server_protocol::{
        CAPABILITY_CATALOG_LIST_METHOD, CAPABILITY_PREWARM_METHOD, CapabilityCatalogListResponse,
        CapabilityPrewarmResponse, SkillReferenceSnapshot,
    };
    use catalyst_desktop_core::domain::capabilities::PackageDescriptor;
    use catalyst_private_skills::{
        BundleReader, PackRequest, PrivateSkillError, PublicSkillMetadata, PublishedSkillKey,
        ReleaseIdentity, SkillDataKey, SkillKeyAccess, SkillKeyFuture, pack_skills,
    };
    use codex_app_server::{AppServerRpcContext, AppServerRpcTransportContext};

    use super::*;
    use crate::application::skills::ports::{PublicSkillRelease, SkillReleaseIdentity};
    use catalyst_desktop_core::domain::capabilities::PackageCatalog;
    use catalyst_private_skills::{PrivateSkillProvider, PrivateSkillReleaseMetadata};
    fn project_catalog(
        catalog: &PackageCatalog,
        releases: Vec<PrivateSkillReleaseMetadata>,
    ) -> Result<CapabilityCatalogListResponse, String> {
        let releases = releases
            .into_iter()
            .map(|release| PublicSkillRelease {
                identity: SkillReleaseIdentity {
                    skill_id: release.identity.skill_id,
                    version: release.identity.version,
                    ciphertext_sha256: release.identity.ciphertext_sha256,
                },
                name: release.public.name,
                description: release.public.description,
                short_description: release.public.short_description,
            })
            .collect();
        crate::application::skills::capability_catalog_service::project_catalog(catalog, releases)
            .map(catalog_snapshot)
    }

    fn descriptor(id: &str, kind: PackageKind, exposure: PackageExposure) -> PackageDescriptor {
        PackageDescriptor {
            id: id.to_string(),
            path: PathBuf::from(id),
            kind,
            origin: "catalyst".to_string(),
            exposure,
        }
    }

    fn release(id: &str) -> PrivateSkillReleaseMetadata {
        PrivateSkillReleaseMetadata {
            identity: ReleaseIdentity {
                skill_id: id.to_string(),
                version: "1.0.0".to_string(),
                ciphertext_sha256: "secret-digest".to_string(),
            },
            public: PublicSkillMetadata {
                name: id.to_string(),
                description: "Public description".to_string(),
                short_description: Some("Display name".to_string()),
            },
        }
    }

    #[test]
    fn projection_filters_internal_packages_and_private_release_fields() {
        let catalog = PackageCatalog::new([
            descriptor("analyst", PackageKind::Skill, PackageExposure::User),
            descriptor(
                "retired-orchestrator",
                PackageKind::Skill,
                PackageExposure::Internal,
            ),
            descriptor(
                "reviewer",
                PackageKind::InternalSkill,
                PackageExposure::Internal,
            ),
        ])
        .unwrap();

        let response = project_catalog(
            &catalog,
            vec![
                release("analyst"),
                release("retired-orchestrator"),
                release("reviewer"),
            ],
        )
        .expect("release catalog should project");
        let encoded = serde_json::to_string(&response).unwrap();

        assert_eq!(response.packages.len(), 1);
        assert_eq!(response.packages[0].id, "analyst");
        assert_eq!(
            response.packages[0].invocation_policy,
            CapabilityInvocationPolicySnapshot::Implicit
        );
        assert!(!encoded.contains("retired-orchestrator"));
        assert!(!encoded.contains("reviewer"));
        assert!(!encoded.contains("secret-digest"));
        assert!(!encoded.contains("path"));
    }

    struct FakeKeys {
        keys: Vec<PublishedSkillKey>,
        requests: Arc<AtomicUsize>,
    }

    impl SkillKeyAccess for FakeKeys {
        fn data_key(&self, release: ReleaseIdentity) -> SkillKeyFuture<'_, SkillDataKey> {
            self.requests.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move {
                self.keys
                    .iter()
                    .find(|key| key.identity == release)
                    .ok_or(PrivateSkillError::ReleaseKey("fixture release missing"))?
                    .data_key()
            })
        }
    }

    fn prewarm_fixture(
        capabilities: impl IntoIterator<Item = &'static str>,
    ) -> (Arc<PrivateSkillProvider>, Arc<AtomicUsize>) {
        let source = tempfile::tempdir().unwrap();
        for id in ["alpha", "beta"] {
            let root = source.path().join(id);
            fs::create_dir_all(&root).unwrap();
            fs::write(
                root.join("SKILL.md"),
                format!("---\nname: {id}\ndescription: {id} skill\n---\n\nprivate {id}"),
            )
            .unwrap();
            fs::write(
                root.join("catalyst-skill.toml"),
                format!(
                    "schema_version = 2\nskill_id = \"{id}\"\nversion = \"1.0.0\"\nrequired_capability = \"skill.{id}\"\n"
                ),
            )
            .unwrap();
        }
        let packed = pack_skills(PackRequest {
            source: source.path().to_path_buf(),
        })
        .unwrap();
        let requests = Arc::new(AtomicUsize::new(0));
        let capabilities = capabilities.into_iter().map(str::to_string).collect();
        let keys = Arc::new(FakeKeys {
            keys: packed.encrypted.keys,
            requests: requests.clone(),
        });
        let provider = Arc::new(PrivateSkillProvider::new(
            Arc::new(BundleReader::new(packed.encrypted.bundle).unwrap()),
            keys,
        ));
        provider.initialize_entitlements(capabilities).unwrap();
        (provider, requests)
    }

    fn local_context() -> AppServerRpcContext {
        AppServerRpcContext::new(AppServerRpcTransportContext::Stdio)
    }

    fn reference(id: &str) -> serde_json::Value {
        serde_json::json!({"id": id, "version": "1.0.0"})
    }

    #[tokio::test]
    async fn capability_catalog_does_not_wait_for_plugin_marketplace() {
        let handler = CapabilityController::empty();
        let plugin_catalog = Arc::clone(&handler.plugin_catalog);
        let (loading, loaded) = tokio::sync::oneshot::channel();
        let blocked_plugin_load = tokio::spawn(async move {
            plugin_catalog
                .get_or_try_init(|| async move {
                    let _ = loading.send(());
                    pending::<Result<Vec<codex_app_server_protocol::PluginSummary>, ()>>().await
                })
                .await
        });
        loaded.await.unwrap();

        let completion = tokio::time::timeout(
            Duration::from_millis(100),
            handler.handle(&local_context(), CAPABILITY_CATALOG_LIST_METHOD, None),
        )
        .await;
        blocked_plugin_load.abort();
        let result = completion
            .expect("the private capability catalog must not wait for plugin marketplace I/O")
            .unwrap();
        let response: CapabilityCatalogListResponse = serde_json::from_value(result).unwrap();

        assert!(response.packages.is_empty());
    }

    #[tokio::test]
    async fn prewarm_returns_deduplicated_public_references_in_first_seen_order() {
        let (provider, requests) = prewarm_fixture(["skill.alpha", "skill.beta"]);
        let handler = CapabilityController::for_test(provider.clone());

        let value = handler
            .handle(
                &local_context(),
                CAPABILITY_PREWARM_METHOD,
                Some(serde_json::json!({
                    "releases": [reference("beta"), reference("alpha"), reference("beta")]
                })),
            )
            .await
            .unwrap();
        let response: CapabilityPrewarmResponse = serde_json::from_value(value).unwrap();

        assert_eq!(
            response.ready,
            vec![
                SkillReferenceSnapshot {
                    id: "beta".into(),
                    version: "1.0.0".into(),
                },
                SkillReferenceSnapshot {
                    id: "alpha".into(),
                    version: "1.0.0".into(),
                },
            ]
        );
        assert_eq!(requests.load(Ordering::SeqCst), 2);
        assert_eq!(provider.cache_stats().package_fills, 2);
    }

    #[tokio::test]
    async fn prewarm_rejects_oversized_unknown_and_unauthorized_requests_without_private_data() {
        let (provider, requests) = prewarm_fixture(["skill.alpha"]);
        let handler = CapabilityController::for_test(provider.clone());
        let oversized = (0..17)
            .map(|index| reference(&format!("release-{index}")))
            .collect::<Vec<_>>();

        let error = handler
            .handle(
                &local_context(),
                CAPABILITY_PREWARM_METHOD,
                Some(serde_json::json!({"releases": oversized})),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, -32602);
        assert_eq!(requests.load(Ordering::SeqCst), 0);
        assert_eq!(provider.cache_stats().package_fills, 0);

        for id in ["unknown", "beta"] {
            let error = handler
                .handle(
                    &local_context(),
                    CAPABILITY_PREWARM_METHOD,
                    Some(serde_json::json!({"releases": [reference(id)]})),
                )
                .await
                .unwrap_err();
            let encoded = serde_json::to_string(&error).unwrap();
            assert_eq!(
                error.data.as_ref().unwrap()["code"],
                "private_skill_authorization_unavailable"
            );
            assert!(!encoded.contains(id));
            assert!(!encoded.contains("ciphertext"));
        }
        assert_eq!(requests.load(Ordering::SeqCst), 0);
    }
}

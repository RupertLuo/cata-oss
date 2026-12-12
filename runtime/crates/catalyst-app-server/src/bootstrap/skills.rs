use crate::application::skills::{
    capability_catalog_service::{CapabilityCatalogService, project_catalog},
    ports::SkillReleaseAccess,
    skill_defaults_service::{SkillDefaultsService, default_skill_catalog},
};
use crate::infrastructure::{
    codex::plugin_catalog_gateway::SharedPluginCatalog,
    skills::private_skill_release_gateway::PrivateSkillReleaseGateway,
    sqlite::{SharedDatabase, skill_defaults_repository::SharedSkillDefaultsRepository},
};
use crate::rpc::{
    capability_controller::CapabilityController, skill_defaults_controller::SkillDefaultsController,
};
use catalyst_private_skills::{PackageCatalogFile, PrivateSkillProvider, package_catalog_source};
use catalyst_runtime::private_skill_session::PrivateSkillSessionManager;
use std::sync::Arc;

pub(crate) fn build_skill_controllers(
    database: SharedDatabase,
    provider: Arc<PrivateSkillProvider>,
    session: Arc<PrivateSkillSessionManager>,
    plugins: SharedPluginCatalog,
    account: Arc<catalyst_auth_client::CatalystAuthClient>,
) -> (SkillDefaultsController, CapabilityController) {
    let compiler = catalyst_private_skills::TemplateCompiler::new(
        Arc::clone(&provider),
        std::env::temp_dir(),
    )
    .map(Arc::new)
    .map_err(|_| tracing::warn!("template compiler initialization failed"))
    .ok();
    let access: Arc<dyn SkillReleaseAccess> =
        Arc::new(PrivateSkillReleaseGateway::new(provider, Some(session)));
    let catalog = PackageCatalogFile::parse(package_catalog_source().as_ref())
        .map_err(|error| error.to_string());
    let defaults = catalog
        .as_ref()
        .map_err(|_| ())
        .and_then(|catalog| default_skill_catalog(catalog, access.releases()));
    let capabilities = catalog.and_then(|catalog| project_catalog(&catalog, access.releases()));
    (
        SkillDefaultsController::new(SkillDefaultsService::new(
            Arc::new(SharedSkillDefaultsRepository(database)),
            defaults,
            Some(Arc::clone(&access)),
        )),
        CapabilityController::new(
            CapabilityCatalogService::new(capabilities, Some(access)),
            plugins,
        )
        .with_template_compiler(compiler, account),
    )
}
#[cfg(test)]
pub(crate) fn empty_skill_defaults(database: SharedDatabase) -> SkillDefaultsController {
    SkillDefaultsController::new(SkillDefaultsService::new(
        Arc::new(SharedSkillDefaultsRepository(database)),
        Ok(Default::default()),
        None,
    ))
}

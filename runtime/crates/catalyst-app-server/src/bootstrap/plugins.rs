use crate::application::plugins::plugin_grant_service::PluginGrantService;
use crate::infrastructure::{
    codex::plugin_catalog_gateway::SharedPluginCatalog,
    sqlite::{SharedDatabase, plugin_grant_repository::SharedPluginGrantRepository},
};
use crate::rpc::plugin_controller::PluginController;
use std::sync::Arc;
pub(crate) fn build_plugin_controller(
    database: SharedDatabase,
    catalog: SharedPluginCatalog,
) -> PluginController {
    PluginController::new(
        PluginGrantService::new(Arc::new(SharedPluginGrantRepository::new(database))),
        catalog,
    )
}

//! Share the mutation gate between RPC dispatch and the existing atomic installation preparation.
use super::workspace::WorkspaceResources;
use crate::application::updates::mutation_gate::DesktopMutationGate;
use crate::application::updates::update_service::UpdateService;
use crate::infrastructure::updates::workspace_update_preparation::WorkspaceUpdatePreparationPort;
use crate::infrastructure::updates::workspace_update_recovery::WorkspaceUpdateRecoveryReader;
use crate::rpc::update_controller::UpdateController;
use catalyst_auth_client::CatalystAuthClient;
use catalyst_desktop_core::application::update_service::AtomicUpdateService;
use std::sync::{Arc, Mutex};

pub(crate) fn build_update_controller(
    workspace: &WorkspaceResources,
    account: Arc<CatalystAuthClient>,
    mutation_gate: Arc<DesktopMutationGate>,
) -> UpdateController {
    let preparation = Arc::new(WorkspaceUpdatePreparationPort::new(
        workspace.activity(),
        workspace.database(),
        workspace.path(),
        mutation_gate,
    ));
    let install = Arc::new(Mutex::new(AtomicUpdateService::new(preparation)));
    let recovery = Arc::new(WorkspaceUpdateRecoveryReader::new(workspace.database()));
    UpdateController::new(Arc::new(UpdateService::new(account, install, recovery)))
}

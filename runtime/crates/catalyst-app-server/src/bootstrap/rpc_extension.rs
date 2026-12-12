//! Production RPC dependency assembly. Protocol adaptation stays in rpc; use cases have application owners.

use crate::application::updates::mutation_gate::DesktopMutationGate;

use super::workspace::WorkspaceResources;
use crate::application::account::ports::AccountApi;
use crate::application::account::product_account_service::ProductAccountService;
use crate::application::usage::usage_submission_service::UsageSubmissionService;
use crate::infrastructure::account::managed_credentials_gateway::ManagedAccountCredentialGateway;
use crate::infrastructure::usage::{UsageSubmissionApi, UsageSubmissionGateway};
use crate::rpc::CatalystRpcExtension;
use crate::rpc::account_controller::AccountController;
use crate::rpc::credential_controller::CredentialController;
use crate::rpc::feature_handlers::ProductFeatureHandlers;
use crate::rpc::provider_controller::ProviderController;
use crate::rpc::router::CatalystRpcHandler;
use crate::rpc::router::CatalystRpcRouter;
use crate::rpc::runtime_controller::RuntimeController;
use crate::rpc::schedule_controller::ScheduleController;
use crate::rpc::turn_controller::TurnController;
use crate::rpc::usage_controller::UsageController;
use crate::rpc::workspace_controller::WorkspaceController;
use catalyst_app_server_protocol::CATALYST_METHODS;
use catalyst_auth_client::CatalystAuthClient;
use catalyst_document_runtime::DocumentRuntimeService;
use catalyst_private_skills::PrivateSkillProvider;
use catalyst_runtime::control::CatalystControlService;
use catalyst_runtime::credential_coordination::ManagedCredentialCoordinator;
use catalyst_runtime::managed_credentials::ManagedCredentialCache;
use catalyst_runtime::private_skills::PrivateSkillReadiness;
use std::sync::Arc;

// This is the composition root: keeping every dependency explicit makes runtime wiring and
// ownership visible at the single construction boundary.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_rpc_extension(
    control: Arc<CatalystControlService>,
    account: Arc<CatalystAuthClient>,
    managed_credentials: Arc<ManagedCredentialCache>,
    managed_config_enabled: bool,
    private_skills: Arc<PrivateSkillProvider>,
    private_skill_readiness: PrivateSkillReadiness,
    session_manager_for_runtime_read: Arc<
        catalyst_runtime::private_skill_session::PrivateSkillSessionManager,
    >,
    document_runtime: Arc<DocumentRuntimeService>,
    schedule_parser: catalyst_runtime::model_tasks::schedule_parsing_service::CatalystScheduleParser,
    structured_analyzer: catalyst_runtime::model_tasks::structured_analysis::CatalystStructuredAnalyzer,
    workspace: WorkspaceResources,
    task_data_sources_enabled: bool,
    completed_artifact_capture_enabled: bool,
) -> CatalystRpcExtension {
    let workspace_path = workspace.path();
    let artifact_root = workspace_path
        .parent()
        .unwrap_or_else(|| std::path::Path::new("."))
        .join("artifacts");
    let mutation_gate = Arc::new(DesktopMutationGate::default());
    let updates = Arc::new(super::updates::build_update_controller(
        &workspace,
        account.clone(),
        Arc::clone(&mutation_gate),
    ));
    let usage_account: Arc<dyn UsageSubmissionApi> = account.clone();
    let usage = Arc::new(UsageController::from_service(UsageSubmissionService::new(
        Arc::new(UsageSubmissionGateway(usage_account)),
    )));
    let artifacts =
        super::artifacts::build_artifact_controller(workspace.database(), artifact_root);
    let codex_home = workspace_path
        .parent()
        .unwrap_or_else(|| std::path::Path::new("."))
        .to_path_buf();
    let migration = super::migration::build_migration_controller(
        workspace.database(),
        codex_home,
        std::env::var_os("CATALYST_LEGACY_IB_TOOLS_DATA_DIR")
            .filter(|value| !value.is_empty())
            .map(std::path::PathBuf::from),
    );
    let session_manager = std::sync::Arc::new(
        catalyst_runtime::private_skill_session::PrivateSkillSessionManager::new(
            Arc::clone(&account),
            Arc::clone(&private_skills),
            private_skill_readiness.clone(),
        ),
    );
    let product_account = Arc::new(ProductAccountService::new(
        account.clone(),
        Arc::new(ManagedAccountCredentialGateway::new(
            ManagedCredentialCoordinator::new(
                Arc::clone(&account),
                Arc::clone(&managed_credentials),
                managed_config_enabled,
            ),
        )),
        session_manager.clone(),
    ));
    let plugin_catalog =
        crate::infrastructure::codex::plugin_catalog_gateway::shared_plugin_catalog();
    let credential_coordinator =
        catalyst_runtime::credential_coordination::ManagedCredentialCoordinator::new(
            Arc::clone(&account),
            Arc::clone(&managed_credentials),
            managed_config_enabled,
        );
    let turns = Arc::new(TurnController::new(
        super::turn_submission::build_turn_submission_service(
            workspace.database(),
            Arc::clone(&private_skills),
        ),
        Arc::clone(&session_manager),
        credential_coordinator.clone(),
        Arc::clone(&plugin_catalog),
    ));
    let quickstarts = super::quickstarts::build_quickstart_controller(
        workspace.database(),
        &private_skills,
        Arc::clone(&turns),
    );
    let plugins =
        super::plugins::build_plugin_controller(workspace.database(), Arc::clone(&plugin_catalog));
    let (skill_defaults, capabilities) = super::skills::build_skill_controllers(
        workspace.database(),
        Arc::clone(&private_skills),
        Arc::clone(&session_manager),
        Arc::clone(&plugin_catalog),
        Arc::clone(&account),
    );
    let (turn_inputs, turn_presentations) =
        super::turn_history::build_turn_history_controllers(workspace.database());
    assemble_rpc_extension(
        control,
        product_account.clone(),
        workspace.into_controller(),
        ProductFeatureHandlers {
            artifacts,
            capabilities,
            migration,
            plugins,
            quickstarts,
            schedules: ScheduleController::new(schedule_parser, product_account.clone()),
            analysis: crate::rpc::analysis_controller::AnalysisController::new(
                Some(structured_analyzer),
                product_account.clone(),
            ),
            skill_defaults,
            turn_presentations,
            turn_inputs,
            turns,
            updates,
            usage,
        },
        mutation_gate,
        Some(session_manager_for_runtime_read),
        document_runtime,
        task_data_sources_enabled,
        completed_artifact_capture_enabled,
    )
}

pub(crate) fn assemble_rpc_extension(
    control: Arc<CatalystControlService>,
    account: Arc<dyn AccountApi>,
    workspace: WorkspaceController,
    features: ProductFeatureHandlers,
    mutation_gate: Arc<DesktopMutationGate>,
    session_manager_for_runtime_read: Option<
        Arc<catalyst_runtime::private_skill_session::PrivateSkillSessionManager>,
    >,
    document_runtime: Arc<DocumentRuntimeService>,
    task_data_sources_enabled: bool,
    completed_artifact_capture_enabled: bool,
) -> CatalystRpcExtension {
    let ProductFeatureHandlers {
        artifacts,
        capabilities,
        migration,
        plugins,
        quickstarts,
        schedules,
        analysis,
        skill_defaults,
        turn_presentations,
        turn_inputs,
        turns,
        updates,
        usage,
    } = features;
    let account_operation_lock =
        Arc::new(crate::rpc::account_operation::AccountOperationLock::default());
    let runtime_handler: Arc<dyn CatalystRpcHandler> =
        if let Some(sm) = session_manager_for_runtime_read {
            Arc::new(
                RuntimeController::new(document_runtime, sm)
                    .with_task_data_sources(task_data_sources_enabled)
                    .with_completed_artifact_capture(completed_artifact_capture_enabled),
            )
        } else {
            Arc::new(
                RuntimeController::with_static_readiness(
                    document_runtime,
                    PrivateSkillReadiness::Missing,
                )
                .with_completed_artifact_capture(completed_artifact_capture_enabled),
            )
        };
    let handlers: Vec<Arc<dyn CatalystRpcHandler>> = vec![
        Arc::new(AccountController::new_with_operation_lock(
            Arc::clone(&account),
            Arc::clone(&account_operation_lock),
        )),
        Arc::new(artifacts),
        Arc::new(capabilities),
        Arc::new(migration),
        Arc::new(plugins),
        runtime_handler,
        Arc::new(ProviderController::new(
            Arc::clone(&control),
            Arc::clone(&account),
        )),
        Arc::new(CredentialController::new_with_authority(
            control,
            account,
            Arc::clone(&account_operation_lock),
        )),
        Arc::new(skill_defaults),
        Arc::new(quickstarts),
        Arc::new(schedules),
        Arc::new(analysis.with_operation_lock(account_operation_lock)),
        Arc::new(turn_presentations),
        Arc::new(turn_inputs),
        turns,
        updates,
        usage,
        Arc::new(workspace),
    ];
    let router = CatalystRpcRouter::new(handlers, CATALYST_METHODS)
        .expect("built-in Catalyst RPC handlers must match the protocol manifest");
    CatalystRpcExtension::from_router(router, mutation_gate)
}

pub(crate) mod account_controller;
pub(crate) mod account_operation;
pub(crate) mod artifact_controller;
pub(crate) mod capability_controller;
pub(crate) mod credential_controller;
pub(crate) mod feature_handlers;
pub(crate) mod migration_controller;
mod mutation_guard;

pub(crate) mod analysis_controller;
pub(crate) mod plugin_controller;
pub(crate) mod provider_controller;
pub(crate) mod quickstart_controller;
pub mod router;
pub(crate) mod runtime_controller;
pub(crate) mod schedule_controller;
pub(crate) mod skill_defaults_controller;
mod support;
#[cfg(test)]
mod test_handlers;
mod thread_metadata;
pub(crate) mod turn_controller;
pub(crate) mod turn_input_controller;
pub(crate) mod turn_presentation_controller;
pub(crate) mod update_controller;
pub(crate) mod usage_controller;
pub(crate) mod workspace_controller;
mod workspace_presenter;

use crate::application::updates::mutation_gate::DesktopMutationGate;
use catalyst_app_server_protocol::CATALYST_METHODS;
use codex_app_server::{AppServerRpcContext, AppServerRpcExtension, AppServerRpcFuture};
use mutation_guard::{is_mutating_method, update_install_pending_error};
use router::CatalystRpcRouter;
use std::sync::Arc;
use support::authorize;

#[cfg(test)]
use crate::bootstrap::workspace::WorkspaceResources;
#[cfg(test)]
use {
    crate::application::account::ports::AccountStatusApi,
    crate::application::account::test_support::StatusOnlyAccountApi,
    capability_controller::CapabilityController,
    catalyst_document_runtime::DocumentRuntimeService,
    catalyst_runtime::control::CatalystControlService,
    feature_handlers::ProductFeatureHandlers,
    schedule_controller::ScheduleController,
    test_handlers::{UnavailableTurnRpcHandler, UnavailableUpdateRpcHandler},
};

#[derive(Debug)]
pub struct CatalystRpcExtension {
    router: CatalystRpcRouter,
    mutation_gate: Arc<DesktopMutationGate>,
}

impl CatalystRpcExtension {
    #[cfg(test)]
    fn with_account_status_api(
        control: Arc<CatalystControlService>,
        account: Arc<dyn AccountStatusApi>,
        workspace: WorkspaceResources,
    ) -> Self {
        let skill_defaults = crate::bootstrap::skills::empty_skill_defaults(workspace.database());
        let quickstarts =
            crate::bootstrap::quickstarts::unavailable_quickstarts(workspace.database());
        let artifacts = crate::bootstrap::artifacts::build_artifact_controller(
            workspace.database(),
            std::env::temp_dir().join(format!("catalyst-artifacts-test-{}", std::process::id())),
        );
        let migration = crate::bootstrap::migration::build_migration_controller(
            workspace.database(),
            std::env::temp_dir().join(format!("catalyst-codex-home-test-{}", std::process::id())),
            None,
        );
        let plugin_catalog =
            crate::infrastructure::codex::plugin_catalog_gateway::shared_plugin_catalog();
        let plugins = crate::bootstrap::plugins::build_plugin_controller(
            workspace.database(),
            plugin_catalog,
        );
        let (turn_inputs, turn_presentations) =
            crate::bootstrap::turn_history::build_turn_history_controllers(workspace.database());
        let account = Arc::new(StatusOnlyAccountApi::new(account));
        crate::bootstrap::rpc_extension::assemble_rpc_extension(
            control,
            account.clone(),
            workspace.into_controller(),
            ProductFeatureHandlers {
                artifacts,
                capabilities: CapabilityController::empty(),
                migration,
                plugins,
                quickstarts,
                schedules: ScheduleController::unavailable(account.clone()),
                analysis: analysis_controller::AnalysisController::new(None, account.clone()),
                skill_defaults,
                turn_presentations,
                turn_inputs,
                turns: Arc::new(UnavailableTurnRpcHandler),
                updates: Arc::new(UnavailableUpdateRpcHandler),
                usage: Arc::new(test_handlers::UnavailableUsageRpcHandler),
            },
            Arc::new(DesktopMutationGate::default()),
            None,
            Arc::new(DocumentRuntimeService::new(
                std::env::temp_dir().join("catalyst-missing-document-runtime-test"),
            )),
            false,
            false,
        )
    }

    pub(crate) fn from_router(
        router: CatalystRpcRouter,
        mutation_gate: Arc<DesktopMutationGate>,
    ) -> Self {
        Self {
            router,
            mutation_gate,
        }
    }
}

impl AppServerRpcExtension for CatalystRpcExtension {
    fn methods(&self) -> &'static [&'static str] {
        CATALYST_METHODS
    }

    fn concurrent_methods(&self) -> &'static [&'static str] {
        // Analysis has its own two-request limit and account lease. Account status
        // may wait for that lease, so it must also leave the receive loop available.
        &[
            catalyst_app_server_protocol::MODEL_ANALYSIS_METHOD,
            catalyst_app_server_protocol::MODEL_EMBEDDING_METHOD,
            catalyst_app_server_protocol::MODEL_RERANK_METHOD,
            catalyst_app_server_protocol::ACCOUNT_STATUS_METHOD,
            catalyst_app_server_protocol::TEMPLATE_COMPILE_METHOD,
        ]
    }

    fn handle<'a>(
        &'a self,
        context: AppServerRpcContext,
        method: &'a str,
        params: Option<serde_json::Value>,
    ) -> AppServerRpcFuture<'a> {
        Box::pin(async move {
            authorize(&context)?;
            if self.mutation_gate.is_closed() && is_mutating_method(method) {
                return Err(update_install_pending_error());
            }
            self.router.handle(&context, method, params).await
        })
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::sync::Arc;
    use std::sync::Mutex;

    use catalyst_app_server_protocol::ACCOUNT_STATUS_METHOD;
    use catalyst_app_server_protocol::CAPABILITY_CATALOG_LIST_METHOD;
    use catalyst_app_server_protocol::CREDENTIAL_STORE_METHOD;
    use catalyst_app_server_protocol::DESKTOP_HANDSHAKE_METHOD;
    use catalyst_app_server_protocol::MIGRATION_STATUS_METHOD;
    use catalyst_app_server_protocol::PRIVATE_PROTOCOL_VERSION;
    use catalyst_app_server_protocol::PROJECT_OPEN_METHOD;
    use catalyst_app_server_protocol::PROVIDER_LIST_METHOD;
    use catalyst_app_server_protocol::RUNTIME_READ_METHOD;
    use catalyst_auth_client::ClientError;
    use catalyst_auth_client::VerifiedSession;
    use catalyst_auth_protocol::AccessState;
    use catalyst_auth_protocol::AccountRole;
    use catalyst_auth_protocol::AuthErrorCode;
    use catalyst_auth_protocol::UserSummary;
    use catalyst_runtime::test_support::test_control_service;
    use codex_app_server::AppServerRpcContext;
    use codex_app_server::AppServerRpcExtension;
    use codex_app_server::AppServerRpcTransportContext;
    use codex_app_server_protocol::JSONRPCErrorError;

    use super::CatalystRpcExtension;
    use crate::application::account::ports::AccountStatusApi;
    use crate::application::account::ports::AccountStatusFuture;
    use crate::bootstrap::workspace::WorkspaceResources;

    fn test_workspace() -> WorkspaceResources {
        let directory = tempfile::tempdir().unwrap();
        WorkspaceResources::open(
            directory.path().join("workspace.sqlite3"),
            Arc::new(crate::turn_context_extension::NativeThreadActivityRegistry::default()),
        )
        .unwrap()
    }

    struct FakeAccountStatusApi(Mutex<Option<Result<VerifiedSession, ClientError>>>);

    impl AccountStatusApi for FakeAccountStatusApi {
        fn verify(&self) -> AccountStatusFuture<'_> {
            Box::pin(async move { self.0.lock().unwrap().take().unwrap() })
        }
    }

    fn local_context() -> AppServerRpcContext {
        AppServerRpcContext::new(AppServerRpcTransportContext::Stdio)
    }

    fn remote_control_context() -> AppServerRpcContext {
        AppServerRpcContext::new(AppServerRpcTransportContext::RemoteControl)
    }

    async fn handle(
        method: &str,
        params: Option<serde_json::Value>,
        context: AppServerRpcContext,
    ) -> Result<serde_json::Value, JSONRPCErrorError> {
        let account = Arc::new(FakeAccountStatusApi(Mutex::new(Some(Err(
            ClientError::new(AuthErrorCode::AuthRequired, "not signed in"),
        )))));
        CatalystRpcExtension::with_account_status_api(
            test_control_service(),
            account,
            test_workspace(),
        )
        .handle(context, method, params)
        .await
    }

    async fn handle_as_active(
        method: &str,
        params: Option<serde_json::Value>,
        context: AppServerRpcContext,
    ) -> Result<serde_json::Value, JSONRPCErrorError> {
        let account = Arc::new(FakeAccountStatusApi(Mutex::new(Some(Ok(
            VerifiedSession {
                user: UserSummary {
                    id: "user-1".to_string(),
                    email: "private@example.com".to_string(),
                    name: "Private User".to_string(),
                    role: AccountRole::User,
                    status: "active".to_string(),
                },
                device_id: "device-1".to_string(),
                access: AccessState::Active,
                capabilities: BTreeSet::from(["catalyst.access".to_string()]),
            },
        )))));
        CatalystRpcExtension::with_account_status_api(
            test_control_service(),
            account,
            test_workspace(),
        )
        .handle(context, method, params)
        .await
    }

    async fn account_status(result: Result<VerifiedSession, ClientError>) -> serde_json::Value {
        CatalystRpcExtension::with_account_status_api(
            test_control_service(),
            Arc::new(FakeAccountStatusApi(Mutex::new(Some(result)))),
            test_workspace(),
        )
        .handle(local_context(), ACCOUNT_STATUS_METHOD, None)
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn account_status_without_session_reports_auth_required() {
        let value = account_status(Err(ClientError::new(
            AuthErrorCode::AuthRequired,
            "not signed in",
        )))
        .await;
        assert_eq!(
            value,
            serde_json::json!({"authenticated": false, "code": "AUTH_REQUIRED"})
        );
    }

    #[tokio::test]
    async fn account_status_verifies_online_without_exposing_session_material() {
        let value = account_status(Ok(VerifiedSession {
            user: UserSummary {
                id: "user-1".to_string(),
                email: "private@example.com".to_string(),
                name: "Private User".to_string(),
                role: AccountRole::Admin,
                status: "active".to_string(),
            },
            device_id: "device-1".to_string(),
            access: AccessState::Active,
            capabilities: BTreeSet::from([
                "catalyst.access".to_string(),
                "skill.evidence-draft".to_string(),
            ]),
        }))
        .await;
        assert_eq!(value["authenticated"], true);
        assert_eq!(value["user"]["id"], "user-1");
        assert_eq!(value["user"]["name"], "Private User");
        assert_eq!(value["user"]["role"], "admin");
        assert_eq!(value["deviceId"], "device-1");
        assert_eq!(value["access"], "active");
        let encoded = value.to_string();
        for forbidden in ["session", "privateKey", "publicKey", "password"] {
            assert!(!encoded.contains(forbidden));
        }
    }

    #[tokio::test]
    async fn runtime_read_returns_compiled_capabilities() {
        let result = handle(RUNTIME_READ_METHOD, None, local_context())
            .await
            .unwrap();
        assert_eq!(result["product"], "Catalyst");
        assert_eq!(result["privateProtocolVersion"], PRIVATE_PROTOCOL_VERSION);
    }

    #[tokio::test]
    async fn capability_catalog_is_registered_and_returns_public_metadata_shape() {
        let result = handle(CAPABILITY_CATALOG_LIST_METHOD, None, local_context())
            .await
            .unwrap();
        assert_eq!(result, serde_json::json!({"packages": []}));
    }

    #[tokio::test]
    async fn migration_status_does_not_treat_an_empty_desktop_data_directory_as_legacy_data() {
        let result = handle(MIGRATION_STATUS_METHOD, None, local_context())
            .await
            .unwrap();
        assert_eq!(result["state"], "notStarted");
        assert_eq!(result["sourceAvailable"], false);
        assert_eq!(result["items"], serde_json::json!([]));
    }

    #[tokio::test]
    async fn desktop_handshake_reports_exact_protocol_identity() {
        let result = handle(
            DESKTOP_HANDSHAKE_METHOD,
            Some(serde_json::json!({
                "desktopVersion": "0.1.0",
                "protocolVersion": PRIVATE_PROTOCOL_VERSION,
                "platform": "windows",
                "arch": "x64",
                "capabilities": [],
                "schemaDigest": "client-digest"
            })),
            local_context(),
        )
        .await
        .unwrap();
        assert_eq!(result["minimumProtocolVersion"], PRIVATE_PROTOCOL_VERSION);
        assert_eq!(result["maximumProtocolVersion"], PRIVATE_PROTOCOL_VERSION);
        assert_eq!(result["schemaDigest"].as_str().unwrap().len(), 64);
        assert_eq!(result["codexRevision"], env!("CATALYST_CODEX_REVISION"));
    }

    #[tokio::test]
    async fn provider_list_groups_model_and_search_services() {
        let result = handle(PROVIDER_LIST_METHOD, None, local_context())
            .await
            .unwrap();
        assert_eq!(result["modelProviders"][0]["id"], "deepseek");
        assert_eq!(result["searchServices"][0]["id"], "tavily");
    }

    #[tokio::test]
    async fn credential_store_rejects_remote_control_before_parsing_secret() {
        let error = handle_as_active(
            CREDENTIAL_STORE_METHOD,
            Some(serde_json::json!({"providerId": "deepseek", "value": "secret"})),
            remote_control_context(),
        )
        .await
        .unwrap_err();
        assert_eq!(error.data.unwrap()["code"], "private_rpc_not_authorized");
    }

    #[tokio::test]
    async fn invalid_params_never_echo_the_secret() {
        let error = handle_as_active(
            CREDENTIAL_STORE_METHOD,
            Some(serde_json::json!({"providerId": 7, "value": "never-log-me"})),
            local_context(),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, -32602);
        assert!(!format!("{error:?}").contains("never-log-me"));
    }

    #[tokio::test]
    async fn pending_update_rejects_new_workspace_mutations_before_parsing_params() {
        let extension = CatalystRpcExtension::with_account_status_api(
            test_control_service(),
            Arc::new(FakeAccountStatusApi(Mutex::new(Some(Err(
                ClientError::new(AuthErrorCode::AuthRequired, "not signed in"),
            ))))),
            test_workspace(),
        );
        extension.mutation_gate.close();
        let error = extension
            .handle(local_context(), PROJECT_OPEN_METHOD, None)
            .await
            .unwrap_err();

        assert_eq!(error.data.unwrap()["code"], "update_install_pending");
    }
}

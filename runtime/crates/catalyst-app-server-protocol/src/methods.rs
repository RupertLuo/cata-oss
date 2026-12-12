pub const RUNTIME_READ_METHOD: &str = "catalyst/runtime/read";
pub const DESKTOP_HANDSHAKE_METHOD: &str = "catalyst/desktop/handshake";
pub const ACCOUNT_STATUS_METHOD: &str = "catalyst/account/status";
pub const ACCOUNT_QUOTA_METHOD: &str = "catalyst/account/quota";
pub const ACCOUNT_LOGIN_METHOD: &str = "catalyst/account/login";
pub const ACCOUNT_REGISTER_METHOD: &str = "catalyst/account/register";
pub const ACCOUNT_REDEEM_METHOD: &str = "catalyst/account/redeem";
pub const ACCOUNT_LOGOUT_METHOD: &str = "catalyst/account/logout";
pub const ACCOUNT_REGISTER_START_METHOD: &str = "catalyst/account/registerStart";
pub const ACCOUNT_REGISTER_VERIFY_METHOD: &str = "catalyst/account/registerVerify";
pub const ACCOUNT_PASSWORD_RESET_START_METHOD: &str = "catalyst/account/passwordResetStart";
pub const ACCOUNT_PASSWORD_RESET_COMPLETE_METHOD: &str = "catalyst/account/passwordResetComplete";
pub const ACCOUNT_LOGIN_V2_METHOD: &str = "catalyst/account/loginV2";
pub const PROVIDER_LIST_METHOD: &str = "catalyst/provider/list";
pub const MODEL_EMBEDDING_METHOD: &str = "catalyst/model/embed";
pub const MODEL_RERANK_METHOD: &str = "catalyst/model/rerank";
pub const MODEL_ANALYSIS_METHOD: &str = "catalyst/model/analyze";
pub const SCHEDULE_PARSE_METHOD: &str = "catalyst/schedule/parse";
pub const CREDENTIAL_LIST_METHOD: &str = "catalyst/credential/list";
pub const CREDENTIAL_STORE_METHOD: &str = "catalyst/credential/store";
pub const CREDENTIAL_REVALIDATE_METHOD: &str = "catalyst/credential/revalidate";
pub const CREDENTIAL_DELETE_METHOD: &str = "catalyst/credential/delete";
pub const PROJECT_LIST_METHOD: &str = "catalyst/project/list";
pub const PROJECT_OPEN_METHOD: &str = "catalyst/project/open";
pub const PROJECT_REMOVE_METHOD: &str = "catalyst/project/remove";
pub const TASK_CREATE_METHOD: &str = "catalyst/task/create";
pub const TASK_LIST_METHOD: &str = "catalyst/task/list";
pub const TASK_RENAME_METHOD: &str = "catalyst/task/rename";
pub const TASK_MOVE_METHOD: &str = "catalyst/task/move";
pub const TASK_ARCHIVE_METHOD: &str = "catalyst/task/archive";
pub const THREAD_METADATA_LIST_METHOD: &str = "catalyst/thread-metadata/list";
pub const THREAD_PIN_UPDATE_METHOD: &str = "catalyst/thread-metadata/pin/update";
pub const PLACEMENT_MOVE_METHOD: &str = "catalyst/placement/move";
pub const PLACEMENT_READ_METHOD: &str = "catalyst/placement/read";
pub const PLACEMENT_LIST_METHOD: &str = "catalyst/placement/list";
pub const FILE_LIST_METHOD: &str = "catalyst/file/list";
pub const FILE_DELETE_METHOD: &str = "catalyst/file/delete";
pub const FILE_INVALIDATION_READ_METHOD: &str = "catalyst/file/invalidation/read";
pub const CAPABILITY_CATALOG_LIST_METHOD: &str = "catalyst/capabilities/catalog/list";
pub const CAPABILITY_PREWARM_METHOD: &str = "catalyst/capabilities/prewarm";
pub const TEMPLATE_COMPILE_METHOD: &str = "catalyst/ppt/template/compile";
pub const PLUGIN_CATALOG_LIST_METHOD: &str = "catalyst/plugins/catalog/list";
pub const THREAD_PLUGIN_GRANTS_READ_METHOD: &str = "catalyst/plugins/thread/grants/read";
pub const THREAD_PLUGIN_GRANTS_UPDATE_METHOD: &str = "catalyst/plugins/thread/grants/update";
pub const THREAD_SKILL_DEFAULTS_READ_METHOD: &str = "catalyst/skills/thread/defaults/read";
pub const THREAD_SKILL_DEFAULTS_UPDATE_METHOD: &str = "catalyst/skills/thread/defaults/update";
pub const CATALYST_TURN_START_METHOD: &str = "catalyst/turn/start";
pub const TURN_INPUTS_LIST_METHOD: &str = "catalyst/turn-inputs/list";
pub const TURN_PRESENTATIONS_LIST_METHOD: &str = "catalyst/turn-presentations/list";
pub const QUICKSTART_LIST_METHOD: &str = "catalyst/quickstarts/list";
pub const QUICKSTART_RUN_METHOD: &str = "catalyst/quickstarts/run";
pub const QUICKSTART_HISTORY_LIST_METHOD: &str = "catalyst/quickstarts/history/list";
pub const MIGRATION_STATUS_METHOD: &str = "catalyst/migration/status";
pub const MIGRATION_ANALYZE_METHOD: &str = "catalyst/migration/analyze";
pub const MIGRATION_EXECUTE_METHOD: &str = "catalyst/migration/execute";
pub const LEGACY_HISTORY_LIST_METHOD: &str = "catalyst/migration/legacy/list";
pub const LEGACY_HISTORY_CONTINUE_METHOD: &str = "catalyst/migration/legacy/continue";
pub const UPDATE_CHECK_METHOD: &str = "catalyst/update/check";
pub const UPDATE_STATUS_METHOD: &str = "catalyst/update/status";
pub const UPDATE_DOWNLOAD_CREDENTIAL_METHOD: &str = "catalyst/update/download-credential";
pub const UPDATE_DOWNLOADED_METHOD: &str = "catalyst/update/downloaded";
pub const UPDATE_PREPARE_INSTALL_METHOD: &str = "catalyst/update/prepare-install";
pub const USAGE_EVENTS_SUBMIT_METHOD: &str = "catalyst/usage/events/submit";

// Keep wire names and registration order stable. The request/response pairs
// mirror the production RPC handlers; () denotes no named payload (a null
// success response for registration/password reset, or a parameterless call).
macro_rules! catalyst_methods {
    ($($method:ident => ($request:ty, $response:ty)),+ $(,)?) => {
        pub const CATALYST_METHODS: &[&str] = &[$($method),+];

        #[cfg(test)]
        pub(crate) fn method_contracts() -> Vec<MethodContract> {
            vec![$(MethodContract {
                method: $method,
                request: schema_name::<$request>(),
                response: schema_name::<$response>(),
            }),+]
        }
    };
}

#[cfg(test)]
pub(crate) struct MethodContract {
    pub method: &'static str,
    pub request: Option<String>,
    pub response: Option<String>,
}

#[cfg(test)]
fn schema_name<T: schemars::JsonSchema + ts_rs::TS + 'static>() -> Option<String> {
    if std::any::TypeId::of::<T>() == std::any::TypeId::of::<()>() {
        None
    } else {
        let name = T::schema_name();
        assert_eq!(name, T::name(), "JSON and TS must name the same contract");
        Some(name)
    }
}

catalyst_methods!(
    TEMPLATE_COMPILE_METHOD => (crate::TemplateCompileParams, crate::TemplateCompileResponse),
    ARTIFACT_CONTENT_METHOD => (crate::ArtifactIdParams, crate::ArtifactContentResponse),
    ARTIFACT_COPY_METHOD => (crate::ArtifactCopyParams, crate::ArtifactCopyResponse),
    ARTIFACT_DELETE_METHOD => (crate::ArtifactIdParams, crate::ArtifactDeleteResponse),
    ARTIFACT_GET_METHOD => (crate::ArtifactIdParams, crate::ArtifactGetResponse),
    ARTIFACT_LIST_METHOD => ((), crate::ArtifactListResponse),
    DESKTOP_HANDSHAKE_METHOD => (crate::DesktopHandshakeRequest, crate::DesktopHandshakeResponse),
    ACCOUNT_STATUS_METHOD => ((), crate::AccountStatusResponse),
    ACCOUNT_QUOTA_METHOD => ((), crate::AccountQuotaResponse),
    ACCOUNT_LOGIN_METHOD => (crate::AccountLoginParams, crate::AccountStatusResponse),
    ACCOUNT_REGISTER_METHOD => (crate::AccountRegisterParams, crate::AccountStatusResponse),
    ACCOUNT_REDEEM_METHOD => (crate::AccountRedeemParams, crate::AccountStatusResponse),
    ACCOUNT_LOGOUT_METHOD => ((), crate::AccountStatusResponse),
    ACCOUNT_REGISTER_START_METHOD => (crate::AccountRegisterStartParams, ()),
    ACCOUNT_REGISTER_VERIFY_METHOD => (crate::AccountRegisterVerifyParams, ()),
    ACCOUNT_PASSWORD_RESET_START_METHOD => (crate::AccountPasswordResetStartParams, ()),
    ACCOUNT_PASSWORD_RESET_COMPLETE_METHOD => (crate::AccountPasswordResetCompleteParams, ()),
    ACCOUNT_LOGIN_V2_METHOD => (crate::AccountLoginV2Params, crate::AccountLoginV2Response),
    RUNTIME_READ_METHOD => ((), crate::RuntimeReadResponse),
    PROVIDER_LIST_METHOD => ((), crate::ProviderListResponse),
    MODEL_EMBEDDING_METHOD => (crate::ModelEmbeddingParams, crate::ModelAnalysisResponse),
    MODEL_RERANK_METHOD => (crate::ModelRerankParams, crate::ModelAnalysisResponse),
    MODEL_ANALYSIS_METHOD => (crate::ModelAnalysisParams, crate::ModelAnalysisResponse),
    SCHEDULE_PARSE_METHOD => (crate::ScheduleParseParams, crate::ScheduleParseResponse),
    CREDENTIAL_LIST_METHOD => ((), crate::CredentialListResponse),
    CREDENTIAL_STORE_METHOD => (crate::CredentialStoreParams, crate::CredentialMutationResponse),
    CREDENTIAL_REVALIDATE_METHOD => (crate::CredentialProviderParams, crate::CredentialMutationResponse),
    CREDENTIAL_DELETE_METHOD => (crate::CredentialProviderParams, crate::CredentialDeleteResponse),
    PROJECT_LIST_METHOD => ((), crate::ProjectListResponse),
    PROJECT_OPEN_METHOD => (crate::ProjectOpenParams, crate::ProjectMutationResponse),
    PROJECT_REMOVE_METHOD => (crate::ProjectRemoveParams, crate::ProjectRemoveResponse),
    TASK_CREATE_METHOD => (crate::TaskCreateParams, crate::TaskMutationResponse),
    TASK_LIST_METHOD => (crate::TaskListParams, crate::TaskListResponse),
    TASK_RENAME_METHOD => (crate::TaskRenameParams, crate::TaskMutationResponse),
    TASK_MOVE_METHOD => (crate::TaskMoveParams, crate::TaskMutationResponse),
    TASK_ARCHIVE_METHOD => (crate::TaskArchiveParams, crate::TaskArchiveResponse),
    THREAD_METADATA_LIST_METHOD => (crate::ThreadMetadataListParams, crate::ThreadMetadataListResponse),
    THREAD_PIN_UPDATE_METHOD => (crate::ThreadPinUpdateParams, crate::ThreadPinUpdateResponse),
    PLACEMENT_MOVE_METHOD => (crate::PlacementMoveParams, crate::PlacementMutationResponse),
    PLACEMENT_READ_METHOD => (crate::PlacementReadParams, crate::PlacementReadResponse),
    PLACEMENT_LIST_METHOD => (crate::PlacementListParams, crate::PlacementListResponse),
    FILE_LIST_METHOD => (crate::FileListParams, crate::FileListResponse),
    FILE_DELETE_METHOD => (crate::FileDeleteParams, crate::FileDeleteResponse),
    FILE_INVALIDATION_READ_METHOD => (crate::FileInvalidationReadParams, crate::FileInvalidationReadResponse),
    CAPABILITY_CATALOG_LIST_METHOD => ((), crate::CapabilityCatalogListResponse),
    CAPABILITY_PREWARM_METHOD => (crate::CapabilityPrewarmParams, crate::CapabilityPrewarmResponse),
    PLUGIN_CATALOG_LIST_METHOD => (crate::PluginCatalogListParams, crate::PluginCatalogListResponse),
    THREAD_PLUGIN_GRANTS_READ_METHOD => (crate::ThreadPluginGrantsReadParams, crate::ThreadPluginGrantsSnapshotResponse),
    THREAD_PLUGIN_GRANTS_UPDATE_METHOD => (crate::ThreadPluginGrantsUpdateParams, crate::ThreadPluginGrantsSnapshotResponse),
    THREAD_SKILL_DEFAULTS_READ_METHOD => (crate::ThreadSkillDefaultsReadParams, crate::ThreadSkillDefaultsSnapshotResponse),
    THREAD_SKILL_DEFAULTS_UPDATE_METHOD => (crate::ThreadSkillDefaultsUpdateParams, crate::ThreadSkillDefaultsSnapshotResponse),
    CATALYST_TURN_START_METHOD => (crate::CatalystTurnStartParams, crate::CatalystTurnStartResponse),
    TURN_INPUTS_LIST_METHOD => (crate::TurnInputsListParams, crate::TurnInputsListResponse),
    TURN_PRESENTATIONS_LIST_METHOD => (crate::TurnPresentationsListParams, crate::TurnPresentationsListResponse),
    QUICKSTART_LIST_METHOD => ((), crate::QuickStartListResponse),
    QUICKSTART_RUN_METHOD => (crate::QuickStartRunParams, crate::QuickStartRunResponse),
    QUICKSTART_HISTORY_LIST_METHOD => (crate::QuickStartHistoryListParams, crate::QuickStartHistoryListResponse),
    MIGRATION_STATUS_METHOD => ((), crate::MigrationStatusResponse),
    MIGRATION_ANALYZE_METHOD => ((), crate::MigrationStatusResponse),
    MIGRATION_EXECUTE_METHOD => ((), crate::MigrationStatusResponse),
    LEGACY_HISTORY_LIST_METHOD => ((), crate::LegacyHistoryListResponse),
    LEGACY_HISTORY_CONTINUE_METHOD => (crate::LegacyHistoryContinueParams, crate::LegacyHistoryContinueResponse),
    UPDATE_CHECK_METHOD => (crate::UpdateCheckParams, crate::UpdateStatusResponse),
    UPDATE_STATUS_METHOD => ((), crate::UpdateStatusResponse),
    UPDATE_DOWNLOAD_CREDENTIAL_METHOD => (crate::UpdateReleaseIdParams, crate::UpdateDownloadCredentialResponse),
    UPDATE_DOWNLOADED_METHOD => (crate::UpdateDownloadedParams, crate::UpdateStatusResponse),
    UPDATE_PREPARE_INSTALL_METHOD => ((), crate::UpdatePrepareInstallResponse),
    USAGE_EVENTS_SUBMIT_METHOD => (crate::UsageEventsSubmitParams, crate::UsageEventsSubmitResponse),
);
pub const ARTIFACT_LIST_METHOD: &str = "catalyst/artifact/list";
pub const ARTIFACT_GET_METHOD: &str = "catalyst/artifact/get";
pub const ARTIFACT_DELETE_METHOD: &str = "catalyst/artifact/delete";
pub const ARTIFACT_COPY_METHOD: &str = "catalyst/artifact/copy";
pub const ARTIFACT_CONTENT_METHOD: &str = "catalyst/artifact/content";

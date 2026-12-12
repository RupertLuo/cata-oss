//! Inbound ApiCommandPort implementation: validates authority and dispatches to services and Runtime.

mod account_authority;
mod account_commands;
mod catalog_commands;
mod conversation_commands;
mod errors;
#[path = "evidence_reviews.rs"]
mod evidence_reviews;
mod integration_commands;
mod legacy_workspace;
mod ownership;
mod path_policy;
mod resource_mappings;
#[path = "task_data_sources.rs"]
mod task_data_sources;
mod workspace_commands;

use account_authority::*;
use errors::*;
use ownership::*;
use path_policy::*;
pub use resource_mappings::*;

use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use catalyst_codex_runtime_client::MANAGED_BROWSER_MCP_NAME;
use catalyst_local_api::ExpectedAccountAuthority;
use catalyst_local_api::{
    AccountAuthorityInvariant, AccountAuthoritySource, AccountCommandOutcome, AccountMutationLease,
    AccountMutationLeaseFuture, AccountMutationLeasePort, AccountSnapshot, AccountUserResource,
    ApiCommand, ApiCommandAuthorityValidationFuture, ApiCommandBatchFuture,
    ApiCommandCorrelationFuture, ApiCommandError, ApiCommandFuture, ApiCommandPort,
    ApiCommandResult, ApprovalDecisionResource, ApprovalPolicyResource, ApprovalsReviewerResource,
    ArtifactContentResource, ArtifactExportSourceResource, ArtifactListResource,
    ArtifactProvenanceResource, ArtifactResource, AutoCompactScopeResource,
    AutoCompactSettingsResource, CapabilityPrewarmResource, CredentialDeleteResource,
    CredentialEntryResource, CredentialGroupResource, CredentialListResource,
    CredentialMutationResource, CredentialStatusResource, DesktopBrowserAuthorityPort,
    ElicitationActionResource, ErrorDiagnosticResource, ExternalCapabilityResource,
    FileEntryKindResource, FileEntryResource, FileInvalidationResource, FilePageResource,
    FileRootHostResource, FileRootTargetResource, FileSearchMatchResource, FileSearchResource,
    IntegrationCatalogResource, IntegrationMcpResource, IntegrationPluginResource,
    IntegrationSkillResource, InteractionResponseRequest, LauncherInputFieldResource,
    LauncherInputKindResource, LauncherInputOptionResource, LauncherListResource, LauncherResource,
    McpAuthStatusResource, McpOauthStartResource, McpProjectReferenceResource, McpServerResource,
    McpServerTransportRequest, McpServerTransportResource, McpServerUpsertRequest,
    McpStdioManagementResource, McpStdioRecipeResource, ModelProviderResource, ModelResource,
    PermissionDecisionResource, PermissionGrantScopeResource, PlacementResource,
    PlacementTargetResource, PluginCapabilityRootResource, PluginGrantResource,
    PluginGrantScopeResource, PluginTrustResource, ProjectResource, ProviderCatalogResource,
    QccBrowserOwnerAuthority, SandboxModeResource, SearchServiceResource, SkillReferenceResource,
    TaskArchiveStrategyResource, TaskResource, ThreadDisplayMetadataResource,
    ThreadHistoryPageResource, ThreadHistoryRepresentationResource,
    ThreadListRepresentationResource, ThreadListResource, ThreadMetadataListResource,
    ThreadPluginGrantsResource, ThreadSkillDefaultsResource, ThreadStartRequest,
    ThreadSummaryListResource, ThreadSummaryResource,
};
use catalyst_projections::TurnState;
use catalyst_protocol::{
    AccountAccessState, AccountLoginParams, AccountLoginV2Params,
    AccountPasswordResetCompleteParams, AccountPasswordResetStartParams, AccountRedeemParams,
    AccountRegisterParams, AccountRegisterStartParams, AccountRegisterVerifyParams,
    AccountRoleSnapshot, AccountStatusResponse, ApprovalPolicy, ApprovalsReviewer,
    AutoCompactSettingsSnapshot, AutoCompactTokenLimitScope, CapabilityDelivery,
    CapabilityExposure, CapabilityInvocationPolicy, CapabilityPackageKind, CapabilityPrewarmParams,
    CatalystTurnStartParams, CredentialGroup, CredentialListResponse, CredentialMutationResponse,
    CredentialProviderParams, CredentialStatus, CredentialStoreParams, ExternalCapabilitySnapshot,
    FileEntryKindSnapshot, FileListParams, FuzzyFileSearchMatchType, McpAuthStatus,
    McpHeaderEnvironmentVariable, McpServerConfigRequest, McpServerName,
    McpServerTransportSnapshot, McpStdioRecipe, PlacementMoveParams, PlacementSnapshot,
    PlacementTargetSnapshot, PluginGrantScope, PluginGrantSnapshot, PluginTrust, ProjectOpenParams,
    ProjectRemoveParams, ProjectSnapshot, ProviderListResponse, QuickStartInputKindSnapshot,
    QuickStartSnapshot, SandboxMode, SandboxPolicy, SkillReferenceSnapshot, TaskArchiveParams,
    TaskArchiveStrategy, TaskCreateParams, TaskMoveParams, TaskRenameParams, TaskSnapshot,
    ThreadListParams, ThreadListResponse, ThreadModelUpdateParams, ThreadPluginGrantsSnapshot,
    ThreadPluginGrantsUpdateParams, ThreadReasoningEffortUpdateParams, ThreadSettingsUpdateParams,
    ThreadSkillDefaultsSnapshot, ThreadSkillDefaultsUpdateParams, ThreadStartParams,
};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex as AsyncMutex;

#[cfg(feature = "mock-product-account")]
use crate::StoredProductAccountState;
use crate::account_session_lifecycle::AccountSessionLifecycle;
use crate::{
    AccountAuthorityError, AccountAuthorityStore, AccountOwner, AccountOwnerRegistry,
    AccountOwnerRegistryError, ApprovalDecision, CodexConversationRuntime, ElicitationAnswers,
    ElicitationDecision, ExistingAccountEvidence, InteractionError, InteractionResponse,
    LegacyClaimOutcome, LegacyResource, OwnerScope, PermissionDecision, PermissionGrantScope,
    ResourceOwnership, RuntimeError, RuntimeState, StoredAccountAuthority, UserInputAnswers,
    map_capability_resource, map_interaction_resource, map_thread_resource,
    map_turn_start_resource,
};
use crate::{
    ConversationWorkspaceError, ConversationWorkspaceStore, ManagedFileEntryKind,
    PreparedConversationWorkspace, ThreadWorkspaceRootKind, WorkspaceFileError,
    WorkspaceFileService, canonical_managed_thread_root,
};
use catalyst_ppt_pro::PptProStore;

const RUNTIME_THREAD_OWNER_KIND: &str = "runtime_thread";
const RUNTIME_ARTIFACT_OWNER_KIND: &str = "runtime_artifact";
const RUNTIME_PROJECT_OWNER_KIND: &str = "runtime_project";
const RUNTIME_TASK_OWNER_KIND: &str = "runtime_task";
// TODO(runtime-scoped-credentials): version provider/list and credential list/store/revalidate/delete
// so Workbench supplies an opaque owner namespace (never a raw Product Account ID), Runtime keys
// each provider slot by that scope, and every response echoes the effective scope. Only after both
// projects ship that contract may a missing machine slot be rebound from account A to account B.
const OWNER_REGISTRY_OWNERSHIP_VERSION: u64 = 1;
const OWNER_REGISTRY_LIST_PAGE_SIZE: u32 = 100;

#[derive(Clone)]
pub(crate) struct ActiveOwnerAccess {
    epoch: u64,
    registry: Arc<AccountOwnerRegistry>,
    owner: AccountOwner,
}

impl ActiveOwnerAccess {
    fn scope(&self) -> OwnerScope {
        OwnerScope::account(self.owner.clone())
    }
}

#[derive(Clone)]
pub struct LocalBackendCommandPort {
    pub(crate) runtime: CodexConversationRuntime,
    account: Arc<RwLock<AccountStatusResponse>>,
    authority_epoch: Arc<AtomicU64>,
    authority_degraded: Arc<AtomicBool>,
    account_authority_failure_latched: Arc<AtomicBool>,
    account_transition_in_progress: Arc<AtomicBool>,
    provider_credential_owner_blocked: Arc<AtomicBool>,
    workspace_owner_blocked: Arc<AtomicBool>,
    startup_degraded: bool,
    authority_store: Option<AccountAuthorityStore>,
    pub(crate) authority_transition_gate: Arc<AsyncMutex<()>>,
    owner_registry: Arc<RwLock<Option<Arc<AccountOwnerRegistry>>>>,
    legacy_claim_enabled: Arc<AtomicBool>,
    legacy_workspace_recovered: Arc<RwLock<Option<AccountOwner>>>,
    active_owner: Arc<RwLock<Option<AccountOwner>>>,
    pub(crate) workspace_store: Option<ConversationWorkspaceStore>,
    workspace_files: WorkspaceFileService,
    thread_workspace_migration_gate: Arc<AsyncMutex<()>>,
    ppt_pro_root: Arc<RwLock<Option<PathBuf>>>,
    pub(crate) ppt_pro_store: Arc<RwLock<Option<Arc<PptProStore>>>>,
    account_session_lifecycle: AccountSessionLifecycle,
    pub(crate) telemetry: Option<Arc<dyn crate::TelemetryPort>>,
    #[cfg(feature = "mock-product-account")]
    mock_product_account: bool,
    #[cfg(feature = "mock-product-account")]
    mock_account_snapshot: Arc<RwLock<Option<AccountSnapshot>>>,
    #[cfg(feature = "mock-product-account")]
    mock_last_active_status: Arc<RwLock<Option<AccountStatusResponse>>>,
}

impl LocalBackendCommandPort {
    pub(crate) fn telemetry_identity(&self) -> Option<(String, String, u64)> {
        if self.account_transition_in_progress.load(Ordering::Acquire)
            || self.authority_degraded.load(Ordering::Acquire)
        {
            return None;
        }
        let status = read_lock(&self.account);
        let (user, device) = crate::runtime_adapter::usage_account_identity(&status)?;
        let snapshot = self.map_live_account_resource(&status);
        if snapshot.product_state() != catalyst_local_api::ProductState::Ready {
            return None;
        }
        Some((
            user.clone(),
            crate::usage_outbox::session_binding("telemetry", &user, &device),
            snapshot.account_epoch(),
        ))
    }

    pub(crate) fn with_telemetry(
        mut self,
        telemetry: Option<Arc<dyn crate::TelemetryPort>>,
    ) -> Self {
        self.telemetry = telemetry;
        self
    }

    pub fn new(runtime: CodexConversationRuntime, account: AccountStatusResponse) -> Self {
        Self {
            runtime,
            account: Arc::new(RwLock::new(account)),
            authority_epoch: Arc::new(AtomicU64::new(0)),
            authority_degraded: Arc::new(AtomicBool::new(false)),
            account_authority_failure_latched: Arc::new(AtomicBool::new(false)),
            account_transition_in_progress: Arc::new(AtomicBool::new(false)),
            provider_credential_owner_blocked: Arc::new(AtomicBool::new(false)),
            workspace_owner_blocked: Arc::new(AtomicBool::new(false)),
            startup_degraded: false,
            authority_store: None,
            authority_transition_gate: Arc::new(AsyncMutex::new(())),
            owner_registry: Arc::new(RwLock::new(None)),
            legacy_claim_enabled: Arc::new(AtomicBool::new(false)),
            legacy_workspace_recovered: Arc::new(RwLock::new(None)),
            active_owner: Arc::new(RwLock::new(None)),
            workspace_store: None,
            workspace_files: WorkspaceFileService::default(),
            thread_workspace_migration_gate: Arc::new(AsyncMutex::new(())),
            ppt_pro_root: Arc::new(RwLock::new(None)),
            ppt_pro_store: Arc::new(RwLock::new(None)),
            account_session_lifecycle: AccountSessionLifecycle::default(),
            telemetry: None,
            #[cfg(feature = "mock-product-account")]
            mock_product_account: false,
            #[cfg(feature = "mock-product-account")]
            mock_account_snapshot: Arc::new(RwLock::new(None)),
            #[cfg(feature = "mock-product-account")]
            mock_last_active_status: Arc::new(RwLock::new(None)),
        }
    }

    pub fn new_with_workspace_store(
        runtime: CodexConversationRuntime,
        account: AccountStatusResponse,
        workspace_store: ConversationWorkspaceStore,
    ) -> Self {
        Self {
            runtime,
            account: Arc::new(RwLock::new(account)),
            authority_epoch: Arc::new(AtomicU64::new(0)),
            authority_degraded: Arc::new(AtomicBool::new(false)),
            account_authority_failure_latched: Arc::new(AtomicBool::new(false)),
            account_transition_in_progress: Arc::new(AtomicBool::new(false)),
            provider_credential_owner_blocked: Arc::new(AtomicBool::new(false)),
            workspace_owner_blocked: Arc::new(AtomicBool::new(false)),
            startup_degraded: false,
            authority_store: None,
            authority_transition_gate: Arc::new(AsyncMutex::new(())),
            owner_registry: Arc::new(RwLock::new(None)),
            legacy_claim_enabled: Arc::new(AtomicBool::new(false)),
            legacy_workspace_recovered: Arc::new(RwLock::new(None)),
            active_owner: Arc::new(RwLock::new(None)),
            workspace_store: Some(workspace_store),
            workspace_files: WorkspaceFileService::default(),
            thread_workspace_migration_gate: Arc::new(AsyncMutex::new(())),
            ppt_pro_root: Arc::new(RwLock::new(None)),
            ppt_pro_store: Arc::new(RwLock::new(None)),
            account_session_lifecycle: AccountSessionLifecycle::default(),
            telemetry: None,
            #[cfg(feature = "mock-product-account")]
            mock_product_account: false,
            #[cfg(feature = "mock-product-account")]
            mock_account_snapshot: Arc::new(RwLock::new(None)),
            #[cfg(feature = "mock-product-account")]
            mock_last_active_status: Arc::new(RwLock::new(None)),
        }
    }

    pub fn new_with_ppt_pro(
        runtime: CodexConversationRuntime,
        account: AccountStatusResponse,
        workspace_store: ConversationWorkspaceStore,
        ppt_pro_store: PptProStore,
    ) -> Self {
        Self {
            runtime,
            account: Arc::new(RwLock::new(account)),
            authority_epoch: Arc::new(AtomicU64::new(0)),
            authority_degraded: Arc::new(AtomicBool::new(false)),
            account_authority_failure_latched: Arc::new(AtomicBool::new(false)),
            account_transition_in_progress: Arc::new(AtomicBool::new(false)),
            provider_credential_owner_blocked: Arc::new(AtomicBool::new(false)),
            workspace_owner_blocked: Arc::new(AtomicBool::new(false)),
            startup_degraded: false,
            authority_store: None,
            authority_transition_gate: Arc::new(AsyncMutex::new(())),
            owner_registry: Arc::new(RwLock::new(None)),
            legacy_claim_enabled: Arc::new(AtomicBool::new(false)),
            legacy_workspace_recovered: Arc::new(RwLock::new(None)),
            active_owner: Arc::new(RwLock::new(None)),
            workspace_store: Some(workspace_store),
            workspace_files: WorkspaceFileService::default(),
            thread_workspace_migration_gate: Arc::new(AsyncMutex::new(())),
            ppt_pro_root: Arc::new(RwLock::new(None)),
            ppt_pro_store: Arc::new(RwLock::new(Some(Arc::new(ppt_pro_store)))),
            account_session_lifecycle: AccountSessionLifecycle::default(),
            telemetry: None,
            #[cfg(feature = "mock-product-account")]
            mock_product_account: false,
            #[cfg(feature = "mock-product-account")]
            mock_account_snapshot: Arc::new(RwLock::new(None)),
            #[cfg(feature = "mock-product-account")]
            mock_last_active_status: Arc::new(RwLock::new(None)),
        }
    }

    pub fn with_ppt_pro_root(self, root: PathBuf) -> Self {
        *write_lock(&self.ppt_pro_root) = Some(root);
        self
    }

    pub(crate) fn with_account_session_lifecycle(
        mut self,
        lifecycle: AccountSessionLifecycle,
    ) -> Self {
        self.account_session_lifecycle = lifecycle;
        self
    }

    pub(crate) fn configure_ppt_pro_root(&self, root: PathBuf) {
        *write_lock(&self.ppt_pro_root) = Some(root);
    }

    pub(crate) fn replace_ppt_pro_store(&self, store: Option<Arc<PptProStore>>) {
        *write_lock(&self.ppt_pro_store) = store;
    }

    pub(crate) async fn execute_linked_ppt_turn(
        &self,
        command: ApiCommand,
        expected: ExpectedAccountAuthority,
        store: Arc<PptProStore>,
        origin: &str,
        request_id: &str,
    ) -> Result<ApiCommandResult, ApiCommandError> {
        let _guard = self.lock_expected_account_authority(&expected).await?;
        let job = store
            .conversation_job(origin, request_id)
            .map_err(|_| invalid_request("Presentation job unavailable."))?
            .ok_or_else(|| invalid_request("Presentation job unavailable."))?;
        if store
            .conversation_job_cancelled(origin, request_id)
            .map_err(|_| invalid_request("Presentation cancellation state unavailable."))?
            || store
                .conversation_turn_cancelled(origin, &job.origin_turn_id)
                .map_err(|_| invalid_request("Presentation cancellation state unavailable."))?
        {
            return Err(ApiCommandError::stable(
                409,
                "ppt_pro_cancelled",
                "The originating turn was stopped; the presentation turn was not started.",
                None,
            ));
        }
        Box::pin(self.execute_command(command, Some(expected), true)).await
    }

    pub fn runtime(&self) -> &CodexConversationRuntime {
        &self.runtime
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(crate) async fn lock_expected_account_authority(
        &self,
        expected: &ExpectedAccountAuthority,
    ) -> Result<tokio::sync::OwnedMutexGuard<()>, ApiCommandError> {
        let guard = Arc::clone(&self.authority_transition_gate)
            .lock_owned()
            .await;
        self.ensure_expected_account_authority(expected)?;
        Ok(guard)
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    async fn execute_command(
        &self,
        command: ApiCommand,
        expected_authority: Option<ExpectedAccountAuthority>,
        authority_gate_held: bool,
    ) -> Result<ApiCommandResult, ApiCommandError> {
        #[cfg(feature = "mock-product-account")]
        if self.mock_product_account {
            match &command {
                ApiCommand::AccountStatus => {
                    let snapshot = read_lock(&self.mock_account_snapshot)
                        .clone()
                        .ok_or_else(mock_product_account_control_failed)?;
                    return Ok(ApiCommandResult::AccountCommand(
                        AccountCommandOutcome::new(snapshot, 0),
                    ));
                }
                ApiCommand::AccountUsageRead
                | ApiCommand::AccountLogin(_)
                | ApiCommand::AccountRegister(_)
                | ApiCommand::AccountRedeem(_)
                | ApiCommand::AccountRegisterStart(_)
                | ApiCommand::AccountRegisterVerify(_)
                | ApiCommand::AccountPasswordResetStart(_)
                | ApiCommand::AccountPasswordResetComplete(_)
                | ApiCommand::AccountLoginV2(_)
                | ApiCommand::AccountLogout => return Err(mock_remote_capability_disabled()),
                _ if mock_remote_command(&command) => return Err(mock_remote_capability_disabled()),
                _ => {}
            }
        }
        let business_authority = match expected_authority.as_ref() {
            Some(_) if authority_gate_held => None,
            Some(expected) => Some(self.lock_expected_account_authority(expected).await?),
            None => None,
        };

        // Product telemetry is explicitly best-effort. It must remain usable
        // while account/remote authority is degraded and must never turn a
        // dropped or invalid event into a product-operation failure.
        if let ApiCommand::TelemetryRecord(request) = &command {
            if let Some(telemetry) = &self.telemetry {
                let telemetry = Arc::clone(telemetry);
                let event = crate::telemetry::ProductTelemetryEvent {
                    event_id: request.event_id.clone(),
                    module: request.module.clone(),
                    action: request.action.clone(),
                    occurred_at: request.occurred_at.clone(),
                    success: request.success,
                    duration_ms: request.duration_ms,
                    error_code: request.error_code.clone(),
                };
                // Drop unknown module/action or oversize events before they pollute
                // the SQLite outbox; the Local API must stay best-effort and silent.
                if crate::telemetry::validate_event(&event) {
                    tokio::spawn(async move { telemetry.record(event).await });
                }
            }
            return Ok(ApiCommandResult::NoContent);
        }
        if self
            .provider_credential_owner_blocked
            .load(Ordering::Acquire)
            && !degraded_authority_recovery_command(&command)
        {
            return Err(provider_credential_owner_unavailable());
        }
        if self.workspace_owner_blocked.load(Ordering::Acquire)
            && !degraded_authority_recovery_command(&command)
        {
            return Err(workspace_owner_unavailable());
        }
        if self.business_authority_is_blocked()
            && !degraded_authority_recovery_command(&command)
            && !degraded_authority_read_command(&command)
        {
            return Err(product_account_authority_unavailable());
        }
        let owner_guard_enabled = read_lock(&self.owner_registry).is_some();
        let _business_authority = match business_authority {
            Some(guard) => Some(guard),
            None if !authority_gate_held
                && !degraded_authority_recovery_command(&command)
                && !degraded_authority_read_command(&command)
                && owner_guard_enabled =>
            {
                Some(
                    Arc::clone(&self.authority_transition_gate)
                        .lock_owned()
                        .await,
                )
            }
            None => None,
        };
        let account_authority_gate_held = authority_gate_held || _business_authority.is_some();
        match command {
            ApiCommand::TelemetryRecord(_) => Ok(ApiCommandResult::NoContent),
            command @ (ApiCommand::AccountStatus
            | ApiCommand::AccountUsageRead
            | ApiCommand::AccountLogin(_)
            | ApiCommand::AccountRegister(_)
            | ApiCommand::AccountRedeem(_)
            | ApiCommand::AccountRegisterStart(_)
            | ApiCommand::AccountRegisterVerify(_)
            | ApiCommand::AccountPasswordResetStart(_)
            | ApiCommand::AccountPasswordResetComplete(_)
            | ApiCommand::AccountLoginV2(_)
            | ApiCommand::AccountLogout
            | ApiCommand::ProviderList
            | ApiCommand::CredentialList
            | ApiCommand::CredentialStore { .. }
            | ApiCommand::CredentialRevalidate { .. }
            | ApiCommand::CredentialDelete { .. }) => {
                self.execute_account_command(command, account_authority_gate_held)
                    .await
            }
            command @ (ApiCommand::CapabilityCatalog
            | ApiCommand::LauncherCatalog
            | ApiCommand::ArtifactCatalog
            | ApiCommand::ArtifactContent { .. }
            | ApiCommand::ArtifactExportSource { .. }
            | ApiCommand::EvidenceReview { .. }
            | ApiCommand::CapabilityPrewarm(_)) => self.execute_catalog_command(command).await,
            command @ (ApiCommand::IntegrationCatalog
            | ApiCommand::IntegrationMcp
            | ApiCommand::McpServerUpsert { .. }
            | ApiCommand::McpServerRemove { .. }
            | ApiCommand::McpOauthStart { .. }
            | ApiCommand::McpReload
            | ApiCommand::PluginInstall { .. }
            | ApiCommand::PluginUninstall { .. }
            | ApiCommand::SkillEnabled { .. }
            | ApiCommand::ThreadSkillDefaultsRead { .. }
            | ApiCommand::ThreadSkillDefaultsUpdate { .. }
            | ApiCommand::ThreadPluginGrantsRead { .. }
            | ApiCommand::ThreadPluginGrantsUpdate { .. }) => {
                self.execute_integration_command(command).await
            }
            command @ (ApiCommand::AutoCompactSettingsRead
            | ApiCommand::AutoCompactSettingsWrite(_)
            | ApiCommand::ThreadList { .. }
            | ApiCommand::ThreadSummaryList { .. }
            | ApiCommand::ThreadStart(_)
            | ApiCommand::ThreadRead { .. }
            | ApiCommand::ThreadHistoryRead { .. }
            | ApiCommand::ThreadResume { .. }
            | ApiCommand::ThreadDelete { .. }
            | ApiCommand::ThreadCompact { .. }
            | ApiCommand::ThreadName { .. }
            | ApiCommand::ThreadModel { .. }
            | ApiCommand::ThreadReasoningEffort { .. }
            | ApiCommand::ThreadPin { .. }
            | ApiCommand::ThreadArchive { .. }
            | ApiCommand::ThreadUnarchive { .. }
            | ApiCommand::ThreadFork { .. }
            | ApiCommand::ThreadRollback { .. }
            | ApiCommand::TaskDataSources { .. }
            | ApiCommand::ThreadMetadataList(_)
            | ApiCommand::TurnStart { .. }
            | ApiCommand::TurnSteer { .. }
            | ApiCommand::TurnInterrupt { .. }
            | ApiCommand::InteractionList
            | ApiCommand::InteractionRespond { .. }) => {
                self.execute_conversation_command(command).await
            }
            command @ (ApiCommand::ProjectList
            | ApiCommand::ProjectOpen { .. }
            | ApiCommand::ProjectRemove { .. }
            | ApiCommand::TaskList { .. }
            | ApiCommand::TaskCreate { .. }
            | ApiCommand::TaskRename { .. }
            | ApiCommand::TaskMove { .. }
            | ApiCommand::TaskArchive { .. }
            | ApiCommand::PlacementRead { .. }
            | ApiCommand::PlacementMove { .. }
            | ApiCommand::ProjectFileList { .. }
            | ApiCommand::FileRootList { .. }
            | ApiCommand::ProjectFileInvalidations { .. }
            | ApiCommand::FileRootInvalidations { .. }
            | ApiCommand::ProjectFileSearch { .. }
            | ApiCommand::FileRootSearch { .. }
            | ApiCommand::ResolveFileRootHost { .. }) => {
                self.execute_workspace_command(command).await
            }
        }
    }
}

impl ApiCommandPort for LocalBackendCommandPort {
    fn supports_completed_artifact_capture(&self) -> bool {
        self.runtime.supports_completed_artifact_capture()
    }
    fn supports_inline_evidence_links(&self) -> bool {
        self.runtime.supports_inline_evidence_links()
    }
    fn supports_calculation_evidence(&self) -> bool {
        self.runtime.supports_calculation_evidence()
    }
    fn authorize_thread_read(
        &self,
        thread_id: String,
        expected: ExpectedAccountAuthority,
    ) -> catalyst_local_api::ApiCommandAuthorityValidationFuture<'_> {
        Box::pin(async move {
            let Ok(_guard) = self.lock_expected_account_authority(&expected).await else {
                return false;
            };
            matches!(self.require_read_owned_thread(&thread_id), Ok(Some(_)))
        })
    }

    fn execute(&self, command: ApiCommand) -> ApiCommandFuture<'_> {
        Box::pin(self.execute_command(command, None, false))
    }

    fn validate_account_authority_invariant(
        &self,
        expected: AccountAuthorityInvariant,
    ) -> ApiCommandAuthorityValidationFuture<'_> {
        Box::pin(async move {
            let _authority = Arc::clone(&self.authority_transition_gate)
                .lock_owned()
                .await;
            if self.runtime.state() != RuntimeState::Ready
                || self
                    .account_authority_failure_latched
                    .load(Ordering::Acquire)
            {
                return false;
            }
            AccountAuthorityInvariant::from_account(
                &self.map_live_account_resource(&read_lock(&self.account)),
            ) == expected
        })
    }

    fn execute_for_account_authority(
        &self,
        command: ApiCommand,
        expected: ExpectedAccountAuthority,
    ) -> ApiCommandFuture<'_> {
        Box::pin(self.execute_command(command, Some(expected), false))
    }

    fn runtime_correlation_id_for_account_authority(
        &self,
        external_client_request_id: String,
        expected: ExpectedAccountAuthority,
    ) -> ApiCommandCorrelationFuture<'_> {
        Box::pin(async move {
            let _authority = self.lock_expected_account_authority(&expected).await?;
            let access = self.require_owner_access()?;
            let Some(access) = access else {
                return Ok(external_client_request_id);
            };
            if access.epoch != expected.account_epoch()
                || access.owner.account_id() != expected.account_id()
            {
                return Err(account_changed());
            }
            Ok(scoped_mutation_id(&access, &external_client_request_id))
        })
    }

    fn execute_batch_for_account_authority(
        &self,
        commands: Vec<ApiCommand>,
        expected: ExpectedAccountAuthority,
    ) -> ApiCommandBatchFuture<'_> {
        Box::pin(async move {
            let _authority = self.lock_expected_account_authority(&expected).await?;
            let mut results = Vec::with_capacity(commands.len());
            for command in commands {
                results.push(self.execute_command(command, None, true).await?);
            }
            Ok(results)
        })
    }
}

impl AccountMutationLeasePort for LocalBackendCommandPort {
    fn acquire_account_mutation_lease(
        &self,
        expected: ExpectedAccountAuthority,
    ) -> AccountMutationLeaseFuture<'_> {
        Box::pin(async move {
            self.lock_expected_account_authority(&expected)
                .await
                .ok()
                .map(|guard| Box::new(guard) as Box<dyn AccountMutationLease>)
        })
    }
}

#[allow(
    clippy::result_large_err,
    reason = "the Local API contract mandates an owned ApiCommandError"
)]
impl DesktopBrowserAuthorityPort for LocalBackendCommandPort {
    fn qcc_browser_authority(&self) -> Result<QccBrowserOwnerAuthority, ApiCommandError> {
        let access = self
            .require_owner_access()?
            .ok_or_else(product_account_authority_unavailable)?;
        self.capture_qcc_browser_owner_authority(access.owner.account_id(), access.epoch)
    }
}

fn read_lock<T>(lock: &RwLock<T>) -> RwLockReadGuard<'_, T> {
    lock.read().unwrap_or_else(|error| error.into_inner())
}

fn write_lock<T>(lock: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    lock.write().unwrap_or_else(|error| error.into_inner())
}

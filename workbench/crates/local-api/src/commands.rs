use std::fmt;

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::{AccountAuthoritySource, AccountSnapshot, ErrorDiagnosticResource, ProductState};
use sha2::{Digest, Sha256};

mod account;
mod capabilities;
mod catalog;
mod conversation;
mod data_sources;
mod evidence_reviews;
mod files;
mod interactions;
mod port;
mod providers;
mod workspace;

pub use account::*;
pub use capabilities::*;
pub use catalog::*;
pub use conversation::*;
pub use data_sources::*;
pub use evidence_reviews::*;
pub use files::*;
pub use interactions::*;
pub use port::*;
pub use providers::*;
pub use workspace::*;

/// Best-effort product usage event forwarded to the Local Backend.
///
/// This is intentionally an opaque, bounded payload. The backend applies the
/// authoritative catalog and privacy validation before persisting it.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TelemetryRecordRequest {
    pub event_id: String,
    pub module: String,
    pub action: String,
    pub occurred_at: String,
    #[serde(default)]
    pub success: Option<bool>,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub error_code: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AutoCompactScopeResource {
    #[default]
    Total,
    BodyAfterPrefix,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AutoCompactSettingsRequest {
    pub enabled: bool,
    #[serde(default)]
    pub threshold_tokens: Option<i64>,
    #[serde(default)]
    pub scope: AutoCompactScopeResource,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoCompactSettingsResource {
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub threshold_tokens: Option<i64>,
    pub scope: AutoCompactScopeResource,
}

impl From<AutoCompactSettingsRequest> for AutoCompactSettingsResource {
    fn from(value: AutoCompactSettingsRequest) -> Self {
        Self {
            enabled: value.enabled,
            threshold_tokens: value.threshold_tokens,
            scope: value.scope,
        }
    }
}

pub enum ApiCommand {
    TelemetryRecord(TelemetryRecordRequest),
    AccountStatus,
    AccountUsageRead,
    AccountLogin(AccountLoginRequest),
    AccountRegister(AccountRegisterRequest),
    AccountRedeem(AccountRedeemRequest),
    AccountRegisterStart(AccountRegisterStartRequest),
    AccountRegisterVerify(AccountRegisterVerifyRequest),
    AccountPasswordResetStart(AccountPasswordResetStartRequest),
    AccountPasswordResetComplete(AccountPasswordResetCompleteRequest),
    AccountLoginV2(AccountLoginV2Request),
    AccountLogout,
    ProviderList,
    CredentialList,
    CredentialStore {
        provider_id: String,
        request: CredentialStoreRequest,
    },
    CredentialRevalidate {
        provider_id: String,
    },
    CredentialDelete {
        provider_id: String,
    },
    CapabilityCatalog,
    LauncherCatalog,
    ArtifactCatalog,
    ArtifactContent {
        artifact_id: String,
    },
    ArtifactExportSource {
        artifact_id: String,
    },
    EvidenceReview {
        thread_id: String,
        artifact_id: String,
        digest: String,
        operation: EvidenceReviewOperation,
    },
    CapabilityPrewarm(CapabilityPrewarmRequest),
    IntegrationCatalog,
    IntegrationMcp,
    McpServerUpsert {
        name: String,
        request: McpServerUpsertRequest,
    },
    McpServerRemove {
        name: String,
    },
    McpOauthStart {
        name: String,
    },
    McpReload,
    PluginInstall {
        plugin_id: String,
    },
    PluginUninstall {
        plugin_id: String,
    },
    SkillEnabled {
        name: String,
        request: SkillEnabledRequest,
    },
    ThreadSkillDefaultsRead {
        thread_id: String,
    },
    ThreadSkillDefaultsUpdate {
        thread_id: String,
        request: ThreadSkillDefaultsUpdateRequest,
    },
    ThreadPluginGrantsRead {
        thread_id: String,
    },
    ThreadPluginGrantsUpdate {
        thread_id: String,
        request: ThreadPluginGrantsUpdateRequest,
    },
    AutoCompactSettingsRead,
    AutoCompactSettingsWrite(AutoCompactSettingsRequest),
    ThreadList {
        cursor: Option<String>,
        limit: Option<u32>,
        archived: Option<bool>,
    },
    ThreadSummaryList {
        cursor: Option<String>,
        limit: Option<u32>,
        archived: Option<bool>,
    },
    ThreadStart(ThreadStartRequest),
    ThreadRead {
        thread_id: String,
    },
    ThreadHistoryRead {
        thread_id: String,
        cursor: Option<String>,
        limit: u32,
    },
    ThreadResume {
        thread_id: String,
    },
    ThreadDelete {
        thread_id: String,
    },
    ThreadCompact {
        thread_id: String,
    },
    ThreadName {
        thread_id: String,
        request: ThreadNameRequest,
    },
    ThreadModel {
        thread_id: String,
        request: ThreadModelRequest,
    },
    ThreadReasoningEffort {
        thread_id: String,
        request: ThreadReasoningEffortRequest,
    },
    ThreadPin {
        thread_id: String,
        request: ThreadPinRequest,
    },
    ThreadArchive {
        thread_id: String,
    },
    ThreadUnarchive {
        thread_id: String,
    },
    ThreadFork {
        thread_id: String,
        request: ThreadForkRequest,
    },
    ThreadRollback {
        thread_id: String,
        request: ThreadRollbackRequest,
    },
    TaskDataSources {
        thread_id: String,
        operation: TaskDataSourceOperation,
    },
    ThreadMetadataList(ThreadMetadataListRequest),
    TurnStart {
        client_request_id: String,
        thread_id: String,
        request: TurnStartRequest,
    },
    TurnSteer {
        client_request_id: String,
        thread_id: String,
        turn_id: String,
        request: TurnSteerRequest,
    },
    TurnInterrupt {
        thread_id: String,
        turn_id: String,
    },
    InteractionList,
    InteractionRespond {
        interaction_id: String,
        response: InteractionResponseRequest,
    },
    ProjectList,
    ProjectOpen {
        client_request_id: String,
        intent_fingerprint: String,
        request: ProjectOpenRequest,
    },
    ProjectRemove {
        client_request_id: String,
        intent_fingerprint: String,
        project_id: String,
    },
    TaskList {
        project_id: String,
    },
    TaskCreate {
        client_request_id: String,
        intent_fingerprint: String,
        project_id: String,
        request: TaskCreateRequest,
    },
    TaskRename {
        task_id: String,
        request: TaskRenameRequest,
    },
    TaskMove {
        task_id: String,
        request: TaskMoveRequest,
    },
    TaskArchive {
        task_id: String,
        request: TaskArchiveRequest,
    },
    PlacementRead {
        thread_id: String,
    },
    PlacementMove {
        client_request_id: String,
        thread_id: String,
        request: PlacementMoveRequest,
    },
    ProjectFileList {
        project_id: String,
        directory: String,
        offset: usize,
        limit: usize,
    },
    ProjectFileInvalidations {
        project_id: String,
    },
    ProjectFileSearch {
        project_id: String,
        query: String,
        limit: usize,
    },
    FileRootList {
        target: FileRootTargetResource,
        directory: String,
        offset: usize,
        limit: usize,
    },
    FileRootInvalidations {
        target: FileRootTargetResource,
    },
    FileRootSearch {
        target: FileRootTargetResource,
        query: String,
        limit: usize,
    },
    ResolveFileRootHost {
        target: FileRootTargetResource,
    },
}

impl fmt::Debug for ApiCommand {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TelemetryRecord(_) => formatter.write_str("TelemetryRecord([REDACTED])"),
            Self::AccountStatus => formatter.write_str("AccountStatus"),
            Self::AccountUsageRead => formatter.write_str("AccountUsageRead"),
            Self::AccountLogin(request) => formatter
                .debug_tuple("AccountLogin")
                .field(request)
                .finish(),
            Self::AccountRegister(request) => formatter
                .debug_tuple("AccountRegister")
                .field(request)
                .finish(),
            Self::AccountRedeem(request) => formatter
                .debug_tuple("AccountRedeem")
                .field(request)
                .finish(),
            Self::AccountRegisterStart(request) => formatter
                .debug_tuple("AccountRegisterStart")
                .field(request)
                .finish(),
            Self::AccountRegisterVerify(request) => formatter
                .debug_tuple("AccountRegisterVerify")
                .field(request)
                .finish(),
            Self::AccountPasswordResetStart(request) => formatter
                .debug_tuple("AccountPasswordResetStart")
                .field(request)
                .finish(),
            Self::AccountPasswordResetComplete(request) => formatter
                .debug_tuple("AccountPasswordResetComplete")
                .field(request)
                .finish(),
            Self::AccountLoginV2(request) => formatter
                .debug_tuple("AccountLoginV2")
                .field(request)
                .finish(),
            Self::AccountLogout => formatter.write_str("AccountLogout"),
            Self::ProviderList => formatter.write_str("ProviderList"),
            Self::CredentialList => formatter.write_str("CredentialList"),
            Self::CredentialStore { provider_id, .. } => formatter
                .debug_struct("CredentialStore")
                .field("provider_id", provider_id)
                .field("value", &"[REDACTED]")
                .finish(),
            Self::CredentialRevalidate { provider_id } => formatter
                .debug_tuple("CredentialRevalidate")
                .field(provider_id)
                .finish(),
            Self::CredentialDelete { provider_id } => formatter
                .debug_tuple("CredentialDelete")
                .field(provider_id)
                .finish(),
            Self::CapabilityCatalog => formatter.write_str("CapabilityCatalog"),
            Self::LauncherCatalog => formatter.write_str("LauncherCatalog"),
            Self::ArtifactCatalog => formatter.write_str("ArtifactCatalog"),
            Self::ArtifactContent { artifact_id } => formatter
                .debug_tuple("ArtifactContent")
                .field(artifact_id)
                .finish(),
            Self::ArtifactExportSource { artifact_id } => formatter
                .debug_tuple("ArtifactExportSource")
                .field(artifact_id)
                .finish(),
            Self::CapabilityPrewarm(request) => formatter
                .debug_struct("CapabilityPrewarm")
                .field("release_count", &request.releases.len())
                .finish(),
            Self::IntegrationCatalog => formatter.write_str("IntegrationCatalog"),
            Self::IntegrationMcp => formatter.write_str("IntegrationMcp"),
            Self::McpServerUpsert { name, .. } => formatter
                .debug_tuple("McpServerUpsert")
                .field(name)
                .finish(),
            Self::McpServerRemove { name } => formatter
                .debug_tuple("McpServerRemove")
                .field(name)
                .finish(),
            Self::McpOauthStart { name } => {
                formatter.debug_tuple("McpOauthStart").field(name).finish()
            }
            Self::McpReload => formatter.write_str("McpReload"),
            Self::PluginInstall { plugin_id } => formatter
                .debug_tuple("PluginInstall")
                .field(plugin_id)
                .finish(),
            Self::PluginUninstall { plugin_id } => formatter
                .debug_tuple("PluginUninstall")
                .field(plugin_id)
                .finish(),
            Self::SkillEnabled { name, request } => formatter
                .debug_struct("SkillEnabled")
                .field("name", name)
                .field("enabled", &request.enabled)
                .finish(),
            Self::ThreadSkillDefaultsRead { thread_id } => formatter
                .debug_tuple("ThreadSkillDefaultsRead")
                .field(thread_id)
                .finish(),
            Self::ThreadSkillDefaultsUpdate { thread_id, request } => formatter
                .debug_struct("ThreadSkillDefaultsUpdate")
                .field("thread_id", thread_id)
                .field("expected_revision", &request.expected_revision)
                .finish(),
            Self::ThreadPluginGrantsRead { thread_id } => formatter
                .debug_tuple("ThreadPluginGrantsRead")
                .field(thread_id)
                .finish(),
            Self::ThreadPluginGrantsUpdate { thread_id, request } => formatter
                .debug_struct("ThreadPluginGrantsUpdate")
                .field("thread_id", thread_id)
                .field("expected_revision", &request.expected_revision)
                .finish(),
            Self::AutoCompactSettingsRead => formatter.write_str("AutoCompactSettingsRead"),
            Self::AutoCompactSettingsWrite(request) => formatter
                .debug_tuple("AutoCompactSettingsWrite")
                .field(request)
                .finish(),
            Self::ThreadList {
                cursor,
                limit,
                archived,
            } => formatter
                .debug_struct("ThreadList")
                .field("cursor", cursor)
                .field("limit", limit)
                .field("archived", archived)
                .finish(),
            Self::ThreadSummaryList {
                cursor,
                limit,
                archived,
            } => formatter
                .debug_struct("ThreadSummaryList")
                .field("cursor", cursor)
                .field("limit", limit)
                .field("archived", archived)
                .finish(),
            Self::ThreadStart(request) => {
                formatter.debug_tuple("ThreadStart").field(request).finish()
            }
            Self::ThreadRead { thread_id } => formatter
                .debug_tuple("ThreadRead")
                .field(thread_id)
                .finish(),
            Self::ThreadHistoryRead {
                thread_id,
                cursor,
                limit,
            } => formatter
                .debug_struct("ThreadHistoryRead")
                .field("thread_id", thread_id)
                .field("has_cursor", &cursor.is_some())
                .field("limit", limit)
                .finish(),
            Self::ThreadResume { thread_id } => formatter
                .debug_tuple("ThreadResume")
                .field(thread_id)
                .finish(),
            Self::ThreadDelete { thread_id } => formatter
                .debug_tuple("ThreadDelete")
                .field(thread_id)
                .finish(),
            Self::ThreadCompact { thread_id } => formatter
                .debug_tuple("ThreadCompact")
                .field(thread_id)
                .finish(),
            Self::ThreadName { thread_id, .. } => formatter
                .debug_tuple("ThreadName")
                .field(thread_id)
                .finish(),
            Self::ThreadModel { thread_id, request } => formatter
                .debug_struct("ThreadModel")
                .field("thread_id", thread_id)
                .field("model", &request.model)
                .finish(),
            Self::ThreadReasoningEffort { thread_id, request } => formatter
                .debug_struct("ThreadReasoningEffort")
                .field("thread_id", thread_id)
                .field("reasoning_effort", &request.reasoning_effort)
                .finish(),
            Self::ThreadPin { thread_id, request } => formatter
                .debug_struct("ThreadPin")
                .field("thread_id", thread_id)
                .field("pinned", &request.pinned)
                .finish(),
            Self::ThreadArchive { thread_id } => formatter
                .debug_tuple("ThreadArchive")
                .field(thread_id)
                .finish(),
            Self::ThreadUnarchive { thread_id } => formatter
                .debug_tuple("ThreadUnarchive")
                .field(thread_id)
                .finish(),
            Self::ThreadFork { thread_id, request } => formatter
                .debug_struct("ThreadFork")
                .field("thread_id", thread_id)
                .field("last_turn_id", &request.last_turn_id)
                .finish(),
            Self::ThreadRollback { thread_id, request } => formatter
                .debug_struct("ThreadRollback")
                .field("thread_id", thread_id)
                .field("num_turns", &request.num_turns)
                .finish(),
            Self::EvidenceReview {
                thread_id,
                artifact_id,
                ..
            } => formatter
                .debug_struct("EvidenceReview")
                .field("thread_id", thread_id)
                .field("artifact_id", artifact_id)
                .finish(),
            Self::TaskDataSources { thread_id, .. } => formatter
                .debug_tuple("TaskDataSources")
                .field(thread_id)
                .finish(),
            Self::ThreadMetadataList(request) => formatter
                .debug_struct("ThreadMetadataList")
                .field("thread_count", &request.thread_ids.len())
                .finish(),
            Self::TurnStart {
                client_request_id,
                thread_id,
                request,
            } => formatter
                .debug_struct("TurnStart")
                .field("client_request_id", client_request_id)
                .field("thread_id", thread_id)
                .field("request", request)
                .finish(),
            Self::TurnSteer {
                client_request_id,
                thread_id,
                turn_id,
                request,
            } => formatter
                .debug_struct("TurnSteer")
                .field("client_request_id", client_request_id)
                .field("thread_id", thread_id)
                .field("turn_id", turn_id)
                .field("request", request)
                .finish(),
            Self::TurnInterrupt { thread_id, turn_id } => formatter
                .debug_struct("TurnInterrupt")
                .field("thread_id", thread_id)
                .field("turn_id", turn_id)
                .finish(),
            Self::InteractionList => formatter.write_str("InteractionList"),
            Self::InteractionRespond {
                interaction_id,
                response,
            } => formatter
                .debug_struct("InteractionRespond")
                .field("interaction_id", interaction_id)
                .field("response", &interaction_response_debug(response))
                .finish(),
            Self::ProjectList => formatter.write_str("ProjectList"),
            Self::ProjectOpen {
                client_request_id,
                request,
                ..
            } => formatter
                .debug_struct("ProjectOpen")
                .field("client_request_id", client_request_id)
                .field("project_id", &request.id)
                .finish(),
            Self::ProjectRemove {
                client_request_id,
                project_id,
                ..
            } => formatter
                .debug_struct("ProjectRemove")
                .field("client_request_id", client_request_id)
                .field("project_id", project_id)
                .finish(),
            Self::TaskList { project_id } => {
                formatter.debug_tuple("TaskList").field(project_id).finish()
            }
            Self::TaskCreate {
                client_request_id,
                project_id,
                request,
                ..
            } => formatter
                .debug_struct("TaskCreate")
                .field("client_request_id", client_request_id)
                .field("project_id", project_id)
                .field("task_id", &request.id)
                .finish(),
            Self::TaskRename { task_id, .. } => {
                formatter.debug_tuple("TaskRename").field(task_id).finish()
            }
            Self::TaskMove { task_id, .. } => {
                formatter.debug_tuple("TaskMove").field(task_id).finish()
            }
            Self::TaskArchive { task_id, .. } => {
                formatter.debug_tuple("TaskArchive").field(task_id).finish()
            }
            Self::PlacementRead { thread_id } => formatter
                .debug_tuple("PlacementRead")
                .field(thread_id)
                .finish(),
            Self::PlacementMove {
                client_request_id,
                thread_id,
                request,
            } => formatter
                .debug_struct("PlacementMove")
                .field("client_request_id", client_request_id)
                .field("thread_id", thread_id)
                .field("expected_revision", &request.expected_revision)
                .finish(),
            Self::ProjectFileList {
                project_id,
                directory,
                offset,
                limit,
            } => formatter
                .debug_struct("ProjectFileList")
                .field("project_id", project_id)
                .field("directory", directory)
                .field("offset", offset)
                .field("limit", limit)
                .finish(),
            Self::ProjectFileInvalidations { project_id } => formatter
                .debug_tuple("ProjectFileInvalidations")
                .field(project_id)
                .finish(),
            Self::ProjectFileSearch {
                project_id,
                query,
                limit,
            } => formatter
                .debug_struct("ProjectFileSearch")
                .field("project_id", project_id)
                .field("query_bytes", &query.len())
                .field("limit", limit)
                .finish(),
            Self::FileRootList {
                target,
                directory,
                offset,
                limit,
            } => formatter
                .debug_struct("FileRootList")
                .field("target", target)
                .field("directory", directory)
                .field("offset", offset)
                .field("limit", limit)
                .finish(),
            Self::FileRootInvalidations { target } => formatter
                .debug_tuple("FileRootInvalidations")
                .field(target)
                .finish(),
            Self::FileRootSearch {
                target,
                query,
                limit,
            } => formatter
                .debug_struct("FileRootSearch")
                .field("target", target)
                .field("query_bytes", &query.len())
                .field("limit", limit)
                .finish(),
            Self::ResolveFileRootHost { target } => formatter
                .debug_tuple("ResolveFileRootHost")
                .field(target)
                .finish(),
        }
    }
}

fn interaction_response_debug(response: &InteractionResponseRequest) -> &'static str {
    match response {
        InteractionResponseRequest::Approval { .. } => "approval",
        InteractionResponseRequest::UserInput { .. } => "userInput([REDACTED])",
        InteractionResponseRequest::Permission { .. } => "permission",
        InteractionResponseRequest::Elicitation { .. } => "elicitation([REDACTED])",
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum ApiCommandResult {
    AccountCommand(AccountCommandOutcome),
    AccountNoContent(AccountAuthorityInvariant),
    AccountUsage(AccountUsageResource),
    Providers(ProviderCatalogResource),
    Credentials(CredentialListResource),
    CredentialMutation(CredentialMutationResource),
    CredentialDeleted(CredentialDeleteResource),
    Capabilities(Vec<CapabilityResource>),
    Launchers(LauncherListResource),
    Artifacts(ArtifactListResource),
    ArtifactContent(ArtifactContentResource),
    ArtifactExportSource(ArtifactExportSourceResource),
    EvidenceReview(EvidenceReviewResource),
    CapabilityPrewarm(CapabilityPrewarmResource),
    IntegrationCatalog(IntegrationCatalogResource),
    IntegrationMcp(IntegrationMcpResource),
    McpOauthStart(McpOauthStartResource),
    ThreadSkillDefaults(ThreadSkillDefaultsResource),
    ThreadPluginGrants(ThreadPluginGrantsResource),
    AutoCompactSettings(AutoCompactSettingsResource),
    Threads(ThreadListResource),
    ThreadSummaries(ThreadSummaryListResource),
    ThreadMetadata(ThreadDisplayMetadataResource),
    TaskDataSources(TaskDataSourceResource),
    ThreadMetadataList(ThreadMetadataListResource),
    Thread(ThreadResource),
    ThreadHistory(ThreadHistoryPageResource),
    Turn(TurnStartResource),
    Interactions(Vec<PendingInteractionResource>),
    Projects(Vec<ProjectResource>),
    Project(ProjectResource),
    Tasks(Vec<TaskResource>),
    Task(TaskResource),
    Placement(PlacementResource),
    FilePage(FilePageResource),
    FileInvalidations(FileInvalidationResource),
    FileSearch(FileSearchResource),
    FileRootHost(FileRootHostResource),
    ThreadCompacted { thread_id: String },
    MutationAppliedRefreshRequired,
    MutationAppliedStateConflict,
    NoContent,
    Empty,
}

/// Opaque, non-serialized proof of the Product Account authority observed by Core.
#[doc(hidden)]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountAuthorityInvariant {
    account_id_hash: Option<[u8; 32]>,
    account_epoch: u64,
    authority_source: AccountAuthoritySource,
    product_state: ProductState,
}

impl AccountAuthorityInvariant {
    #[doc(hidden)]
    pub fn from_account(account: &AccountSnapshot) -> Self {
        let account_id_hash = account.account_id().map(|account_id| {
            let mut hasher = Sha256::new();
            hasher.update(b"catalyst.account-authority-invariant.v1");
            hasher.update(
                u64::try_from(account_id.len())
                    .unwrap_or(u64::MAX)
                    .to_be_bytes(),
            );
            hasher.update(account_id.as_bytes());
            hasher.finalize().into()
        });
        Self {
            account_id_hash,
            account_epoch: account.account_epoch(),
            authority_source: account.authority_source(),
            product_state: account.product_state(),
        }
    }

    pub(crate) fn matches(&self, account: &AccountSnapshot) -> bool {
        *self == Self::from_account(account)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct AccountCommandOutcome {
    account: crate::AccountSnapshot,
    claimed_thread_count: usize,
}

impl AccountCommandOutcome {
    pub fn new(account: crate::AccountSnapshot, claimed_thread_count: usize) -> Self {
        Self {
            account,
            claimed_thread_count,
        }
    }

    pub fn account(&self) -> &crate::AccountSnapshot {
        &self.account
    }

    pub fn claimed_thread_count(&self) -> usize {
        self.claimed_thread_count
    }

    pub fn into_parts(self) -> (crate::AccountSnapshot, usize) {
        (self.account, self.claimed_thread_count)
    }
}

#[derive(Clone, Debug, Eq, Error, PartialEq)]
#[error("{message}")]
pub struct ApiCommandError {
    pub code: String,
    pub status: u16,
    pub message: String,
    pub action: Option<String>,
    pub retryable: Option<bool>,
    pub diagnostic: Option<ErrorDiagnosticResource>,
}

impl ApiCommandError {
    pub fn stable(
        status: u16,
        code: &'static str,
        message: &'static str,
        action: Option<&'static str>,
    ) -> Self {
        Self {
            status,
            code: code.to_owned(),
            message: message.to_owned(),
            action: action.map(str::to_owned),
            retryable: None,
            diagnostic: None,
        }
    }
}

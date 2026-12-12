//! Workbench adapter for the Codex Runtime session, events, and conversation projections.

// Boundary: Workbench Local Backend runtime adapter; projects Agent Runtime authority without adding product workflows.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::RwLock;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::AtomicU8;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use catalyst_codex_runtime_client::CodexRuntimeSession;
use catalyst_codex_runtime_client::RpcEvents;
use catalyst_codex_runtime_client::SessionError;
use catalyst_codex_runtime_client::{McpConfigWriteOutcome, PluginInstallOutcome};
use catalyst_local_api::{
    AccountUsageResource, ContextUsageResource, PointsUsageStatusResource, RateLimitStatusResource,
    RateLimitWindowResource, TokenUsageDailyBucketResource, TokenUsageStatusResource,
};
use catalyst_projections::ProjectionStore;
use catalyst_projections::{ThreadView, TurnState, TurnView};
use catalyst_projections::{
    TurnAttachmentEntryKindView, TurnAttachmentKindView, TurnAttachmentView, TurnInputView,
};
use catalyst_protocol::AutoCompactTokenLimitScope;
use catalyst_protocol::CatalystTurnStartParams;
use catalyst_protocol::CatalystTurnStartResponse;
use catalyst_protocol::ConversationNotification;
use catalyst_protocol::FileInvalidationReadResponse;
use catalyst_protocol::FileListParams;
use catalyst_protocol::FileListResponse;
use catalyst_protocol::FuzzyFileSearchResponse;
use catalyst_protocol::InteractionRequest;
use catalyst_protocol::ItemBody;
use catalyst_protocol::PlacementListResponse;
use catalyst_protocol::PlacementMoveParams;
use catalyst_protocol::PlacementSnapshot;
use catalyst_protocol::ProjectListResponse;
use catalyst_protocol::ProjectOpenParams;
use catalyst_protocol::ProjectRemoveParams;
use catalyst_protocol::ProjectSnapshot;
use catalyst_protocol::QuickStartListResponse;
use catalyst_protocol::SkillReferenceSnapshot;
use catalyst_protocol::TaskArchiveParams;
use catalyst_protocol::TaskCreateParams;
use catalyst_protocol::TaskListResponse;
use catalyst_protocol::TaskMoveParams;
use catalyst_protocol::TaskRenameParams;
use catalyst_protocol::TaskSnapshot;
use catalyst_protocol::ThreadDisplayMetadataSnapshot;
use catalyst_protocol::ThreadListParams;
use catalyst_protocol::ThreadListResponse;
use catalyst_protocol::ThreadModelUpdateParams;
use catalyst_protocol::ThreadReasoningEffortUpdateParams;
use catalyst_protocol::ThreadSettingsUpdateParams;
use catalyst_protocol::ThreadSkillDefaultsSnapshot;
use catalyst_protocol::ThreadSkillDefaultsUpdateParams;
use catalyst_protocol::ThreadSnapshot;
use catalyst_protocol::ThreadStartParams;
use catalyst_protocol::TurnSnapshot;
use catalyst_protocol::TurnStatus;
use catalyst_protocol::{
    AccountLoginParams, AccountLoginV2Params, AccountLoginV2Response,
    AccountPasswordResetCompleteParams, AccountPasswordResetStartParams, AccountRedeemParams,
    AccountRegisterParams, AccountRegisterStartParams, AccountRegisterVerifyParams,
    AccountStatusResponse, CapabilityCatalogListResponse, CapabilityPrewarmParams,
    CapabilityPrewarmResponse,
};
use catalyst_protocol::{
    AccountNotification, AccountStatusMetricsSnapshot, CredentialDeleteResponse,
    CredentialListResponse, CredentialMutationResponse, CredentialProviderParams,
    CredentialStoreParams, McpOauthStartSnapshot, McpServerConfigRequest, McpServerConfigSnapshot,
    McpServerName, McpServerRuntimeSnapshot, PluginCatalogListResponse, ProviderListResponse,
    ThreadPluginGrantsSnapshot, ThreadPluginGrantsUpdateParams,
};
use catalyst_protocol::{ArtifactContentResponse, ArtifactListResponse};
use catalyst_protocol::{
    TurnAttachmentEntryKindSnapshot, TurnAttachmentKindSnapshot, TurnInputSnapshot,
};
use serde_json::json;
use thiserror::Error;
use tokio::sync::Mutex as AsyncMutex;
use tokio::sync::RwLock as AsyncRwLock;
use tokio::sync::broadcast;
use tokio::sync::watch;
use tokio::time::MissedTickBehavior;

mod thread_history;
mod thread_load_state;

use thread_history::{merge_latest_history_page, turn_snapshot_view};
use thread_load_state::ThreadLoadState;

pub(crate) const INTERNAL_THREAD_SOURCE_PREFIX: &str = "catalyst:internal:";

pub(crate) fn is_internal_thread_source(thread_source: Option<&str>) -> bool {
    thread_source.is_some_and(|source| {
        source
            .strip_prefix(INTERNAL_THREAD_SOURCE_PREFIX)
            .is_some_and(|kind| !kind.is_empty())
    })
}

use crate::InteractionError;
use crate::InteractionId;
use crate::InteractionRegistry;
use crate::InteractionResponse;
use crate::PendingInteractionView;
use crate::model_usage::{
    CanonicalModelCatalog, ModelUsageAccountingStats, ModelUsageAccumulator, ModelUsageEventDraft,
    TokenUsageObservation, current_process_accumulator,
    current_process_accumulator_with_installation,
};
use crate::projection_cache::{ProjectionCache, merge_cached_projection};
use crate::{UsageOutbox, UsageOutboxError, UsageUploader};

const STATE_READY: u8 = 0;
const STATE_DEGRADED: u8 = 1;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct AccountUsageRefreshOwner(u64);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct AccountUsageRefreshRequest {
    account_epoch: u64,
    generation: u64,
}

#[derive(Default)]
struct AccountUsageRefreshCoordinator {
    owner: Option<AccountUsageRefreshOwner>,
    next_owner: u64,
    next_generation: u64,
    pending: Option<AccountUsageRefreshRequest>,
}

struct RuntimeShutdown {
    requested: AtomicBool,
    signal: watch::Sender<bool>,
}

struct UsagePersistenceRetryOwner {
    admission_open: bool,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl Default for UsagePersistenceRetryOwner {
    fn default() -> Self {
        Self {
            admission_open: true,
            task: None,
        }
    }
}

// Close admission while holding the owner lock, then join outside it. The event pump
// may still be draining; prepare_shutdown retains its second, late-owner drain.
async fn close_usage_retry_and_wait(
    owner: &Mutex<UsagePersistenceRetryOwner>,
    shutdown: &RuntimeShutdown,
) {
    let task = {
        let mut owner = mutex_lock(owner);
        owner.admission_open = false;
        shutdown.request();
        owner.task.take()
    };
    if let Some(task) = task {
        let _ = task.await;
    }
}

impl Default for RuntimeShutdown {
    fn default() -> Self {
        let (signal, _) = watch::channel(false);
        Self {
            requested: AtomicBool::new(false),
            signal,
        }
    }
}

impl RuntimeShutdown {
    fn is_requested(&self) -> bool {
        self.requested.load(Ordering::Acquire)
    }

    fn request(&self) {
        self.requested.store(true, Ordering::Release);
        self.signal.send_replace(true);
    }

    async fn wait(&self) {
        let mut signal = self.signal.subscribe();
        if *signal.borrow_and_update() {
            return;
        }
        while signal.changed().await.is_ok() {
            if *signal.borrow_and_update() {
                return;
            }
        }
    }
}

#[derive(Clone, Debug)]
pub struct RuntimeThreadHistoryPage {
    pub thread: ThreadView,
    pub turns: Vec<TurnView>,
    pub next_cursor: Option<String>,
    pub active_turn_id: Option<String>,
}

impl AccountUsageRefreshCoordinator {
    fn invalidate(&mut self, account_epoch: u64) -> Option<AccountUsageRefreshOwner> {
        self.next_generation = self.next_generation.wrapping_add(1);
        self.pending = Some(AccountUsageRefreshRequest {
            account_epoch,
            generation: self.next_generation,
        });
        if self.owner.is_some() {
            return None;
        }
        self.next_owner = self.next_owner.wrapping_add(1);
        let owner = AccountUsageRefreshOwner(self.next_owner);
        self.owner = Some(owner);
        Some(owner)
    }

    fn take_pending_or_release(
        &mut self,
        owner: AccountUsageRefreshOwner,
    ) -> Result<Option<AccountUsageRefreshRequest>, ()> {
        if self.owner != Some(owner) {
            return Err(());
        }
        if let Some(request) = self.pending.take() {
            return Ok(Some(request));
        }
        self.owner = None;
        Ok(None)
    }

    fn can_commit(
        &self,
        owner: AccountUsageRefreshOwner,
        _request: AccountUsageRefreshRequest,
    ) -> bool {
        self.owner == Some(owner) && self.pending.is_none()
    }
}

#[derive(Clone)]
pub struct CodexConversationRuntime {
    session: CodexRuntimeSession,
    projections: Arc<RwLock<ProjectionStore>>,
    thread_load_state: Arc<ThreadLoadState>,
    interactions: Arc<Mutex<InteractionRegistry>>,
    interaction_response_gate: Arc<AsyncMutex<()>>,
    compacting_threads: Arc<RwLock<BTreeSet<String>>>,
    context_usage_by_thread: Arc<RwLock<BTreeMap<String, ContextUsageResource>>>,
    account_usage: Arc<RwLock<Option<AccountUsageResource>>>,
    account_usage_refresh: Arc<Mutex<AccountUsageRefreshCoordinator>>,
    account_usage_refresh_task: Arc<Mutex<Option<tokio::task::JoinHandle<()>>>>,
    account_epoch: Arc<AtomicU64>,
    auto_compact_settings: Arc<RwLock<Option<catalyst_protocol::AutoCompactSettingsSnapshot>>>,
    body_after_prefix_baselines: Arc<RwLock<BTreeMap<String, i64>>>,
    model_usage: Arc<Mutex<ModelUsageAccumulator>>,
    usage_outbox: Option<Arc<UsageOutbox>>,
    usage_uploader: Option<Arc<UsageUploader>>,
    usage_session_barrier: Arc<AsyncRwLock<()>>,
    usage_persistence_retry_running: Arc<AtomicBool>,
    usage_persistence_retry_owner: Arc<Mutex<UsagePersistenceRetryOwner>>,
    product_telemetry: Arc<RwLock<Option<Arc<dyn crate::TelemetryPort>>>>,
    conversation_turn_starts: Arc<Mutex<BTreeMap<String, Instant>>>,
    runtime_shutdown: Arc<RuntimeShutdown>,
    projection_cache: Option<ProjectionCache>,
    event_pump_task: Arc<Mutex<Option<tokio::task::JoinHandle<()>>>>,
    shutdown_gate: Arc<AsyncMutex<()>>,
    state: Arc<AtomicU8>,
    updates: broadcast::Sender<ConversationUpdate>,
}

impl CodexConversationRuntime {
    pub(crate) fn supports_task_data_sources(&self) -> bool {
        self.session.supports_capability("taskDataSourceGateV1")
    }

    pub(crate) fn supports_schedule_update(&self) -> bool {
        self.session.supports_capability("scheduleUpdateV1")
    }

    pub(crate) fn supports_completed_artifact_capture(&self) -> bool {
        self.session
            .supports_capability("completedArtifactCaptureV1")
    }

    pub(crate) fn supports_inline_evidence_links(&self) -> bool {
        self.supports_completed_artifact_capture()
            && self.session.supports_capability("inlineEvidenceLinksV1")
    }

    pub(crate) fn supports_calculation_evidence(&self) -> bool {
        self.supports_inline_evidence_links()
            && self.session.supports_capability("calculationEvidenceV1")
    }

    pub async fn rerank_model(
        &self,
        params: catalyst_protocol::ModelRerankParams,
    ) -> Result<catalyst_protocol::ModelAnalysisResponse, RuntimeError> {
        self.require_ready()?;
        self.session.rerank_model(params).await.map_err(Into::into)
    }

    pub async fn embed_model(
        &self,
        params: catalyst_protocol::ModelEmbeddingParams,
    ) -> Result<catalyst_protocol::ModelAnalysisResponse, RuntimeError> {
        self.require_ready()?;
        self.session.embed_model(params).await.map_err(Into::into)
    }

    pub async fn analyze_model(
        &self,
        params: catalyst_protocol::ModelAnalysisParams,
    ) -> Result<catalyst_protocol::ModelAnalysisResponse, RuntimeError> {
        self.require_ready()?;
        self.session.analyze_model(params).await.map_err(|error| {
            if let SessionError::Transport(catalyst_codex_runtime_client::ClientError::Remote {
                rpc_code,
                diagnostic,
            }) = &error
            {
                tracing::warn!(
                    code = "home_model_rpc_rejected",
                    rpc_code,
                    remote_code = diagnostic.code.as_deref().unwrap_or("unspecified")
                );
            } else {
                tracing::warn!(code="home_model_transport_failed",error=%error);
            }
            error.into()
        })
    }

    pub async fn parse_schedule(
        &self,
        params: catalyst_protocol::ScheduleParseParams,
    ) -> Result<catalyst_protocol::ScheduleParseResponse, RuntimeError> {
        self.require_ready()?;
        self.session
            .parse_schedule(params)
            .await
            .map_err(Into::into)
    }

    pub async fn artifact_catalog(&self) -> Result<ArtifactListResponse, RuntimeError> {
        self.require_ready()?;
        self.session.artifact_catalog().await.map_err(Into::into)
    }

    pub async fn artifact_content(
        &self,
        artifact_id: &str,
    ) -> Result<ArtifactContentResponse, RuntimeError> {
        self.require_ready()?;
        self.session
            .artifact_content(artifact_id)
            .await
            .map_err(Into::into)
    }

    pub fn new(session: CodexRuntimeSession, events: RpcEvents) -> Self {
        Self::new_with_projection_cache(session, events, None)
    }

    #[doc(hidden)]
    pub fn new_with_projection_cache(
        session: CodexRuntimeSession,
        events: RpcEvents,
        projection_cache: Option<PathBuf>,
    ) -> Self {
        Self::new_with_resources(session, events, projection_cache, None)
    }

    #[doc(hidden)]
    pub fn new_with_resources(
        session: CodexRuntimeSession,
        events: RpcEvents,
        projection_cache: Option<PathBuf>,
        usage_outbox: Option<Arc<UsageOutbox>>,
    ) -> Self {
        Self::new_with_resources_and_account_epoch(
            session,
            events,
            projection_cache,
            usage_outbox,
            0,
        )
    }

    #[doc(hidden)]
    pub fn new_with_resources_and_account_epoch(
        session: CodexRuntimeSession,
        events: RpcEvents,
        projection_cache: Option<PathBuf>,
        usage_outbox: Option<Arc<UsageOutbox>>,
        account_epoch: u64,
    ) -> Self {
        let (updates, _) = broadcast::channel(256);
        let model_usage =
            usage_outbox
                .as_ref()
                .map_or_else(current_process_accumulator, |outbox| {
                    current_process_accumulator_with_installation(
                        outbox.installation_id().to_string(),
                    )
                });
        let usage_session_barrier = Arc::new(AsyncRwLock::new(()));
        let account_usage = Arc::new(RwLock::new(None));
        let account_usage_refresh = Arc::new(Mutex::new(AccountUsageRefreshCoordinator::default()));
        let account_usage_refresh_task = Arc::new(Mutex::new(None));
        let account_epoch = Arc::new(AtomicU64::new(account_epoch));
        let usage_uploader = usage_outbox.as_ref().map(|outbox| {
            let transport = Arc::new(session.clone());
            let session = session.clone();
            let account_usage = Arc::clone(&account_usage);
            let refresh = Arc::clone(&account_usage_refresh);
            let refresh_task = Arc::clone(&account_usage_refresh_task);
            let account_epoch = Arc::clone(&account_epoch);
            let updates = updates.clone();
            let durable_acknowledged = Arc::new(move || {
                request_account_usage_refresh(
                    &session,
                    &account_usage,
                    &refresh,
                    &refresh_task,
                    &account_epoch,
                    &updates,
                );
            });
            Arc::new(UsageUploader::with_session_barrier_and_acknowledgement(
                Arc::clone(outbox),
                transport,
                Arc::clone(&usage_session_barrier),
                Some(durable_acknowledged),
            ))
        });
        let runtime = Self {
            session,
            projections: Arc::new(RwLock::new(ProjectionStore::default())),
            thread_load_state: Arc::new(ThreadLoadState::default()),
            interactions: Arc::new(Mutex::new(InteractionRegistry::default())),
            interaction_response_gate: Arc::new(AsyncMutex::new(())),
            compacting_threads: Arc::new(RwLock::new(BTreeSet::new())),
            context_usage_by_thread: Arc::new(RwLock::new(BTreeMap::new())),
            account_usage,
            account_usage_refresh,
            account_usage_refresh_task,
            account_epoch,
            auto_compact_settings: Arc::new(RwLock::new(None)),
            body_after_prefix_baselines: Arc::new(RwLock::new(BTreeMap::new())),
            model_usage: Arc::new(Mutex::new(model_usage)),
            usage_outbox,
            usage_uploader,
            usage_session_barrier,
            usage_persistence_retry_running: Arc::new(AtomicBool::new(false)),
            usage_persistence_retry_owner: Arc::new(Mutex::new(
                UsagePersistenceRetryOwner::default(),
            )),
            product_telemetry: Arc::new(RwLock::new(None)),
            conversation_turn_starts: Arc::new(Mutex::new(BTreeMap::new())),
            runtime_shutdown: Arc::new(RuntimeShutdown::default()),
            projection_cache: projection_cache.map(ProjectionCache::new),
            event_pump_task: Arc::new(Mutex::new(None)),
            shutdown_gate: Arc::new(AsyncMutex::new(())),
            state: Arc::new(AtomicU8::new(STATE_READY)),
            updates,
        };
        runtime.spawn_event_pump(events);
        runtime
    }

    /// Installs the best-effort product telemetry sink after account authority is resolved.
    /// The sink is deliberately optional so a missing server or degraded account never blocks
    /// conversation startup.
    pub(crate) fn set_product_telemetry(&self, telemetry: Option<Arc<dyn crate::TelemetryPort>>) {
        *write_lock(&self.product_telemetry) = telemetry;
    }

    fn product_telemetry(&self) -> Option<Arc<dyn crate::TelemetryPort>> {
        read_lock(&self.product_telemetry).clone()
    }

    fn record_product_event(
        &self,
        event_id: String,
        module: crate::telemetry::TelemetryModule,
        action: crate::telemetry::TelemetryAction,
        success: bool,
        duration_ms: Option<u64>,
        error_code: Option<String>,
    ) {
        let Some(telemetry) = self.product_telemetry() else {
            return;
        };
        let event = crate::telemetry::ProductTelemetryEvent::typed(
            module,
            action,
            event_id,
            success,
            duration_ms,
            error_code,
        );
        tokio::spawn(async move {
            telemetry.record(event).await;
        });
    }

    fn record_conversation_event(
        &self,
        event_id: String,
        action: crate::telemetry::TelemetryAction,
        success: bool,
    ) {
        let Some(telemetry) = self.product_telemetry() else {
            return;
        };
        let event = crate::telemetry::ProductTelemetryEvent::typed(
            crate::telemetry::TelemetryModule::Conversation,
            action,
            event_id,
            success,
            None,
            None,
        );
        tokio::spawn(async move {
            telemetry.record(event).await;
        });
    }

    pub fn state(&self) -> RuntimeState {
        match self.state.load(Ordering::Acquire) {
            STATE_READY => RuntimeState::Ready,
            _ => RuntimeState::Degraded,
        }
    }

    pub fn snapshot(&self, thread_id: &str) -> Option<ThreadView> {
        read_lock(&self.projections).thread(thread_id)
    }

    fn metadata_snapshot(&self, thread_id: &str) -> Option<ThreadView> {
        read_lock(&self.projections).thread_metadata(thread_id)
    }

    pub(crate) fn thread_is_internal(&self, thread_id: &str) -> bool {
        is_internal_thread_source(read_lock(&self.projections).thread_source(thread_id))
    }

    pub fn active_turn_count(&self) -> usize {
        let projections = read_lock(&self.projections);
        projections
            .thread_ids()
            .iter()
            .filter_map(|thread_id| projections.thread(thread_id))
            .flat_map(|thread| thread.turns.into_iter())
            .filter(|turn| turn.state == catalyst_projections::TurnState::InProgress)
            .count()
    }

    /// Records what a thread is running on, so usage observed for it can be attributed.
    ///
    /// Silent when the projection has no model yet: a turn started before the thread's own view
    /// knows one is rare, and the ledger already counts what it had to drop.
    fn register_thread_model(&self, thread_id: &str) {
        let Some(thread) = self.snapshot(thread_id) else {
            return;
        };
        let Some(model) = thread.model else {
            return;
        };
        mutex_lock(&self.model_usage).thread_model_updated(thread_id, thread.model_provider, model);
    }

    pub fn pending_interactions(&self) -> Vec<PendingInteractionView> {
        mutex_lock(&self.interactions).pending()
    }

    pub fn is_compacting(&self, thread_id: &str) -> bool {
        read_lock(&self.compacting_threads).contains(thread_id)
    }

    pub fn context_usage(&self, thread_id: &str) -> Option<ContextUsageResource> {
        read_lock(&self.context_usage_by_thread)
            .get(thread_id)
            .cloned()
    }

    pub fn account_usage(&self) -> Option<AccountUsageResource> {
        read_lock(&self.account_usage).clone()
    }

    pub async fn advance_account_epoch(&self) {
        let _session = Arc::clone(&self.usage_session_barrier).write_owned().await;
        self.advance_account_epoch_under_usage_barrier().await;
    }

    pub(crate) async fn advance_account_epoch_under_usage_barrier(&self) {
        let _epoch_guard = self.thread_load_state.lock_all().await;
        {
            let mut usage = write_lock(&self.account_usage);
            self.account_epoch.fetch_add(1, Ordering::AcqRel);
            *usage = None;
        }
        self.thread_load_state.clear();
        self.clear_model_usage_session().await;
    }

    pub(crate) async fn synchronize_account_under_usage_barrier(
        &self,
        status: &AccountStatusResponse,
        identity_changed: bool,
    ) {
        if identity_changed {
            self.advance_account_epoch_under_usage_barrier().await;
        }
        self.activate_model_usage_session(status).await;
    }

    pub fn subscribe_updates(&self) -> broadcast::Receiver<ConversationUpdate> {
        self.updates.subscribe()
    }

    pub async fn prepare_shutdown(&self) {
        let _shutdown = self.shutdown_gate.lock().await;
        // Closing admission is the first state transition under the shutdown gate. Tasks that
        // were accepted before this point may drain below, but no new Runtime work may race into
        // that drain window.
        mark_degraded(&self.state, &self.updates);
        {
            let _epoch_guard = self.thread_load_state.lock_all().await;
            self.thread_load_state.clear();
        }
        close_usage_retry_and_wait(&self.usage_persistence_retry_owner, &self.runtime_shutdown)
            .await;
        let event_pump = mutex_lock(&self.event_pump_task).take();
        if let Some(task) = event_pump {
            let _ = task.await;
        }
        // A notification accepted before shutdown may finish its persistence attempt only as the
        // event pump exits. Admission is already closed, but drain the owner slot again so every
        // pre-shutdown retry generation has a joined terminal state before this method returns.
        let late_usage_retry = mutex_lock(&self.usage_persistence_retry_owner).task.take();
        if let Some(task) = late_usage_retry {
            let _ = task.await;
        }
        self.usage_persistence_retry_running
            .store(false, Ordering::Release);
        let account_usage_refresh = mutex_lock(&self.account_usage_refresh_task).take();
        if let Some(task) = account_usage_refresh {
            task.abort();
            let _ = task.await;
        }
        if let Some(cache) = &self.projection_cache {
            cache.shutdown().await;
        }
        if reject_all(&self.session, &self.interactions).await {
            let _ = self.updates.send(ConversationUpdate::InteractionsChanged);
        }
    }

    pub async fn start_thread(&self) -> Result<ThreadView, RuntimeError> {
        self.start_thread_with(ThreadStartParams::ephemeral()).await
    }

    pub async fn account_status(&self) -> Result<AccountStatusResponse, RuntimeError> {
        self.require_ready()?;
        self.session.account_status().await.map_err(Into::into)
    }

    pub async fn read_account_usage(&self) -> Result<AccountUsageResource, RuntimeError> {
        self.require_ready()?;
        let account_epoch = self.account_epoch.load(Ordering::Acquire);
        let metrics = self.session.account_status_metrics().await?;
        if self.account_epoch.load(Ordering::Acquire) != account_epoch {
            return Err(RuntimeError::AccountChanged);
        }
        let usage = map_account_usage(metrics);
        let mut current = write_lock(&self.account_usage);
        if self.account_epoch.load(Ordering::Acquire) != account_epoch {
            return Err(RuntimeError::AccountChanged);
        }
        *current = Some(usage.clone());
        Ok(usage)
    }

    pub async fn account_login(
        &self,
        params: AccountLoginParams,
    ) -> Result<AccountStatusResponse, RuntimeError> {
        self.require_ready()?;
        self.session.account_login(params).await.map_err(Into::into)
    }

    pub async fn account_register(
        &self,
        params: AccountRegisterParams,
    ) -> Result<AccountStatusResponse, RuntimeError> {
        self.require_ready()?;
        self.session
            .account_register(params)
            .await
            .map_err(Into::into)
    }

    pub async fn account_redeem(
        &self,
        params: AccountRedeemParams,
    ) -> Result<AccountStatusResponse, RuntimeError> {
        self.require_ready()?;
        self.session
            .account_redeem(params)
            .await
            .map_err(Into::into)
    }

    pub async fn account_register_start(
        &self,
        params: AccountRegisterStartParams,
    ) -> Result<(), RuntimeError> {
        self.require_ready()?;
        self.session
            .account_register_start(params)
            .await
            .map_err(Into::into)
    }

    pub async fn account_register_verify(
        &self,
        params: AccountRegisterVerifyParams,
    ) -> Result<(), RuntimeError> {
        self.require_ready()?;
        self.session
            .account_register_verify(params)
            .await
            .map_err(Into::into)
    }

    pub async fn account_password_reset_start(
        &self,
        params: AccountPasswordResetStartParams,
    ) -> Result<(), RuntimeError> {
        self.require_ready()?;
        self.session
            .account_password_reset_start(params)
            .await
            .map_err(Into::into)
    }

    pub async fn account_password_reset_complete(
        &self,
        params: AccountPasswordResetCompleteParams,
    ) -> Result<(), RuntimeError> {
        self.require_ready()?;
        self.session
            .account_password_reset_complete(params)
            .await
            .map_err(Into::into)
    }

    pub async fn account_login_v2(
        &self,
        params: AccountLoginV2Params,
    ) -> Result<AccountLoginV2Response, RuntimeError> {
        self.require_ready()?;
        self.session
            .account_login_v2(params)
            .await
            .map_err(Into::into)
    }

    pub async fn account_logout(&self) -> Result<AccountStatusResponse, RuntimeError> {
        self.require_ready()?;
        self.session.account_logout().await.map_err(Into::into)
    }

    pub async fn list_providers(&self) -> Result<ProviderListResponse, RuntimeError> {
        self.require_ready()?;
        let response = self
            .session
            .list_providers()
            .await
            .map_err(RuntimeError::from)?;
        mutex_lock(&self.model_usage)
            .register_catalog(CanonicalModelCatalog::from_provider_list(&response));
        Ok(response)
    }

    pub fn drain_model_usage_events(&self) -> Vec<ModelUsageEventDraft> {
        mutex_lock(&self.model_usage).drain_finalized()
    }

    /// How many completed turns this process accounted for, and how many it dropped.
    /// Any nonzero drop count is spend billed by the provider that never reaches the
    /// usage pipeline, so this is the first thing to check when the two disagree.
    pub fn model_usage_stats(&self) -> ModelUsageAccountingStats {
        mutex_lock(&self.model_usage).stats()
    }

    #[doc(hidden)]
    pub fn usage_session_barrier(&self) -> Arc<AsyncRwLock<()>> {
        Arc::clone(&self.usage_session_barrier)
    }

    #[doc(hidden)]
    pub fn usage_persistence_retry_running(&self) -> bool {
        self.usage_persistence_retry_running.load(Ordering::Acquire)
    }

    #[doc(hidden)]
    pub fn usage_persistence_retry_admission_open(&self) -> bool {
        mutex_lock(&self.usage_persistence_retry_owner).admission_open
    }

    #[doc(hidden)]
    pub fn usage_persistence_retry_owner_present(&self) -> bool {
        mutex_lock(&self.usage_persistence_retry_owner)
            .task
            .is_some()
    }

    pub(crate) fn usage_uploader(&self) -> Option<Arc<UsageUploader>> {
        self.usage_uploader.clone()
    }

    async fn clear_model_usage_session(&self) {
        mutex_lock(&self.model_usage).clear_session();
        let Some(outbox) = self.usage_outbox.clone() else {
            return;
        };
        let result = tokio::task::spawn_blocking(move || match outbox.clear_session() {
            Ok(()) => {
                outbox.deactivate();
                Ok(())
            }
            Err(error) => {
                let code = usage_outbox_error_code(&error);
                let quarantined = outbox.disable_and_quarantine().is_ok();
                Err((code, quarantined))
            }
        })
        .await;
        let failure = match result {
            Ok(Ok(())) => return,
            Ok(Err(failure)) => failure,
            Err(_) => {
                let Some(outbox) = &self.usage_outbox else {
                    return;
                };
                let quarantined = outbox.disable_and_quarantine().is_ok();
                ("usage_outbox_worker_failed", quarantined)
            }
        };
        tracing::warn!(
            code = failure.0,
            quarantine = if failure.1 { "recorded" } else { "failed" },
            "model usage disabled after session clear failure"
        );
    }

    async fn activate_model_usage_session(&self, status: &AccountStatusResponse) {
        let Some(outbox) = self.usage_outbox.clone() else {
            return;
        };
        let Some((user_id, device_id)) = usage_account_identity(status) else {
            // A transient or identity-less status snapshot must not disable the outbox: doing so
            // silenced usage until the next explicit account command (the app no longer polls).
            // Genuine sign-out / account change still clears and deactivates via
            // clear_model_usage_session, so privacy bindings are preserved.
            return;
        };
        let result = tokio::task::spawn_blocking(move || {
            // Activation already disables the outbox before its transaction. A failed
            // binding is not an account discard: preserve pending events for retry.
            outbox.activate_session(&user_id, &device_id)
        })
        .await;
        if !matches!(result, Ok(Ok(()))) {
            tracing::warn!(
                code = "usage_session_binding_failed",
                "model usage is disabled for the current account session"
            );
        }
    }

    pub async fn list_credentials(&self) -> Result<CredentialListResponse, RuntimeError> {
        self.require_ready()?;
        self.session.list_credentials().await.map_err(Into::into)
    }

    pub async fn store_credential(
        &self,
        params: CredentialStoreParams,
    ) -> Result<CredentialMutationResponse, RuntimeError> {
        self.require_ready()?;
        self.session
            .store_credential(params)
            .await
            .map_err(Into::into)
    }

    pub async fn revalidate_credential(
        &self,
        params: CredentialProviderParams,
    ) -> Result<CredentialMutationResponse, RuntimeError> {
        self.require_ready()?;
        self.session
            .revalidate_credential(params)
            .await
            .map_err(Into::into)
    }

    pub async fn delete_credential(
        &self,
        params: CredentialProviderParams,
    ) -> Result<CredentialDeleteResponse, RuntimeError> {
        self.require_ready()?;
        self.session
            .delete_credential(params)
            .await
            .map_err(Into::into)
    }

    pub async fn capability_catalog(&self) -> Result<CapabilityCatalogListResponse, RuntimeError> {
        self.require_ready()?;
        self.session.capability_catalog().await.map_err(Into::into)
    }

    pub async fn quickstart_catalog(&self) -> Result<QuickStartListResponse, RuntimeError> {
        self.require_ready()?;
        self.session.quickstart_catalog().await.map_err(Into::into)
    }

    pub async fn list_permission_profiles(
        &self,
        cwd: &str,
    ) -> Result<catalyst_protocol::PermissionProfileListResponse, RuntimeError> {
        self.require_ready()?;
        let mut data = Vec::new();
        let mut cursor = None;
        for _ in 0..100 {
            let page = self.session.list_permission_profiles(cwd, cursor).await?;
            data.extend(page.data);
            cursor = page.next_cursor;
            if cursor.is_none() {
                return Ok(catalyst_protocol::PermissionProfileListResponse {
                    data,
                    next_cursor: None,
                });
            }
        }
        Err(RuntimeError::ProjectionUnavailable)
    }

    pub async fn plugin_catalog(&self) -> Result<PluginCatalogListResponse, RuntimeError> {
        self.require_ready()?;
        self.session.plugin_catalog().await.map_err(Into::into)
    }

    pub async fn refresh_plugin_catalog(&self) -> Result<PluginCatalogListResponse, RuntimeError> {
        self.require_ready()?;
        self.session
            .refresh_plugin_catalog()
            .await
            .map_err(Into::into)
    }

    pub fn account_epoch(&self) -> u64 {
        self.account_epoch.load(Ordering::Acquire)
    }

    pub async fn read_skill_enablement_by_name(
        &self,
    ) -> Result<BTreeMap<String, bool>, RuntimeError> {
        self.require_ready()?;
        self.session
            .read_skill_enablement_by_name()
            .await
            .map_err(Into::into)
    }

    pub async fn install_plugin(
        &self,
        plugin_id: &str,
    ) -> Result<PluginInstallOutcome, RuntimeError> {
        self.require_ready()?;
        self.session
            .install_plugin_by_id(plugin_id)
            .await
            .map_err(Into::into)
    }

    pub async fn uninstall_plugin(&self, plugin_id: &str) -> Result<(), RuntimeError> {
        self.require_ready()?;
        self.session
            .uninstall_plugin(plugin_id)
            .await
            .map_err(Into::into)
    }

    pub async fn set_skill_enabled(&self, name: &str, enabled: bool) -> Result<bool, RuntimeError> {
        self.require_ready()?;
        self.session
            .set_skill_enabled(name, enabled)
            .await
            .map_err(Into::into)
    }

    pub async fn list_local_skills(
        &self,
    ) -> Result<Vec<catalyst_codex_runtime_client::LocalSkillSnapshot>, RuntimeError> {
        self.require_ready()?;
        self.session.list_local_skills().await.map_err(Into::into)
    }

    pub async fn read_local_skill_catalog(
        &self,
    ) -> Result<catalyst_codex_runtime_client::LocalSkillCatalogSnapshot, RuntimeError> {
        self.require_ready()?;
        self.session
            .read_local_skill_catalog()
            .await
            .map_err(Into::into)
    }

    pub async fn set_local_skill_enabled(
        &self,
        path: &str,
        enabled: bool,
    ) -> Result<bool, RuntimeError> {
        self.require_ready()?;
        self.session
            .set_local_skill_enabled(path, enabled)
            .await
            .map_err(Into::into)
    }

    pub async fn list_mcp_server_status(
        &self,
    ) -> Result<Vec<McpServerRuntimeSnapshot>, RuntimeError> {
        self.require_ready()?;
        self.session
            .list_mcp_server_status(None)
            .await
            .map_err(Into::into)
    }

    pub async fn read_mcp_server_configs(
        &self,
    ) -> Result<Vec<McpServerConfigSnapshot>, RuntimeError> {
        self.require_ready()?;
        self.session
            .read_mcp_server_configs()
            .await
            .map_err(Into::into)
    }

    pub async fn write_mcp_server_config(
        &self,
        request: McpServerConfigRequest,
    ) -> Result<McpConfigWriteOutcome, RuntimeError> {
        self.require_ready()?;
        self.session
            .write_mcp_server_config(request)
            .await
            .map_err(Into::into)
    }

    pub async fn write_mcp_server_config_value(
        &self,
        request: McpServerConfigRequest,
    ) -> Result<McpConfigWriteOutcome, RuntimeError> {
        self.require_ready()?;
        self.session
            .write_mcp_server_config_value(request)
            .await
            .map_err(Into::into)
    }

    pub async fn remove_mcp_server(
        &self,
        name: &McpServerName,
    ) -> Result<McpConfigWriteOutcome, RuntimeError> {
        self.require_ready()?;
        self.session
            .remove_mcp_server(name)
            .await
            .map_err(Into::into)
    }

    pub async fn remove_mcp_server_value(
        &self,
        name: &McpServerName,
    ) -> Result<McpConfigWriteOutcome, RuntimeError> {
        self.require_ready()?;
        self.session
            .remove_mcp_server_value(name)
            .await
            .map_err(Into::into)
    }

    pub async fn start_mcp_oauth(&self, name: &str) -> Result<McpOauthStartSnapshot, RuntimeError> {
        self.require_ready()?;
        self.session
            .start_mcp_oauth(name, None)
            .await
            .map_err(Into::into)
    }

    pub async fn reload_mcp_servers(&self) -> Result<(), RuntimeError> {
        self.require_ready()?;
        self.session.reload_mcp_servers().await.map_err(Into::into)
    }

    pub async fn read_auto_compact_settings(
        &self,
    ) -> Result<catalyst_protocol::AutoCompactSettingsSnapshot, RuntimeError> {
        self.require_ready()?;
        let settings = self
            .session
            .read_auto_compact_settings()
            .await
            .map_err(RuntimeError::from)?;
        *write_lock(&self.auto_compact_settings) = Some(settings.clone());
        write_lock(&self.body_after_prefix_baselines).clear();
        Ok(settings)
    }

    pub async fn write_auto_compact_settings(
        &self,
        settings: catalyst_protocol::AutoCompactSettingsSnapshot,
    ) -> Result<(), RuntimeError> {
        self.require_ready()?;
        self.session
            .write_auto_compact_settings(settings.clone())
            .await
            .map_err(RuntimeError::from)?;
        *write_lock(&self.auto_compact_settings) = Some(settings);
        write_lock(&self.body_after_prefix_baselines).clear();
        Ok(())
    }

    pub async fn prewarm_capabilities(
        &self,
        params: CapabilityPrewarmParams,
    ) -> Result<CapabilityPrewarmResponse, RuntimeError> {
        self.require_ready()?;
        self.session
            .prewarm_capabilities(params)
            .await
            .map_err(Into::into)
    }

    pub async fn compile_ppt_template(
        &self,
        params: catalyst_protocol::TemplateCompileParams,
    ) -> Result<catalyst_protocol::TemplateCompileResponse, RuntimeError> {
        self.require_ready()?;
        self.session
            .compile_ppt_template(params)
            .await
            .map_err(|error| {
                if let SessionError::Transport(
                    catalyst_codex_runtime_client::ClientError::Remote {
                        rpc_code,
                        diagnostic,
                    },
                ) = &error
                {
                    tracing::warn!(
                        code = "template_compile_rpc_rejected",
                        rpc_code,
                        remote_code = diagnostic.code.as_deref().unwrap_or("unspecified")
                    );
                } else {
                    tracing::warn!(code = "template_compile_transport_failed", error = %error);
                }
                error.into()
            })
    }

    pub async fn list_projects(&self) -> Result<ProjectListResponse, RuntimeError> {
        self.require_ready()?;
        self.session.list_projects().await.map_err(Into::into)
    }

    pub async fn open_project(
        &self,
        params: ProjectOpenParams,
    ) -> Result<ProjectSnapshot, RuntimeError> {
        self.require_ready()?;
        self.session.open_project(params).await.map_err(Into::into)
    }

    pub async fn remove_project(&self, params: ProjectRemoveParams) -> Result<(), RuntimeError> {
        self.require_ready()?;
        self.session
            .remove_project(params)
            .await
            .map_err(Into::into)
    }

    pub async fn list_tasks(&self, project_id: &str) -> Result<TaskListResponse, RuntimeError> {
        self.require_ready()?;
        self.session
            .list_tasks(project_id)
            .await
            .map_err(Into::into)
    }

    pub async fn create_task(
        &self,
        params: TaskCreateParams,
    ) -> Result<TaskSnapshot, RuntimeError> {
        self.require_ready()?;
        self.session.create_task(params).await.map_err(Into::into)
    }

    pub async fn rename_task(
        &self,
        params: TaskRenameParams,
    ) -> Result<TaskSnapshot, RuntimeError> {
        self.require_ready()?;
        self.session.rename_task(params).await.map_err(Into::into)
    }

    pub async fn move_task(&self, params: TaskMoveParams) -> Result<TaskSnapshot, RuntimeError> {
        self.require_ready()?;
        self.session.move_task(params).await.map_err(Into::into)
    }

    pub async fn archive_task(&self, params: TaskArchiveParams) -> Result<(), RuntimeError> {
        self.require_ready()?;
        self.session.archive_task(params).await.map_err(Into::into)
    }

    pub async fn read_placement(&self, thread_id: &str) -> Result<PlacementSnapshot, RuntimeError> {
        self.require_ready()?;
        self.session
            .read_placement(thread_id)
            .await
            .map_err(Into::into)
    }

    pub async fn list_placements(
        &self,
        thread_ids: Vec<String>,
    ) -> Result<PlacementListResponse, RuntimeError> {
        self.require_ready()?;
        self.session
            .list_placements(thread_ids)
            .await
            .map_err(Into::into)
    }

    pub async fn move_placement(
        &self,
        params: PlacementMoveParams,
    ) -> Result<PlacementSnapshot, RuntimeError> {
        self.require_ready()?;
        self.session
            .move_placement(params)
            .await
            .map_err(Into::into)
    }

    pub async fn list_files(
        &self,
        params: FileListParams,
    ) -> Result<FileListResponse, RuntimeError> {
        self.require_ready()?;
        self.session.list_files(params).await.map_err(Into::into)
    }

    pub async fn read_file_invalidations(
        &self,
        project_id: &str,
    ) -> Result<FileInvalidationReadResponse, RuntimeError> {
        self.require_ready()?;
        self.session
            .read_file_invalidations(project_id)
            .await
            .map_err(Into::into)
    }

    pub async fn fuzzy_file_search(
        &self,
        query: String,
        roots: Vec<String>,
    ) -> Result<FuzzyFileSearchResponse, RuntimeError> {
        self.require_ready()?;
        self.session
            .fuzzy_file_search(query, roots)
            .await
            .map_err(Into::into)
    }

    pub async fn start_thread_with(
        &self,
        params: ThreadStartParams,
    ) -> Result<ThreadView, RuntimeError> {
        self.require_ready()?;
        let reasoning_effort = params.reasoning_effort().map(str::to_string);
        let quickstart = serde_json::to_string(&params.thread_source)
            .ok()
            .filter(|value| value.contains("catalyst:quickstart:"));
        let snapshot = self.session.start_thread_with(params).await?;
        let thread_id = snapshot.id.clone();
        let mut projections = write_lock(&self.projections);
        projections.replace_thread(snapshot);
        if let Some(reasoning_effort) = reasoning_effort {
            projections
                .update_thread_reasoning_effort(&thread_id, reasoning_effort)
                .map_err(|_| RuntimeError::ProjectionUnavailable)?;
        }
        drop(projections);
        self.thread_load_state.bump_projection(&thread_id);
        self.thread_load_state.mark_loaded(thread_id.clone());
        self.record_conversation_event(
            format!("conversation-thread-created:{thread_id}"),
            crate::telemetry::TelemetryAction::ThreadCreated,
            true,
        );
        if quickstart.is_some() {
            self.record_product_event(
                format!("quickstart-item-started:{thread_id}"),
                crate::telemetry::TelemetryModule::Quickstart,
                crate::telemetry::TelemetryAction::ItemStarted,
                true,
                None,
                None,
            );
        }
        self.snapshot(&thread_id)
            .ok_or(RuntimeError::ProjectionUnavailable)
    }

    pub async fn start_automation_thread(
        &self,
        params: catalyst_protocol::AutomationThreadStartParams,
    ) -> Result<String, RuntimeError> {
        self.require_ready()?;
        let thread_source = format!("automation:{}", params.client_request_id);
        let mut cursor = None;
        let mut recovered = None;
        loop {
            let page = self
                .session
                .list_threads(
                    ThreadListParams::state_db(cursor, 100, Some(params.cwd.clone()))
                        .with_archived(false),
                )
                .await?;
            for thread in page.data {
                if thread.thread_source.as_deref() == Some(thread_source.as_str())
                    && recovered.replace(thread).is_some()
                {
                    return Err(RuntimeError::ProjectionUnavailable);
                }
            }
            let Some(next) = page.next_cursor else {
                break;
            };
            cursor = Some(next);
        }
        let (snapshot, loaded) = match recovered {
            Some(snapshot) => (snapshot, false),
            None => {
                let snapshot = self
                    .session
                    .start_thread_with(
                        ThreadStartParams::persistent()
                            .with_model("catalyst", params.model)
                            .with_cwd(params.cwd)
                            .with_permission_profile(params.permission_profile_id)
                            .with_thread_source(thread_source),
                    )
                    .await?;
                (snapshot, true)
            }
        };
        let thread_id = snapshot.id.clone();
        write_lock(&self.projections).replace_thread(snapshot);
        self.thread_load_state.bump_projection(&thread_id);
        if loaded {
            self.thread_load_state.mark_loaded(thread_id.clone());
        }
        Ok(thread_id)
    }

    pub async fn delete_thread(&self, thread_id: &str) -> Result<(), RuntimeError> {
        self.require_ready()?;
        let _thread_guard = self.thread_load_state.lock_thread(thread_id).await;
        self.session.delete_thread(thread_id).await?;
        write_lock(&self.projections).remove_thread(thread_id);
        self.thread_load_state.remove(thread_id);
        Ok(())
    }

    pub async fn compact_thread(&self, thread_id: &str) -> Result<(), RuntimeError> {
        self.require_ready()?;
        if self.snapshot(thread_id).is_none() {
            return Err(RuntimeError::UnknownThread);
        }
        write_lock(&self.compacting_threads).insert(thread_id.to_string());
        let _ = self.updates.send(ConversationUpdate::CompactionChanged {
            thread_id: thread_id.to_string(),
            compacting: true,
        });
        if let Err(error) = self.session.compact_thread(thread_id).await {
            write_lock(&self.compacting_threads).remove(thread_id);
            let _ = self.updates.send(ConversationUpdate::CompactionChanged {
                thread_id: thread_id.to_string(),
                compacting: false,
            });
            return Err(error.into());
        }
        Ok(())
    }

    pub async fn resume_thread(&self, thread_id: &str) -> Result<ThreadView, RuntimeError> {
        self.require_ready()?;
        let _thread_guard = self.thread_load_state.lock_thread(thread_id).await;
        let snapshot = self.session.resume_thread(thread_id).await?;
        self.thread_load_state.remove(thread_id);
        write_lock(&self.projections).replace_thread(snapshot);
        self.thread_load_state.bump_projection(thread_id);
        self.thread_load_state.mark_loaded(thread_id);
        self.restore_cached_projection(thread_id).await;
        self.hydrate_turn_inputs(thread_id).await?;
        self.snapshot(thread_id)
            .ok_or(RuntimeError::ProjectionUnavailable)
    }

    /// One turn's state from upstream, folding nothing into the projection.
    ///
    /// `read_thread` replaces the projected thread wholesale, which is destructive while a turn
    /// streams: the upstream snapshot does not carry the item the increments are still folding
    /// into, so the next delta has nowhere to land. A caller that only needs to know whether a
    /// turn has finished must not pay that price, so this reads and discards.
    pub async fn peek_turn_state(
        &self,
        thread_id: &str,
        turn_id: &str,
    ) -> Result<Option<TurnState>, RuntimeError> {
        self.require_ready()?;
        let snapshot = self.session.read_thread(thread_id).await?;
        let Some(turn) = snapshot.turns.into_iter().find(|turn| turn.id == turn_id) else {
            return Ok(None);
        };
        Ok(Some(turn_snapshot_view(turn)?.state))
    }

    pub async fn read_thread(&self, thread_id: &str) -> Result<ThreadView, RuntimeError> {
        self.require_ready()?;
        let _thread_guard = self.thread_load_state.lock_thread(thread_id).await;
        let projected_inputs = self
            .snapshot(thread_id)
            .into_iter()
            .flat_map(|thread| thread.turns)
            .filter_map(|turn| turn.input.map(|input| (turn.id, input)))
            .collect::<BTreeMap<_, _>>();
        let snapshot = self.session.read_thread(thread_id).await?;
        write_lock(&self.projections).replace_thread(snapshot);
        self.thread_load_state.bump_projection(thread_id);
        self.restore_cached_projection(thread_id).await;
        {
            let mut projections = write_lock(&self.projections);
            for (turn_id, input) in projected_inputs {
                let _ = projections.set_turn_input(thread_id, &turn_id, input);
            }
        }
        self.hydrate_turn_inputs(thread_id).await?;
        let snapshot = self
            .snapshot(thread_id)
            .ok_or(RuntimeError::ProjectionUnavailable)?;
        self.record_conversation_event(
            format!("conversation-thread-opened:{thread_id}"),
            crate::telemetry::TelemetryAction::ThreadOpened,
            true,
        );
        Ok(snapshot)
    }

    pub async fn read_thread_cwd(&self, thread_id: &str) -> Result<String, RuntimeError> {
        self.require_ready()?;
        self.session
            .read_thread_cwd(thread_id)
            .await
            .map_err(Into::into)
    }

    pub async fn set_thread_name(&self, thread_id: &str, name: &str) -> Result<(), RuntimeError> {
        self.require_ready()?;
        self.session
            .set_thread_name(thread_id, name)
            .await
            .map_err(Into::into)
    }

    pub async fn update_thread_model(
        &self,
        params: ThreadModelUpdateParams,
        model_provider: String,
        context_window: Option<i64>,
    ) -> Result<ThreadView, RuntimeError> {
        self.require_ready()?;
        let thread_id = params.thread_id().to_string();
        let model = params.model().to_string();
        let reasoning_effort = params.effort().map(str::to_string);
        self.snapshot(&thread_id)
            .ok_or(RuntimeError::UnknownThread)?;
        self.ensure_thread_loaded(&thread_id).await?;
        self.session
            .update_thread_model(params)
            .await
            .map_err(RuntimeError::from)?;
        self.thread_load_state.bump_projection(&thread_id);
        write_lock(&self.projections)
            .update_thread_settings(&thread_id, model, model_provider, reasoning_effort)
            .map_err(|_| RuntimeError::ProjectionUnavailable)?;
        self.reproject_context_window(&thread_id, context_window);
        self.snapshot(&thread_id)
            .ok_or(RuntimeError::ProjectionUnavailable)
    }

    fn reproject_context_window(&self, thread_id: &str, context_window: Option<i64>) {
        let current = self
            .context_usage(thread_id)
            .unwrap_or(ContextUsageResource {
                active_context_tokens: 0,
                auto_compact_scope_tokens: 0,
                auto_compact_scope_limit: None,
                full_context_window_limit: None,
                tokens_until_compaction: None,
            });
        let settings = read_lock(&self.auto_compact_settings).clone();
        let enabled = settings
            .as_ref()
            .map(|settings| settings.enabled)
            .unwrap_or(true);
        let configured_limit = settings
            .as_ref()
            .and_then(|settings| settings.threshold_tokens);
        let usage = context_usage_for_window(current, enabled, configured_limit, context_window);
        write_lock(&self.context_usage_by_thread).insert(thread_id.to_string(), usage.clone());
        let _ = self.updates.send(ConversationUpdate::ContextUsageChanged {
            thread_id: thread_id.to_string(),
            usage,
        });
    }

    pub async fn update_thread_reasoning_effort(
        &self,
        params: ThreadReasoningEffortUpdateParams,
    ) -> Result<ThreadView, RuntimeError> {
        self.require_ready()?;
        let thread_id = params.thread_id().to_string();
        let reasoning_effort = params.effort().to_string();
        self.snapshot(&thread_id)
            .ok_or(RuntimeError::UnknownThread)?;
        self.ensure_thread_loaded(&thread_id).await?;
        self.session
            .update_thread_reasoning_effort(params)
            .await
            .map_err(RuntimeError::from)?;
        self.thread_load_state.bump_projection(&thread_id);
        write_lock(&self.projections)
            .update_thread_reasoning_effort(&thread_id, reasoning_effort)
            .map_err(|_| RuntimeError::ProjectionUnavailable)?;
        self.snapshot(&thread_id)
            .ok_or(RuntimeError::ProjectionUnavailable)
    }

    pub async fn update_thread_settings(
        &self,
        params: ThreadSettingsUpdateParams,
    ) -> Result<(), RuntimeError> {
        self.require_ready()?;
        self.ensure_thread_loaded(params.thread_id()).await?;
        self.session
            .update_thread_settings(params)
            .await
            .map_err(RuntimeError::from)
    }

    pub async fn list_thread_metadata(
        &self,
        thread_ids: Vec<String>,
    ) -> Result<Vec<ThreadDisplayMetadataSnapshot>, RuntimeError> {
        self.require_ready()?;
        self.session
            .list_thread_metadata(thread_ids)
            .await
            .map_err(Into::into)
    }

    pub async fn update_thread_pin(
        &self,
        thread_id: &str,
        pinned: bool,
    ) -> Result<ThreadDisplayMetadataSnapshot, RuntimeError> {
        self.require_ready()?;
        self.session
            .update_thread_pin(thread_id, pinned)
            .await
            .map_err(Into::into)
    }

    pub async fn archive_thread(&self, thread_id: &str) -> Result<(), RuntimeError> {
        self.require_ready()?;
        let _thread_guard = self.thread_load_state.lock_thread(thread_id).await;
        self.session.archive_thread(thread_id).await?;
        self.thread_load_state.remove(thread_id);
        self.record_conversation_event(
            format!("conversation-thread-archived:{thread_id}"),
            crate::telemetry::TelemetryAction::ThreadArchived,
            true,
        );
        Ok(())
    }

    pub async fn unarchive_thread(&self, thread_id: &str) -> Result<ThreadView, RuntimeError> {
        self.require_ready()?;
        let snapshot = self.session.unarchive_thread(thread_id).await?;
        self.thread_load_state.bump_projection(thread_id);
        write_lock(&self.projections).replace_thread(snapshot);
        self.hydrate_turn_inputs(thread_id).await?;
        let snapshot = self
            .snapshot(thread_id)
            .ok_or(RuntimeError::ProjectionUnavailable)?;
        self.record_conversation_event(
            format!("conversation-thread-unarchived:{thread_id}"),
            crate::telemetry::TelemetryAction::ThreadUnarchived,
            true,
        );
        Ok(snapshot)
    }

    pub async fn fork_thread(
        &self,
        thread_id: &str,
        last_turn_id: Option<String>,
    ) -> Result<ThreadView, RuntimeError> {
        self.require_ready()?;
        let snapshot = self.session.fork_thread(thread_id, last_turn_id).await?;
        let forked_thread_id = snapshot.id.clone();
        match self.install_forked_thread(snapshot).await {
            Ok(view) => Ok(view),
            Err(error) => {
                // The Runtime has already persisted the fork. The caller aborts before binding an
                // owner, so leaving it behind would strand a Thread no owner registry row names.
                if let Err(cleanup_error) = self.delete_thread(&forked_thread_id).await {
                    tracing::warn!(
                        code = "fork_cleanup_failed",
                        thread_id = %forked_thread_id,
                        error = %cleanup_error
                    );
                }
                Err(error)
            }
        }
    }

    async fn install_forked_thread(
        &self,
        snapshot: ThreadSnapshot,
    ) -> Result<ThreadView, RuntimeError> {
        let forked_thread_id = snapshot.id.clone();
        self.thread_load_state.bump_projection(&forked_thread_id);
        write_lock(&self.projections).replace_thread(snapshot);
        self.thread_load_state.mark_loaded(forked_thread_id.clone());
        self.hydrate_turn_inputs(&forked_thread_id).await?;
        self.snapshot(&forked_thread_id)
            .ok_or(RuntimeError::ProjectionUnavailable)
    }

    pub async fn rollback_thread(
        &self,
        thread_id: &str,
        num_turns: u32,
    ) -> Result<ThreadView, RuntimeError> {
        self.require_ready()?;
        let _thread_guard = self.thread_load_state.lock_thread(thread_id).await;
        let snapshot = self.session.rollback_thread(thread_id, num_turns).await?;
        self.thread_load_state.remove(thread_id);
        write_lock(&self.projections).replace_thread(snapshot);
        self.thread_load_state.bump_projection(thread_id);
        self.thread_load_state.mark_loaded(thread_id);
        self.hydrate_turn_inputs(thread_id).await?;
        self.snapshot(thread_id)
            .ok_or(RuntimeError::ProjectionUnavailable)
    }

    pub async fn list_threads(
        &self,
        params: ThreadListParams,
    ) -> Result<ThreadListResponse, RuntimeError> {
        self.require_ready()?;
        let response = self.session.list_threads(params).await?;
        {
            let mut projections = write_lock(&self.projections);
            for thread in response.data.iter().cloned() {
                let thread_id = thread.id.clone();
                let preserved_turns = if thread.turns.is_empty() {
                    projections.thread(&thread_id).map(|view| view.turns)
                } else {
                    None
                };
                projections.replace_thread(thread);
                if let Some(turns) = preserved_turns
                    && let Some(mut projected) = projections.thread(&thread_id)
                {
                    projected.turns = turns;
                    projections.replace_view(projected);
                }
                self.thread_load_state.bump_projection(&thread_id);
            }
        }
        Ok(response)
    }

    pub async fn start_turn(
        &self,
        params: CatalystTurnStartParams,
    ) -> Result<CatalystTurnStartResponse, RuntimeError> {
        self.start_turn_with_projection_request_id(params, None)
            .await
    }

    pub(crate) async fn start_turn_with_projection_request_id(
        &self,
        params: CatalystTurnStartParams,
        projection_client_request_id: Option<&str>,
    ) -> Result<CatalystTurnStartResponse, RuntimeError> {
        self.require_ready()?;
        self.settle_pending_usage().await?;
        match self.session.account_quota().await {
            Ok(catalyst_protocol::AccountQuotaStatusSnapshot::Available {
                remaining_points,
                ..
            }) if remaining_points > 0.0 => {}
            Ok(catalyst_protocol::AccountQuotaStatusSnapshot::Available { .. }) => {
                return Err(RuntimeError::PointsExhausted);
            }
            Ok(catalyst_protocol::AccountQuotaStatusSnapshot::Unavailable) | Err(_) => {
                return Err(RuntimeError::QuotaUnavailable);
            }
        }
        self.ensure_thread_loaded(&params.thread_id).await?;
        // Tell the ledger what this thread runs on before the turn produces anything to record.
        // It used to learn that only from `ThreadStarted` — which carries no model for a thread
        // the desktop just created — or from the user opening the model picker, so every turn on
        // a thread left at the default model had its usage dropped for want of a name.
        self.register_thread_model(&params.thread_id);
        let response = self.session.start_turn(params).await?;
        self.record_conversation_event(
            format!("conversation-turn-started:{}", response.turn_id),
            crate::telemetry::TelemetryAction::TurnStarted,
            true,
        );
        mutex_lock(&self.conversation_turn_starts).insert(response.turn_id.clone(), Instant::now());
        self.thread_load_state.bump_projection(&response.thread_id);
        let projected = write_lock(&self.projections)
            .apply(ConversationNotification::TurnStarted {
                thread_id: response.thread_id.clone(),
                turn: TurnSnapshot {
                    id: response.turn_id.clone(),
                    items: Vec::new(),
                    status: TurnStatus::InProgress,
                    error: None,
                    started_at: None,
                    completed_at: None,
                    duration_ms: None,
                },
            })
            .is_ok();
        if projected {
            let mut input = map_turn_input(response.input.clone());
            if let Some(client_request_id) = projection_client_request_id {
                input.client_request_id = client_request_id.to_owned();
            }
            let _ = write_lock(&self.projections).set_turn_input(
                &response.thread_id,
                &response.turn_id,
                input,
            );
            let _ = self.updates.send(ConversationUpdate::ThreadChanged {
                thread_id: response.thread_id.clone(),
            });
        }
        Ok(response)
    }

    async fn settle_pending_usage(&self) -> Result<(), RuntimeError> {
        let Some(outbox) = self.usage_outbox.clone() else {
            return Ok(());
        };
        if self.usage_persistence_retry_running.load(Ordering::Acquire) || !outbox.is_enabled() {
            return Err(RuntimeError::QuotaUnavailable);
        }
        let pending = tokio::task::spawn_blocking({
            let outbox = Arc::clone(&outbox);
            move || outbox.pending_count()
        })
        .await
        .map_err(|_| RuntimeError::QuotaUnavailable)?
        .map_err(|_| RuntimeError::QuotaUnavailable)?;
        if pending == 0 {
            return Ok(());
        }
        let uploader = self
            .usage_uploader
            .as_ref()
            .ok_or(RuntimeError::QuotaUnavailable)?;
        let outcome = uploader
            .run_once(usage_unix_now())
            .await
            .map_err(|_| RuntimeError::QuotaUnavailable)?;
        if matches!(
            outcome,
            crate::UsageUploadOutcome::Deferred
                | crate::UsageUploadOutcome::Submitted { rejected: 1.., .. }
        ) {
            return Err(RuntimeError::QuotaUnavailable);
        }
        let remaining = tokio::task::spawn_blocking(move || outbox.pending_count())
            .await
            .map_err(|_| RuntimeError::QuotaUnavailable)?
            .map_err(|_| RuntimeError::QuotaUnavailable)?;
        if remaining == 0 {
            Ok(())
        } else {
            Err(RuntimeError::QuotaUnavailable)
        }
    }

    async fn ensure_thread_loaded(&self, thread_id: &str) -> Result<(), RuntimeError> {
        if self.thread_load_state.contains(thread_id) {
            return Ok(());
        }
        let _thread_guard = self.thread_load_state.lock_thread(thread_id).await;
        if self.thread_load_state.contains(thread_id) {
            return Ok(());
        }
        self.load_thread(thread_id).await.map(|_| ())
    }

    pub(crate) async fn load_thread_for_guard(
        &self,
        thread_id: &str,
    ) -> Result<ThreadView, RuntimeError> {
        self.ensure_thread_loaded(thread_id).await?;
        self.snapshot(thread_id)
            .ok_or(RuntimeError::ProjectionUnavailable)
    }

    async fn load_thread(&self, thread_id: &str) -> Result<(), RuntimeError> {
        let captured = self.snapshot(thread_id);
        let captured_generation = self.thread_load_state.projection_generation(thread_id);
        let resumed = self.session.resume_thread_paginated(thread_id, 50).await?;
        let snapshot = resumed.thread;
        // `thread/resume` answers with a snapshot and emits no `thread/started`, so this
        // is the only chance to teach the usage accumulator which model a resumed thread
        // runs. Without it every turn on a thread carried over from a previous process
        // would be dropped as untracked.
        if let Some(model) = &snapshot.model {
            mutex_lock(&self.model_usage).thread_started(
                &snapshot.id,
                &snapshot.model_provider,
                model,
            );
        }
        let mut page_turns = resumed.initial_turns_page.data;
        page_turns.reverse();
        if resumed
            .initial_turns_page
            .next_cursor
            .as_ref()
            .is_some_and(|cursor| cursor.is_empty() || cursor.len() > 4096)
        {
            return Err(RuntimeError::ProjectionUnavailable);
        }
        let existing = self.snapshot(thread_id);
        let page_turn_ids = page_turns
            .iter()
            .map(|turn| turn.id.as_str())
            .collect::<BTreeSet<_>>();
        if page_turns.len() > 50 || page_turn_ids.len() != page_turns.len() {
            return Err(RuntimeError::ProjectionUnavailable);
        }
        if existing.as_ref().is_some_and(|thread| {
            thread.turns.iter().any(|turn| {
                turn.state == TurnState::InProgress && !page_turn_ids.contains(turn.id.as_str())
            })
        }) {
            return Err(RuntimeError::ProjectionUnavailable);
        }
        let page_views = page_turns
            .into_iter()
            .map(turn_snapshot_view)
            .collect::<Result<Vec<_>, _>>()?;
        let generation_changed =
            self.thread_load_state.projection_generation(thread_id) != captured_generation;
        let merged = merge_latest_history_page(
            captured,
            existing,
            Some(snapshot),
            &page_views,
            generation_changed,
        )?;
        write_lock(&self.projections).replace_view(merged);
        self.thread_load_state.bump_projection(thread_id);
        self.thread_load_state.mark_loaded(thread_id);
        self.hydrate_turn_inputs_for(
            thread_id,
            page_views.iter().map(|turn| turn.id.clone()).collect(),
        )
        .await?;
        Ok(())
    }

    async fn hydrate_turn_inputs(&self, thread_id: &str) -> Result<(), RuntimeError> {
        let projected = self
            .snapshot(thread_id)
            .ok_or(RuntimeError::ProjectionUnavailable)?;
        let turn_ids = projected
            .turns
            .into_iter()
            .map(|turn| turn.id)
            .collect::<Vec<_>>();
        self.hydrate_turn_inputs_for(thread_id, turn_ids).await
    }

    async fn hydrate_turn_inputs_for(
        &self,
        thread_id: &str,
        turn_ids: Vec<String>,
    ) -> Result<(), RuntimeError> {
        if turn_ids.is_empty() {
            return Ok(());
        }
        let projected_request_ids = self
            .snapshot(thread_id)
            .into_iter()
            .flat_map(|thread| thread.turns)
            .filter(|turn| turn_ids.contains(&turn.id))
            .filter_map(|turn| turn.input.map(|input| (turn.id, input.client_request_id)))
            .collect::<BTreeMap<_, _>>();
        let requested_turn_ids = turn_ids.iter().cloned().collect::<BTreeSet<_>>();
        let response = self.session.list_turn_inputs(thread_id, turn_ids).await?;
        let mut returned_turn_ids = BTreeSet::new();
        // A fork copies its source's turn ids, and `catalyst/turn-inputs/list` answers those from
        // the ancestor's stored snapshot, so `input.thread_id` names the source rather than the
        // Thread asked about. Only the turn ids are ours to police.
        if response.inputs.iter().any(|input| {
            !requested_turn_ids.contains(&input.turn_id)
                || !returned_turn_ids.insert(input.turn_id.clone())
        }) {
            return Err(RuntimeError::ProjectionUnavailable);
        }
        let mut projections = write_lock(&self.projections);
        for input in response.inputs {
            let turn_id = input.turn_id.clone();
            let mut input = map_turn_input(input);
            if let Some(projected) = projected_request_ids.get(&turn_id) {
                input.client_request_id = projected.clone();
            }
            projections
                .set_turn_input(thread_id, &turn_id, input)
                .map_err(|_| RuntimeError::ProjectionUnavailable)?;
        }
        Ok(())
    }

    pub async fn steer_turn(
        &self,
        thread_id: &str,
        expected_turn_id: &str,
        prompt: &str,
    ) -> Result<(), RuntimeError> {
        self.require_ready()?;
        self.session
            .steer_turn(thread_id, expected_turn_id, prompt)
            .await?;
        Ok(())
    }

    pub async fn replace_thread_skill_defaults(
        &self,
        thread_id: &str,
        skills: Vec<SkillReferenceSnapshot>,
    ) -> Result<ThreadSkillDefaultsSnapshot, RuntimeError> {
        self.require_ready()?;
        let current = self.session.read_thread_skill_defaults(thread_id).await?;
        self.session
            .update_thread_skill_defaults(ThreadSkillDefaultsUpdateParams {
                thread_id: thread_id.to_string(),
                expected_revision: current.revision,
                skills,
            })
            .await
            .map_err(Into::into)
    }

    pub async fn read_thread_skill_defaults(
        &self,
        thread_id: &str,
    ) -> Result<ThreadSkillDefaultsSnapshot, RuntimeError> {
        self.require_ready()?;
        self.session
            .read_thread_skill_defaults(thread_id)
            .await
            .map_err(Into::into)
    }

    pub async fn update_thread_skill_defaults(
        &self,
        params: ThreadSkillDefaultsUpdateParams,
    ) -> Result<ThreadSkillDefaultsSnapshot, RuntimeError> {
        self.require_ready()?;
        self.session
            .update_thread_skill_defaults(params)
            .await
            .map_err(Into::into)
    }

    pub async fn read_thread_plugin_grants(
        &self,
        thread_id: &str,
    ) -> Result<ThreadPluginGrantsSnapshot, RuntimeError> {
        self.require_ready()?;
        self.session
            .read_thread_plugin_grants(thread_id)
            .await
            .map_err(Into::into)
    }

    pub async fn update_thread_plugin_grants(
        &self,
        params: ThreadPluginGrantsUpdateParams,
    ) -> Result<ThreadPluginGrantsSnapshot, RuntimeError> {
        self.require_ready()?;
        self.session
            .update_thread_plugin_grants(params)
            .await
            .map_err(Into::into)
    }

    pub async fn interrupt_turn(&self, thread_id: &str, turn_id: &str) -> Result<(), RuntimeError> {
        self.require_ready()?;
        let rejected = mutex_lock(&self.interactions).reject_for_turn(thread_id, turn_id);
        if !rejected.is_empty() {
            let _ = self.updates.send(ConversationUpdate::InteractionsChanged);
        }
        for completed in rejected {
            self.session
                .respond_server_request(completed.rpc_id, completed.result)
                .await?;
        }
        self.session
            .interrupt_turn(thread_id, turn_id)
            .await
            .map_err(Into::into)
    }

    pub async fn respond_to_interaction(
        &self,
        id: &InteractionId,
        response: InteractionResponse,
    ) -> Result<(), RuntimeError> {
        self.require_ready()?;
        let _response_guard = self.interaction_response_gate.lock().await;
        let completed = mutex_lock(&self.interactions).prepare_response(id, response)?;
        self.session
            .respond_server_request(completed.rpc_id.clone(), completed.result)
            .await?;
        mutex_lock(&self.interactions).resolve_rpc(&completed.rpc_id, Instant::now());
        let _ = self.updates.send(ConversationUpdate::InteractionsChanged);
        Ok(())
    }

    fn require_ready(&self) -> Result<(), RuntimeError> {
        if self.state() == RuntimeState::Ready {
            Ok(())
        } else {
            Err(RuntimeError::Degraded)
        }
    }

    fn spawn_event_pump(&self, mut events: RpcEvents) {
        let session = self.session.clone();
        let projections = Arc::clone(&self.projections);
        let thread_load_state = Arc::clone(&self.thread_load_state);
        let interactions = Arc::clone(&self.interactions);
        let compacting_threads = Arc::clone(&self.compacting_threads);
        let context_usage_by_thread = Arc::clone(&self.context_usage_by_thread);
        let account_usage = Arc::clone(&self.account_usage);
        let account_usage_refresh = Arc::clone(&self.account_usage_refresh);
        let account_usage_refresh_task = Arc::clone(&self.account_usage_refresh_task);
        let account_epoch = Arc::clone(&self.account_epoch);
        let auto_compact_settings = Arc::clone(&self.auto_compact_settings);
        let body_after_prefix_baselines = Arc::clone(&self.body_after_prefix_baselines);
        let model_usage = Arc::clone(&self.model_usage);
        let usage_outbox = self.usage_outbox.clone();
        let usage_session_barrier = Arc::clone(&self.usage_session_barrier);
        let usage_persistence_retry_running = Arc::clone(&self.usage_persistence_retry_running);
        let usage_persistence_retry_owner = Arc::clone(&self.usage_persistence_retry_owner);
        let runtime_shutdown = Arc::clone(&self.runtime_shutdown);
        let product_telemetry = Arc::clone(&self.product_telemetry);
        let conversation_turn_starts = Arc::clone(&self.conversation_turn_starts);
        let projection_cache = self.projection_cache.clone();
        let state = Arc::clone(&self.state);
        let updates = self.updates.clone();
        let task = tokio::spawn(async move {
            let mut expiration = tokio::time::interval(std::time::Duration::from_millis(250));
            expiration.set_missed_tick_behavior(MissedTickBehavior::Delay);
            // Threads whose projection could not absorb the last notification. A gap is a single
            // fact about a thread, not a fact about each notification that follows it: without
            // this, one unprojectable turn published `runtime.resyncRequired` per streamed delta
            // and the Renderer answered every one of them with a full authoritative hydrate.
            let mut projection_gaps: BTreeSet<String> = BTreeSet::new();
            loop {
                let keep_running = tokio::select! {
                    biased;
                    _ = runtime_shutdown.wait() => false,
                    notification = events.notifications.recv() => {
                        handle_notification(
                            notification,
                            &session,
                            &projections,
                            &thread_load_state,
                            &interactions,
                            &compacting_threads,
                            &context_usage_by_thread,
                            &account_usage,
                            &account_usage_refresh,
                            &account_usage_refresh_task,
                            &account_epoch,
                            &auto_compact_settings,
                            &body_after_prefix_baselines,
                            &model_usage,
                            usage_outbox.as_ref(),
                            &usage_session_barrier,
                            &usage_persistence_retry_running,
                            &usage_persistence_retry_owner,
                            &runtime_shutdown,
                            &product_telemetry,
                            &conversation_turn_starts,
                            projection_cache.as_ref(),
                            &updates,
                            &mut projection_gaps,
                        ).await
                    }
                    request = events.server_requests.recv() => {
                        match request {
                            Some(request) => handle_server_request(
                                &session,
                                &interactions,
                                &state,
                                &updates,
                                request,
                            ).await,
                            None => false,
                        }
                    }
                    changed = events.closed.changed() => {
                        changed.is_ok() && events.closed.borrow().is_none()
                    }
                    _ = expiration.tick() => {
                        expire_interactions(&session, &interactions, &updates).await
                    }
                };
                if !keep_running {
                    break;
                }
            }
            if reject_all(&session, &interactions).await {
                let _ = updates.send(ConversationUpdate::InteractionsChanged);
            }
            mark_degraded(&state, &updates);
        });
        *mutex_lock(&self.event_pump_task) = Some(task);
    }

    async fn restore_cached_projection(&self, thread_id: &str) {
        let Some(cache) = &self.projection_cache else {
            return;
        };
        if self
            .snapshot(thread_id)
            .is_none_or(|authoritative| authoritative.ephemeral)
        {
            return;
        }
        let Some(cached) = cache.load(thread_id).await else {
            return;
        };
        let mut projections = write_lock(&self.projections);
        restore_cached_projection_into_latest(&mut projections, thread_id, cached);
    }
}

fn restore_cached_projection_into_latest(
    projections: &mut ProjectionStore,
    thread_id: &str,
    cached: ThreadView,
) {
    let Some(authoritative) = projections.thread(thread_id) else {
        return;
    };
    if authoritative.ephemeral {
        return;
    }
    projections.replace_view(merge_cached_projection(authoritative, cached));
}

/// Whether an Agent Runtime notification belongs to the chat stream the frontend folds incrementally
/// (turn lifecycle, item lifecycle/deltas, and the terminal `error` notification). Mirrors the
/// official Codex desktop main-side allow-list. Everything else (account, thread metadata, token
/// usage, compaction, serverRequest) keeps its existing dedicated channel. Unknown `turn/`/`item/`
/// methods are forwarded harmlessly — the frontend switch ignores ones it does not handle.
fn is_chat_notification(method: &str) -> bool {
    method.starts_with("turn/") || method.starts_with("item/") || method == "error"
}

fn request_account_usage_refresh(
    session: &CodexRuntimeSession,
    account_usage: &Arc<RwLock<Option<AccountUsageResource>>>,
    refresh: &Arc<Mutex<AccountUsageRefreshCoordinator>>,
    refresh_task: &Arc<Mutex<Option<tokio::task::JoinHandle<()>>>>,
    account_epoch: &Arc<AtomicU64>,
    updates: &broadcast::Sender<ConversationUpdate>,
) {
    let owner = mutex_lock(refresh).invalidate(account_epoch.load(Ordering::Acquire));
    if let Some(owner) = owner {
        let session = session.clone();
        let account_usage = Arc::clone(account_usage);
        let refresh = Arc::clone(refresh);
        let account_epoch = Arc::clone(account_epoch);
        let updates = updates.clone();
        let task = tokio::spawn(async move {
            loop {
                let request = match mutex_lock(&refresh).take_pending_or_release(owner) {
                    Ok(Some(request)) => request,
                    Ok(None) | Err(()) => return,
                };
                if account_epoch.load(Ordering::Acquire) != request.account_epoch {
                    continue;
                }
                let result = session.account_status_metrics().await;
                let coordinator = mutex_lock(&refresh);
                if !coordinator.can_commit(owner, request)
                    || account_epoch.load(Ordering::Acquire) != request.account_epoch
                {
                    continue;
                }
                match result {
                    Ok(metrics) => {
                        let usage = map_account_usage(metrics);
                        let mut current = write_lock(&account_usage);
                        if account_epoch.load(Ordering::Acquire) != request.account_epoch {
                            continue;
                        }
                        if current.as_ref() != Some(&usage) {
                            *current = Some(usage.clone());
                            let _ = updates.send(ConversationUpdate::AccountUsageChanged {
                                account_epoch: request.account_epoch,
                                usage,
                            });
                        }
                    }
                    Err(err) => tracing::warn!(
                        error = %err,
                        "account usage refresh failed; retaining the last known value"
                    ),
                }
            }
        });
        *mutex_lock(refresh_task) = Some(task);
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_notification(
    notification: Result<
        catalyst_codex_runtime_client::ServerNotification,
        broadcast::error::RecvError,
    >,
    session: &CodexRuntimeSession,
    projections: &RwLock<ProjectionStore>,
    thread_load_state: &ThreadLoadState,
    interactions: &Mutex<InteractionRegistry>,
    compacting_threads: &RwLock<BTreeSet<String>>,
    context_usage_by_thread: &RwLock<BTreeMap<String, ContextUsageResource>>,
    account_usage: &Arc<RwLock<Option<AccountUsageResource>>>,
    account_usage_refresh: &Arc<Mutex<AccountUsageRefreshCoordinator>>,
    account_usage_refresh_task: &Arc<Mutex<Option<tokio::task::JoinHandle<()>>>>,
    account_epoch: &Arc<AtomicU64>,
    auto_compact_settings: &RwLock<Option<catalyst_protocol::AutoCompactSettingsSnapshot>>,
    body_after_prefix_baselines: &RwLock<BTreeMap<String, i64>>,
    model_usage: &Arc<Mutex<ModelUsageAccumulator>>,
    usage_outbox: Option<&Arc<UsageOutbox>>,
    usage_session_barrier: &Arc<AsyncRwLock<()>>,
    usage_persistence_retry_running: &Arc<AtomicBool>,
    usage_persistence_retry_owner: &Arc<Mutex<UsagePersistenceRetryOwner>>,
    runtime_shutdown: &Arc<RuntimeShutdown>,
    product_telemetry: &Arc<RwLock<Option<Arc<dyn crate::TelemetryPort>>>>,
    conversation_turn_starts: &Arc<Mutex<BTreeMap<String, Instant>>>,
    projection_cache: Option<&ProjectionCache>,
    updates: &broadcast::Sender<ConversationUpdate>,
    projection_gaps: &mut BTreeSet<String>,
) -> bool {
    let notification = match notification {
        Ok(notification) => notification,
        Err(broadcast::error::RecvError::Lagged(_)) => {
            let _ = updates.send(ConversationUpdate::ResyncRequired {
                thread_id: String::new(),
            });
            return true;
        }
        Err(broadcast::error::RecvError::Closed) => return false,
    };
    if matches!(
        AccountNotification::decode(&notification.method, notification.params.clone()),
        Ok(Some(AccountNotification::RateLimitsUpdated))
    ) {
        request_account_usage_refresh(
            session,
            account_usage,
            account_usage_refresh,
            account_usage_refresh_task,
            account_epoch,
            updates,
        );
        return true;
    }
    if notification.method == "serverRequest/resolved" {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct ResolvedRequest {
            request_id: catalyst_codex_runtime_client::RpcId,
        }
        return match serde_json::from_value::<ResolvedRequest>(notification.params) {
            Ok(resolved) => {
                session.abandon_server_request(&resolved.request_id);
                if mutex_lock(interactions).resolve_rpc(&resolved.request_id, Instant::now()) {
                    let _ = updates.send(ConversationUpdate::InteractionsChanged);
                }
                true
            }
            Err(_) => {
                let _ = updates.send(ConversationUpdate::ResyncRequired {
                    thread_id: String::new(),
                });
                true
            }
        };
    }
    let is_chat = is_chat_notification(&notification.method);
    let deferred_chat_notification = is_chat && notification.method == "turn/completed";
    let chat_thread_id = if is_chat {
        notification
            .params
            .get("threadId")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_owned()
    } else {
        String::new()
    };
    let mut chat_notification = is_chat.then(|| ConversationUpdate::ChatNotification {
        method: notification.method.clone(),
        params: notification.params.clone(),
    });
    match ConversationNotification::decode(&notification.method, notification.params) {
        Ok(Some(ConversationNotification::ThreadArchived { thread_id })) => {
            let _thread_guard = thread_load_state.lock_thread(&thread_id).await;
            thread_load_state.remove(&thread_id);
            let _ = updates.send(ConversationUpdate::ThreadArchived { thread_id });
            true
        }
        Ok(Some(ConversationNotification::ThreadUnarchived { thread_id })) => {
            let _ = updates.send(ConversationUpdate::ThreadUnarchived { thread_id });
            true
        }
        Ok(Some(ConversationNotification::ThreadCompacted { thread_id, .. })) => {
            write_lock(compacting_threads).remove(&thread_id);
            let _ = updates.send(ConversationUpdate::CompactionChanged {
                thread_id,
                compacting: false,
            });
            true
        }
        Ok(Some(ConversationNotification::TokenUsageUpdated {
            thread_id,
            turn_id,
            active_context_tokens,
            last,
            total,
            model_context_window,
        })) => {
            // Raw per-call usage as the provider reported it, before any turn-level
            // aggregation. This is the only place the untouched numbers are visible, so
            // it is what cache-hit ratios and billing reconciliation should be read from.
            tracing::info!(
                thread_id = %thread_id,
                turn_id = %turn_id,
                input_tokens = last.input_tokens,
                cached_input_tokens = last.cached_input_tokens,
                uncached_input_tokens = (last.input_tokens - last.cached_input_tokens).max(0),
                output_tokens = last.output_tokens,
                reasoning_output_tokens = last.reasoning_output_tokens,
                active_context_tokens,
                "model call usage"
            );
            mutex_lock(model_usage).observe(
                &thread_id,
                &turn_id,
                TokenUsageObservation {
                    call: last.into(),
                    cumulative: total.into(),
                    active_context_tokens: Some(active_context_tokens),
                    observed_at_ms: u64::try_from(chrono::Utc::now().timestamp_millis()).ok(),
                },
            );
            let native_default_limit = model_context_window.map(default_auto_compact_limit);
            let settings = read_lock(auto_compact_settings).clone();
            let enabled = settings
                .as_ref()
                .map(|settings| settings.enabled)
                .unwrap_or(true);
            let scope = settings
                .as_ref()
                .map(|settings| settings.scope)
                .unwrap_or_default();
            let configured_limit = settings
                .as_ref()
                .and_then(|settings| settings.threshold_tokens);
            let auto_compact_scope_limit = if enabled {
                match (native_default_limit, configured_limit) {
                    (Some(native), Some(configured)) => Some(native.min(configured)),
                    (native, configured) => native.or(configured),
                }
            } else {
                None
            };
            let auto_compact_scope_tokens = match scope {
                AutoCompactTokenLimitScope::Total => {
                    write_lock(body_after_prefix_baselines).remove(&thread_id);
                    active_context_tokens
                }
                AutoCompactTokenLimitScope::BodyAfterPrefix => {
                    let mut baselines = write_lock(body_after_prefix_baselines);
                    let baseline = baselines
                        .entry(thread_id.clone())
                        .or_insert(active_context_tokens);
                    active_context_tokens.saturating_sub(*baseline)
                }
            };
            let usage = ContextUsageResource {
                active_context_tokens,
                auto_compact_scope_tokens,
                auto_compact_scope_limit,
                full_context_window_limit: model_context_window,
                tokens_until_compaction: tokens_until_compaction(
                    auto_compact_scope_limit,
                    auto_compact_scope_tokens,
                    model_context_window,
                    active_context_tokens,
                ),
            };
            write_lock(context_usage_by_thread).insert(thread_id.clone(), usage.clone());
            let _ = updates.send(ConversationUpdate::ContextUsageChanged { thread_id, usage });
            true
        }
        Ok(Some(event)) => {
            observe_model_usage_notification(
                model_usage,
                usage_outbox,
                usage_session_barrier,
                usage_persistence_retry_running,
                usage_persistence_retry_owner,
                runtime_shutdown,
                &event,
            )
            .await;
            if let ConversationNotification::ThreadStarted { thread } = &event {
                thread_load_state.mark_loaded(thread.id.clone());
            }
            record_conversation_notification_telemetry(
                product_telemetry,
                conversation_turn_starts,
                &event,
            );
            let thread_id = notification_thread_id(&event);
            let projection_checkpoint = matches!(
                &event,
                ConversationNotification::ItemCompleted { .. }
                    | ConversationNotification::TurnCompleted { .. }
                    | ConversationNotification::TurnError { .. }
            );
            let terminal_projection_checkpoint = matches!(
                &event,
                ConversationNotification::TurnCompleted { .. }
                    | ConversationNotification::TurnError {
                        will_retry: false,
                        ..
                    }
            );
            let terminal_turn_id = match &event {
                ConversationNotification::TurnCompleted { turn, .. } => Some(turn.id.clone()),
                ConversationNotification::TurnError {
                    turn_id,
                    will_retry: false,
                    ..
                } => Some(turn_id.clone()),
                _ => None,
            };
            let compaction_completed = matches!(
                &event,
                ConversationNotification::ItemCompleted { item, .. }
                    if matches!(item.body, ItemBody::ContextCompaction)
            );
            thread_load_state.bump_projection(&thread_id);
            let applied = write_lock(projections).apply(event).is_ok();
            if applied {
                projection_gaps.remove(&thread_id);
                if projection_checkpoint
                    && let Some(cache) = projection_cache
                    && let Some(thread) = read_lock(projections).thread(&thread_id)
                    && !thread.ephemeral
                    && !cache.store(thread)
                {
                    tracing::warn!(
                        thread_id,
                        terminal = terminal_projection_checkpoint,
                        "projection cache checkpoint was not admitted"
                    );
                }
                // Publish raw chat only after the authoritative projection can hydrate the same fact.
                // If EventJournal replaces an oversized raw event with resyncRequired, the subsequent
                // hydrate therefore cannot race an older projection.
                if !deferred_chat_notification
                    && let Some(chat_notification) = chat_notification.take()
                {
                    let _ = updates.send(chat_notification);
                }
                // Chat notifications don't also coalesce a full-thread `thread.updated` snapshot for
                // every increment. Terminal subscribers receive an identity-only checkpoint.
                if let Some(turn_id) = terminal_turn_id {
                    let _ = updates.send(ConversationUpdate::TerminalCheckpoint {
                        thread_id: thread_id.clone(),
                        turn_id,
                    });
                } else if !is_chat {
                    let _ = updates.send(ConversationUpdate::ThreadChanged {
                        thread_id: thread_id.clone(),
                    });
                }
                if deferred_chat_notification
                    && let Some(chat_notification) = chat_notification.take()
                {
                    let _ = updates.send(chat_notification);
                }
            } else if projection_gaps.insert(thread_id.clone()) {
                let _ = updates.send(ConversationUpdate::ResyncRequired {
                    thread_id: thread_id.clone(),
                });
            }
            if compaction_completed {
                write_lock(compacting_threads).remove(&thread_id);
                let _ = updates.send(ConversationUpdate::CompactionChanged {
                    thread_id,
                    compacting: false,
                });
            }
            true
        }
        Ok(None) => {
            // Unknown allowlisted Runtime notifications remain forward compatible. Renderer may
            // ignore the method while still advancing its event cursor.
            if let Some(chat_notification) = chat_notification {
                let _ = updates.send(chat_notification);
            }
            true
        }
        Err(_) => {
            let _ = updates.send(ConversationUpdate::ResyncRequired {
                thread_id: chat_thread_id,
            });
            true
        }
    }
}

async fn observe_model_usage_notification(
    accumulator: &Arc<Mutex<ModelUsageAccumulator>>,
    outbox: Option<&Arc<UsageOutbox>>,
    session_barrier: &Arc<AsyncRwLock<()>>,
    retry_running: &Arc<AtomicBool>,
    retry_owner: &Arc<Mutex<UsagePersistenceRetryOwner>>,
    shutdown: &Arc<RuntimeShutdown>,
    notification: &ConversationNotification,
) {
    if shutdown.is_requested() {
        return;
    }
    let enabled_outbox = outbox.filter(|outbox| outbox.is_enabled());
    let _session = if enabled_outbox.is_some() {
        Some(session_barrier.read().await)
    } else {
        None
    };
    let drafts = {
        let mut state = mutex_lock(accumulator);
        match notification {
            ConversationNotification::ThreadStarted { thread } => {
                if let Some(model) = &thread.model {
                    state.thread_started(&thread.id, &thread.model_provider, model);
                }
            }
            ConversationNotification::ThreadSettingsUpdated {
                thread_id,
                model,
                model_provider,
                ..
            } => state.thread_model_updated(thread_id, model_provider, model),
            ConversationNotification::TurnStarted { thread_id, turn } => {
                state.turn_started(thread_id, &turn.id);
            }
            ConversationNotification::TurnCompleted { thread_id, turn } => {
                state.turn_completed(thread_id, &turn.id);
            }
            ConversationNotification::TurnError {
                thread_id,
                turn_id,
                will_retry: false,
                ..
            } => {
                state.turn_completed(thread_id, turn_id);
            }
            _ => {}
        }
        if enabled_outbox.is_some() {
            state.drain_finalized()
        } else {
            Vec::new()
        }
    };
    let Some(outbox) = enabled_outbox else {
        return;
    };
    if let Err((remaining, code)) = persist_usage_drafts(Arc::clone(outbox), drafts).await {
        mutex_lock(accumulator).restore_finalized(remaining);
        tracing::warn!(code, "model usage persistence deferred");
        spawn_usage_persistence_retry(
            Arc::clone(accumulator),
            Arc::clone(outbox),
            Arc::clone(session_barrier),
            Arc::clone(retry_running),
            Arc::clone(retry_owner),
            Arc::clone(shutdown),
        );
    }
}

async fn persist_usage_drafts(
    outbox: Arc<UsageOutbox>,
    mut drafts: Vec<ModelUsageEventDraft>,
) -> Result<(), (Vec<ModelUsageEventDraft>, &'static str)> {
    if drafts.is_empty() {
        return Ok(());
    }
    for draft in &mut drafts {
        if draft.assign_event_id().is_err() {
            return Err((drafts, "usage_outbox_random_failed"));
        }
    }
    let persisted = drafts.clone();
    match tokio::task::spawn_blocking(move || {
        let now = usage_unix_now();
        for (index, draft) in persisted.iter().cloned().enumerate() {
            if let Err(error) = outbox.enqueue_draft(draft, now) {
                return Err((index, usage_outbox_error_code(&error)));
            }
        }
        Ok(())
    })
    .await
    {
        Ok(Ok(())) => Ok(()),
        Ok(Err((index, code))) => Err((drafts[index..].to_vec(), code)),
        Err(_) => Err((drafts, "usage_outbox_worker_failed")),
    }
}

fn spawn_usage_persistence_retry(
    accumulator: Arc<Mutex<ModelUsageAccumulator>>,
    outbox: Arc<UsageOutbox>,
    session_barrier: Arc<AsyncRwLock<()>>,
    running: Arc<AtomicBool>,
    retry_owner: Arc<Mutex<UsagePersistenceRetryOwner>>,
    shutdown: Arc<RuntimeShutdown>,
) {
    let mut owner = mutex_lock(&retry_owner);
    if !owner.admission_open || shutdown.is_requested() {
        return;
    }
    if running
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }
    let worker_owner = Arc::clone(&retry_owner);
    let task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_secs(5)) => {}
                _ = shutdown.wait() => {}
            }
            if shutdown.is_requested() {
                break;
            }
            let _session = session_barrier.read().await;
            if !outbox.is_enabled() {
                mutex_lock(&accumulator).clear_session();
                break;
            }
            let drafts = mutex_lock(&accumulator).drain_finalized();
            if drafts.is_empty() {
                break;
            }
            if let Err((remaining, code)) = persist_usage_drafts(Arc::clone(&outbox), drafts).await
            {
                mutex_lock(&accumulator).restore_finalized(remaining);
                tracing::warn!(code, "model usage persistence retry deferred");
                continue;
            }
            break;
        }
        running.store(false, Ordering::Release);
        if !shutdown.is_requested()
            && outbox.is_enabled()
            && mutex_lock(&accumulator).has_finalized()
        {
            spawn_usage_persistence_retry(
                accumulator,
                outbox,
                session_barrier,
                running,
                worker_owner,
                shutdown,
            );
        }
    });
    owner.task = Some(task);
}

fn usage_unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_secs()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

pub(crate) fn usage_account_identity(status: &AccountStatusResponse) -> Option<(String, String)> {
    if !status.authenticated {
        return None;
    }
    Some((
        status.user.as_ref()?.id.clone(),
        status
            .device_id
            .clone()
            .unwrap_or_else(|| "account".to_string()),
    ))
}

#[cfg(test)]
mod usage_account_identity_tests {
    // Core usage identity mapping from a synthetic AccountStatusResponse; this module owns all
    // values, with no account service. Trigger: usage_account_identity or account schema changes.
    // Minimum: cargo test --locked -p catalyst-core-service --lib runtime_adapter::usage_account_identity_tests::better_auth_account_uses_account_scoped_usage_identity -- --exact
    // Does not prove authentication or persisted/uploaded usage attribution (runtime integration).
    use catalyst_protocol::{AccountAccessState, AccountRoleSnapshot, AccountUserSnapshot};

    use super::*;

    #[test]
    fn better_auth_account_uses_account_scoped_usage_identity() {
        let status = AccountStatusResponse {
            authenticated: true,
            code: None,
            user: Some(AccountUserSnapshot {
                id: "better-user".to_string(),
                email: "user@example.invalid".to_string(),
                name: "User".to_string(),
                role: AccountRoleSnapshot::User,
            }),
            device_id: None,
            access: Some(AccountAccessState::Active),
            capabilities: Vec::new(),
        };

        assert_eq!(
            usage_account_identity(&status),
            Some(("better-user".to_string(), "account".to_string()))
        );
    }
}

fn usage_outbox_error_code(error: &UsageOutboxError) -> &'static str {
    match error {
        UsageOutboxError::Io(_) => "usage_outbox_io_failed",
        UsageOutboxError::Sqlite(_) => "usage_outbox_database_failed",
        UsageOutboxError::Json(_) => "usage_outbox_serialization_failed",
        UsageOutboxError::InvalidData => "usage_outbox_invalid_data",
        UsageOutboxError::Random(_) => "usage_outbox_random_failed",
        UsageOutboxError::Disabled => "usage_outbox_disabled",
        UsageOutboxError::SchemaTooNew(_) => "usage_outbox_schema_too_new",
        UsageOutboxError::Migration(_) => "usage_outbox_migration_failed",
    }
}

async fn handle_server_request(
    session: &CodexRuntimeSession,
    interactions: &Mutex<InteractionRegistry>,
    state: &AtomicU8,
    updates: &broadcast::Sender<ConversationUpdate>,
    request: catalyst_codex_runtime_client::ServerRequest,
) -> bool {
    match InteractionRequest::decode(&request.method, request.params) {
        Ok(Some(interaction)) => {
            let registered = {
                let mut interactions = mutex_lock(interactions);
                if state.load(Ordering::Acquire) == STATE_READY {
                    Some(
                        interactions
                            .register(request.id.clone(), interaction, Instant::now())
                            .is_some(),
                    )
                } else {
                    None
                }
            };
            match registered {
                Some(true) => {
                    let _ = updates.send(ConversationUpdate::InteractionsChanged);
                    true
                }
                Some(false) => {
                    session.abandon_server_request(&request.id);
                    true
                }
                // A failed rejection must not kill the pump — the `closed` branch owns real transport
                // teardown; a single bad reject is only logged so later events keep flowing.
                None => {
                    let _ = session
                        .reject_server_request(request.id, -32000, "runtime is shutting down", None)
                        .await;
                    true
                }
            }
        }
        Ok(None) => {
            let _ = session
                .reject_server_request(
                    request.id,
                    -32601,
                    "unsupported server request",
                    Some(json!({ "method": request.method })),
                )
                .await;
            true
        }
        Err(_) => {
            let _ = updates.send(ConversationUpdate::ResyncRequired {
                thread_id: String::new(),
            });
            let _ = session
                .reject_server_request(
                    request.id,
                    -32602,
                    "invalid server request parameters",
                    Some(json!({ "method": request.method })),
                )
                .await;
            true
        }
    }
}

async fn expire_interactions(
    session: &CodexRuntimeSession,
    interactions: &Mutex<InteractionRegistry>,
    updates: &broadcast::Sender<ConversationUpdate>,
) -> bool {
    let expired = mutex_lock(interactions).expire(Instant::now());
    if !expired.is_empty() {
        let _ = updates.send(ConversationUpdate::InteractionsChanged);
    }
    for completed in expired {
        if session
            .respond_server_request(completed.rpc_id, completed.result)
            .await
            .is_err()
        {
            // A single stale/duplicate response (e.g. AlreadyResponded for a ghost interaction) must
            // not tear down the whole event pump — doing so strands every later notification and
            // leaves the runtime permanently degraded. Log it, ask the UI to resync, keep draining.
            tracing::warn!("failed to respond to an expired interaction; requesting resync");
            let _ = updates.send(ConversationUpdate::ResyncRequired {
                thread_id: String::new(),
            });
        }
    }
    true
}

async fn reject_all(
    session: &CodexRuntimeSession,
    interactions: &Mutex<InteractionRegistry>,
) -> bool {
    let rejected = mutex_lock(interactions).drain_rejections();
    let changed = !rejected.is_empty();
    for completed in rejected {
        let _ = session
            .respond_server_request(completed.rpc_id, completed.result)
            .await;
    }
    changed
}

fn record_conversation_notification_telemetry(
    telemetry: &RwLock<Option<Arc<dyn crate::TelemetryPort>>>,
    turn_starts: &Mutex<BTreeMap<String, Instant>>,
    notification: &ConversationNotification,
) {
    let (event_id, action, success, turn_id) = match notification {
        ConversationNotification::TurnCompleted { thread_id, turn } => (
            format!("conversation-turn-completed:{}:{}", thread_id, turn.id),
            crate::telemetry::TelemetryAction::TurnCompleted,
            true,
            Some(turn.id.clone()),
        ),
        ConversationNotification::TurnError {
            thread_id,
            turn_id,
            will_retry: false,
            ..
        } => (
            format!("conversation-turn-failed:{thread_id}:{turn_id}"),
            crate::telemetry::TelemetryAction::TurnFailed,
            false,
            Some(turn_id.clone()),
        ),
        _ => return,
    };
    let duration_ms = turn_id.and_then(|id| {
        mutex_lock(turn_starts)
            .remove(&id)
            .map(|started| started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64)
    });
    let Some(telemetry) = read_lock(telemetry).clone() else {
        return;
    };
    let event = crate::telemetry::ProductTelemetryEvent::typed(
        crate::telemetry::TelemetryModule::Conversation,
        action,
        event_id,
        success,
        duration_ms,
        None,
    );
    tokio::spawn(async move {
        telemetry.record(event).await;
    });
}

fn notification_thread_id(notification: &ConversationNotification) -> String {
    match notification {
        ConversationNotification::ThreadStarted { thread } => thread.id.clone(),
        ConversationNotification::ThreadSettingsUpdated { thread_id, .. }
        | ConversationNotification::TurnStarted { thread_id, .. }
        | ConversationNotification::ItemStarted { thread_id, .. }
        | ConversationNotification::AgentMessageDelta { thread_id, .. }
        | ConversationNotification::PlanDelta { thread_id, .. }
        | ConversationNotification::CommandOutputDelta { thread_id, .. }
        | ConversationNotification::TerminalInteraction { thread_id, .. }
        | ConversationNotification::FilePatchUpdated { thread_id, .. }
        | ConversationNotification::McpProgress { thread_id, .. }
        | ConversationNotification::ReasoningSummaryDelta { thread_id, .. }
        | ConversationNotification::ReasoningContentDelta { thread_id, .. }
        | ConversationNotification::ItemCompleted { thread_id, .. }
        | ConversationNotification::TurnCompleted { thread_id, .. }
        | ConversationNotification::ThreadCompacted { thread_id, .. }
        | ConversationNotification::ThreadNameUpdated { thread_id, .. }
        | ConversationNotification::ThreadArchived { thread_id }
        | ConversationNotification::ThreadUnarchived { thread_id }
        | ConversationNotification::TokenUsageUpdated { thread_id, .. }
        | ConversationNotification::TurnError { thread_id, .. } => thread_id.clone(),
    }
}

fn read_lock<T>(lock: &RwLock<T>) -> std::sync::RwLockReadGuard<'_, T> {
    lock.read().unwrap_or_else(|error| error.into_inner())
}

fn write_lock<T>(lock: &RwLock<T>) -> std::sync::RwLockWriteGuard<'_, T> {
    lock.write().unwrap_or_else(|error| error.into_inner())
}

fn map_turn_input(input: TurnInputSnapshot) -> TurnInputView {
    TurnInputView {
        client_request_id: input.client_request_id,
        attachments: input
            .attachments
            .into_iter()
            .map(map_turn_attachment)
            .collect(),
    }
}

fn map_turn_attachment(
    attachment: catalyst_protocol::TurnAttachmentSnapshot,
) -> TurnAttachmentView {
    TurnAttachmentView {
        name: attachment.name,
        path: attachment.path,
        kind: match attachment.kind {
            TurnAttachmentKindSnapshot::File => TurnAttachmentKindView::File,
            TurnAttachmentKindSnapshot::Image => TurnAttachmentKindView::Image,
        },
        entry_kind: match attachment.entry_kind {
            TurnAttachmentEntryKindSnapshot::File => TurnAttachmentEntryKindView::File,
            TurnAttachmentEntryKindSnapshot::Directory => TurnAttachmentEntryKindView::Directory,
        },
        files: attachment
            .files
            .into_iter()
            .map(map_turn_attachment)
            .collect(),
    }
}

fn mutex_lock<T>(lock: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    lock.lock().unwrap_or_else(|error| error.into_inner())
}

fn mark_degraded(state: &AtomicU8, updates: &broadcast::Sender<ConversationUpdate>) {
    if state.swap(STATE_DEGRADED, Ordering::AcqRel) != STATE_DEGRADED {
        let _ = updates.send(ConversationUpdate::StateChanged(RuntimeState::Degraded));
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RuntimeState {
    Ready,
    Degraded,
}

#[derive(Clone, Debug, PartialEq)]
pub enum ConversationUpdate {
    ThreadChanged {
        thread_id: String,
    },
    TerminalCheckpoint {
        thread_id: String,
        turn_id: String,
    },
    ThreadArchived {
        thread_id: String,
    },
    ThreadUnarchived {
        thread_id: String,
    },
    CompactionChanged {
        thread_id: String,
        compacting: bool,
    },
    ContextUsageChanged {
        thread_id: String,
        usage: ContextUsageResource,
    },
    AccountUsageChanged {
        account_epoch: u64,
        usage: AccountUsageResource,
    },
    ResyncRequired {
        thread_id: String,
    },
    InteractionsChanged,
    StateChanged(RuntimeState),
    /// A raw Agent Runtime chat notification forwarded verbatim to the frontend, mirroring the official
    /// Codex desktop's `broadcastToWindows({type:'mcp-notification', method, params})`. The frontend
    /// folds these incrementally (turn/item deltas, `error`) instead of reconciling `thread.updated`
    /// snapshots. Full snapshots remain for seed and explicit non-terminal thread changes; terminal
    /// checkpoints carry only thread identity.
    ChatNotification {
        method: String,
        params: serde_json::Value,
    },
}

pub(crate) fn map_account_usage(metrics: AccountStatusMetricsSnapshot) -> AccountUsageResource {
    let map_window = |window: catalyst_protocol::RateLimitWindowSnapshot| RateLimitWindowResource {
        used_percent: window.used_percent,
        window_duration_mins: window.window_duration_mins,
        resets_at: window.resets_at,
    };
    AccountUsageResource {
        rate_limits: RateLimitStatusResource::Available {
            primary: metrics.rate_limits.primary.map(map_window),
            secondary: metrics.rate_limits.secondary.map(map_window),
        },
        token_usage: TokenUsageStatusResource::Available {
            lifetime_tokens: metrics.token_usage.lifetime_tokens,
            daily_usage_buckets: metrics.token_usage.daily_usage_buckets.map(|buckets| {
                buckets
                    .into_iter()
                    .map(|bucket| TokenUsageDailyBucketResource {
                        start_date: bucket.start_date,
                        tokens: bucket.tokens,
                    })
                    .collect()
            }),
        },
        points: match metrics.points {
            catalyst_protocol::AccountQuotaStatusSnapshot::Available {
                remaining_points,
                granted_points,
                resets_at,
            } => PointsUsageStatusResource::Available {
                remaining_points,
                granted_points,
                resets_at,
            },
            catalyst_protocol::AccountQuotaStatusSnapshot::Unavailable => {
                PointsUsageStatusResource::Unavailable
            }
        },
    }
}

pub(crate) const fn default_auto_compact_limit(context_window: i64) -> i64 {
    context_window.saturating_mul(9) / 10
}

fn context_usage_for_window(
    current: ContextUsageResource,
    auto_compact_enabled: bool,
    configured_limit: Option<i64>,
    context_window: Option<i64>,
) -> ContextUsageResource {
    let native_limit = context_window.map(default_auto_compact_limit);
    let auto_compact_scope_limit = if auto_compact_enabled {
        match (native_limit, configured_limit) {
            (Some(native), Some(configured)) => Some(native.min(configured)),
            (native, configured) => native.or(configured),
        }
    } else {
        None
    };
    ContextUsageResource {
        active_context_tokens: current.active_context_tokens,
        auto_compact_scope_tokens: current.auto_compact_scope_tokens,
        auto_compact_scope_limit,
        full_context_window_limit: context_window,
        tokens_until_compaction: tokens_until_compaction(
            auto_compact_scope_limit,
            current.auto_compact_scope_tokens,
            context_window,
            current.active_context_tokens,
        ),
    }
}

fn tokens_until_compaction(
    auto_compact_scope_limit: Option<i64>,
    auto_compact_scope_tokens: i64,
    full_context_window_limit: Option<i64>,
    active_context_tokens: i64,
) -> Option<i64> {
    let auto_remaining =
        auto_compact_scope_limit.map(|limit| limit.saturating_sub(auto_compact_scope_tokens));
    let full_context_remaining =
        full_context_window_limit.map(|limit| limit.saturating_sub(active_context_tokens));
    match (auto_remaining, full_context_remaining) {
        (Some(auto), Some(full_context)) => Some(auto.min(full_context).max(0)),
        (Some(auto), None) => Some(auto.max(0)),
        (None, Some(full_context)) => Some(full_context.max(0)),
        (None, None) => None,
    }
}

#[derive(Debug, Error)]
pub enum RuntimeError {
    #[error("conversation Agent Runtime session failed")]
    Session(#[from] SessionError),
    #[error("conversation interaction failed")]
    Interaction(#[from] InteractionError),
    #[error("conversation runtime is degraded")]
    Degraded,
    #[error("conversation projection is unavailable")]
    ProjectionUnavailable,
    #[error("conversation thread is not loaded")]
    UnknownThread,
    #[error("account changed while usage was loading")]
    AccountChanged,
    #[error("thread history request is invalid")]
    HistoryRequestInvalid,
    #[error("thread history cursor is invalid")]
    HistoryCursorInvalid,
    #[error("Catalyst points are exhausted")]
    PointsExhausted,
    #[error("Catalyst points are temporarily unavailable")]
    QuotaUnavailable,
}

#[cfg(test)]
mod runtime_shutdown_tests {
    // Core owner lifecycle: close retry admission, join an already-started writer, and retain
    // shutdown for both late waiters. Each case owns shutdown state/channel; dropping the writer
    // release sender also unblocks the worker on assertion failure. No SQLite or Runtime process.
    // Trigger: retry ownership or shutdown signaling changes; select the affected full case name.
    // Minimum: cargo test --locked -p catalyst-core-service --lib runtime_adapter::runtime_shutdown_tests::<case> -- --exact
    // Command/collection rules: 320. Does not prove real SQLite busy retry or event-pump integration.
    use std::time::Duration;

    use super::RuntimeShutdown;

    #[tokio::test]
    async fn shutdown_closes_retry_admission_and_joins_the_started_writer() {
        use super::{UsagePersistenceRetryOwner, close_usage_retry_and_wait};
        use std::future::{Future, poll_fn};
        use std::sync::{
            Arc, Mutex,
            atomic::{AtomicBool, Ordering},
        };
        use std::task::Poll;

        let shutdown = RuntimeShutdown::default();
        let finished = Arc::new(AtomicBool::new(false));
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let completed = Arc::clone(&finished);
        let writer = tokio::task::spawn_blocking(move || {
            let _ = entered_tx.send(());
            let _ = release_rx.blocking_recv();
            completed.store(true, Ordering::Release);
        });
        let owner = Mutex::new(UsagePersistenceRetryOwner {
            admission_open: true,
            task: Some(writer),
        });
        tokio::time::timeout(Duration::from_secs(2), entered_rx)
            .await
            .unwrap()
            .unwrap();
        let mut closing = Box::pin(close_usage_retry_and_wait(&owner, &shutdown));
        assert!(
            poll_fn(|cx| Poll::Ready(closing.as_mut().poll(cx)))
                .await
                .is_pending()
        );
        assert!(shutdown.is_requested());
        assert!(!owner.lock().unwrap().admission_open);
        assert!(owner.lock().unwrap().task.is_none());
        assert!(!finished.load(Ordering::Acquire));
        release_tx.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(2), closing)
            .await
            .unwrap();
        assert!(finished.load(Ordering::Acquire));
    }

    #[tokio::test]
    async fn request_is_observed_by_two_waiters_registered_after_the_store() {
        let shutdown = RuntimeShutdown::default();
        assert!(!shutdown.is_requested());

        // Reproduce both the event-pump and persistence-retry race windows: each has observed
        // `false`, but neither has registered its waiter when shutdown is published.
        shutdown.request();

        tokio::time::timeout(Duration::from_millis(50), async {
            tokio::join!(shutdown.wait(), shutdown.wait());
        })
        .await
        .expect("terminal shutdown state must be retained independently for both late waiters");
        assert!(shutdown.is_requested());
    }
}

#[cfg(test)]
mod projection_cache_restore_tests {
    // Core cache merge preserves a newer projection while restoring missing cached fields.
    // Fixture owner: this module's independent in-memory ProjectionStore/ThreadView values.
    // Trigger: cached projection merge changes. Minimum: cargo test --locked -p catalyst-core-service --lib runtime_adapter::projection_cache_restore_tests::cache_restore_merges_into_projection_updated_during_load -- --exact
    // Does not prove cache IO or Runtime read ordering; runtime integration owns those paths.
    use super::restore_cached_projection_into_latest;
    use catalyst_projections::{ProjectionStore, ThreadView};

    fn thread(preview: &str, reasoning_effort: Option<&str>) -> ThreadView {
        ThreadView {
            id: "thread-1".to_string(),
            name: None,
            preview: preview.to_string(),
            ephemeral: false,
            model_provider: "catalyst".to_string(),
            model: Some("model".to_string()),
            reasoning_effort: reasoning_effort.map(str::to_string),
            cwd: "/workspace".to_string(),
            thread_source: None,
            updated_at: None,
            recency_at: None,
            turns: Vec::new(),
        }
    }

    #[test]
    fn cache_restore_merges_into_projection_updated_during_load() {
        let captured_before_load = thread("before-load", None);
        let latest = thread("latest", None);
        let cached = thread("cached", Some("high"));
        let mut projections = ProjectionStore::default();
        projections.replace_view(captured_before_load);

        projections.replace_view(latest);
        restore_cached_projection_into_latest(&mut projections, "thread-1", cached);

        let restored = projections.thread("thread-1").unwrap();
        assert_eq!(restored.preview, "latest");
        assert_eq!(restored.reasoning_effort.as_deref(), Some("high"));
    }
}

#[cfg(test)]
mod account_usage_refresh_tests {
    // Core context-window reprojection and refresh owner/epoch handoff invariants; fixture owner
    // is this module, with independent resource values/coordinator state and no RPC or database.
    // Trigger: context usage math or refresh coordinator changes; choose the named behavior.
    // Minimum: cargo test --locked -p catalyst-core-service --lib runtime_adapter::account_usage_refresh_tests::<case> -- --exact
    // Full case names/collection follow 320. Does not prove notification/RPC integration or upload.
    use catalyst_local_api::ContextUsageResource;

    use super::{AccountUsageRefreshCoordinator, context_usage_for_window};

    #[test]
    fn model_switch_reprojects_context_window_and_compaction_remaining_immediately() {
        let current = ContextUsageResource {
            active_context_tokens: 42_000,
            auto_compact_scope_tokens: 42_000,
            auto_compact_scope_limit: Some(90_000),
            full_context_window_limit: Some(100_000),
            tokens_until_compaction: Some(48_000),
        };

        let switched = context_usage_for_window(current, true, None, Some(1_000_000));

        assert_eq!(switched.active_context_tokens, 42_000);
        assert_eq!(switched.full_context_window_limit, Some(1_000_000));
        assert_eq!(switched.auto_compact_scope_limit, Some(900_000));
        assert_eq!(switched.tokens_until_compaction, Some(858_000));
    }

    #[test]
    fn pending_epoch_and_generation_change_as_one_coherent_invalidation() {
        let mut coordinator = AccountUsageRefreshCoordinator::default();
        let owner = coordinator
            .invalidate(7)
            .expect("first invalidation owns worker");
        let old = coordinator
            .take_pending_or_release(owner)
            .expect("current owner")
            .expect("old request");

        assert!(coordinator.invalidate(8).is_none());
        assert!(!coordinator.can_commit(owner, old));
        let next = coordinator
            .take_pending_or_release(owner)
            .expect("same owner handoff")
            .expect("new request");
        assert_eq!(next.account_epoch, 8);
        assert!(next.generation > old.generation);
    }

    #[test]
    fn stale_owner_cannot_release_a_new_owner_after_handoff() {
        let mut coordinator = AccountUsageRefreshCoordinator::default();
        let old_owner = coordinator.invalidate(1).expect("old owner");
        coordinator
            .take_pending_or_release(old_owner)
            .expect("old pending");
        assert_eq!(
            coordinator.take_pending_or_release(old_owner),
            Ok(None),
            "old owner releases exactly once"
        );

        let new_owner = coordinator.invalidate(2).expect("new owner");
        assert_ne!(new_owner, old_owner);
        assert!(coordinator.take_pending_or_release(old_owner).is_err());
        let pending = coordinator
            .take_pending_or_release(new_owner)
            .expect("new owner remains installed")
            .expect("new pending request remains intact");
        assert_eq!(pending.account_epoch, 2);
    }
}

#[cfg(test)]
mod artifact_capability_tests {
    use super::CodexConversationRuntime;
    use catalyst_codex_runtime_client::{CodexRuntimeSession, RpcConnection, SessionConfig};
    use catalyst_protocol::{DesktopArchitecture, DesktopPlatform, ProtocolIdentity};
    use serde_json::{Value, json};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    // A real Runtime session consumes each JSON handshake; this proves the
    // adapter does not infer the new capture format from either older flag.
    #[tokio::test]
    async fn calculation_evidence_requires_all_three_negotiated_flags() {
        for mask in 0..8 {
            let identity = ProtocolIdentity::pinned();
            let (client_io, server_io) = tokio::io::duplex(16 * 1024);
            let (client_read, client_write) = tokio::io::split(client_io);
            let (server_read, mut server_write) = tokio::io::split(server_io);
            let (client, events) = RpcConnection::from_io(client_read, client_write);
            let pending = tokio::spawn(CodexRuntimeSession::initialize(
                client,
                SessionConfig::new(
                    "test",
                    DesktopPlatform::Macos,
                    DesktopArchitecture::Arm64,
                    vec![],
                ),
            ));
            let mut lines = BufReader::new(server_read).lines();
            let initialize: Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            server_write
                .write_all(
                    format!(
                        "{}\n",
                        json!({"id": initialize["id"], "result": {"userAgent": "test"}})
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            let _initialized = lines.next_line().await.unwrap().unwrap();
            let handshake: Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            let mut capabilities = vec!["nativeCodexThreads", "catalystPrivateRpc"];
            for (bit, flag) in [
                (1, "completedArtifactCaptureV1"),
                (2, "inlineEvidenceLinksV1"),
                (4, "calculationEvidenceV1"),
            ] {
                if mask & bit != 0 {
                    capabilities.push(flag);
                }
            }
            server_write
                .write_all(
                    format!(
                        "{}\n",
                        json!({"id": handshake["id"], "result": {
                            "appServerVersion": identity.catalyst_package_version,
                            "codexRevision": identity.codex_revision,
                            "minimumProtocolVersion": identity.private_protocol_version,
                            "maximumProtocolVersion": identity.private_protocol_version,
                            "capabilities": capabilities,
                            "schemaDigest": identity.schema_digest,
                        }})
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            let runtime = CodexConversationRuntime::new(pending.await.unwrap().unwrap(), events);
            assert_eq!(runtime.supports_completed_artifact_capture(), mask & 1 != 0);
            assert_eq!(runtime.supports_inline_evidence_links(), mask & 3 == 3);
            assert_eq!(runtime.supports_calculation_evidence(), mask == 7);
        }
    }
}

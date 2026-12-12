// Boundary: Workbench desktop Core startup; assembles owner-scoped Local Backend resources and
// serves the authenticated local API without owning product workflow policy.

mod runtime_diagnostics;

use runtime_diagnostics::{runtime_diagnostics, runtime_request_observer};

use std::io::Write;
use std::net::SocketAddr;
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use catalyst_codex_runtime_client::CodexRuntimeCommand;
use catalyst_ppt_pro::PptProStore;
use migration_support::escape;

use catalyst_local_api::{
    API_VERSION, ApiState, CapabilityToken, EventJournal, EventJournalLimits, LoopbackServer,
    MeetingTranscriptionPort, RequestAuthenticator, StdioBootstrap, StdioDiagnosticRelayEvent,
    serve_stdio,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::io::AsyncReadExt;

use crate::startup_progress::{StartupProgress, StartupStage};
use crate::{
    AccountOwnerRegistry, AccountOwnerRegistryError, ConversationWorkspaceStore,
    DEFAULT_LOCAL_ACCOUNT_ID, EventBridge, FileSettingsStore, FileTodoService,
    LocalBackendLocalProfilePort, LocalBackendMeetingTranscriptionPort, LocalBackendService,
    MeetingRuntime, MeetingRuntimeError, MeetingTranscriptionCoordinator, ServiceError,
    meeting_root_from_selected_channel, resolve_startup_local_account,
};

const EVENT_JOURNAL_CAPACITY: usize = 2048;
// Must not exceed Renderer DEFAULT_EVENT_QUEUE_BUDGET.maxBytes. Oversized producer events are
// replaced with a sequence-bearing resync marker before crossing the desktop process boundary.
const MAX_EVENT_ENVELOPE_BYTES: usize = 4 * 1024 * 1024;
const MAX_RETAINED_EVENT_BYTES: usize = 64 * 1024 * 1024;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarBootstrap {
    api_version: String,
    address: SocketAddr,
    service_instance_id: String,
    capability_token: String,
}

impl SidecarBootstrap {
    pub fn api_version(&self) -> &str {
        &self.api_version
    }

    pub fn address(&self) -> SocketAddr {
        self.address
    }

    pub fn capability_token(&self) -> &str {
        &self.capability_token
    }

    pub fn service_instance_id(&self) -> &str {
        &self.service_instance_id
    }
}

/// Renderer-facing transport for the local API.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Default)]
pub enum Transport {
    /// Loopback TCP HTTP+WS server (legacy renderer client).
    #[default]
    Tcp,
    /// stdio JSON-RPC brokered by the Electron main process (full-stdio alignment).
    Stdio,
}

pub struct ServeOptions {
    pub codex_runtime: CodexRuntimeCommand,
    pub settings_file: PathBuf,
    pub selected_channel_dir: PathBuf,
    pub conversation_workspace_root: PathBuf,
    pub ppt_pro_dir: PathBuf,
    pub selected_channel_server_url: String,
    pub selected_channel_rss_server_url: String,
    pub research_repository_dir: PathBuf,
    pub transfer_station_dir: PathBuf,
    pub origins: Vec<String>,
    pub shutdown_on_stdin_eof: bool,
    pub transport: Transport,
    pub product_account_authority: ProductAccountAuthorityMode,
}

/// Owns every resource acquired by the Local Backend composition root.
///
/// Resources are installed as startup progresses and are always released in dependency-reverse
/// order, whether startup fails midway or the renderer-facing server exits normally.
struct ServeResources {
    event_bridge: Option<EventBridge>,
    runtime_diagnostics_task: Option<tokio::task::JoinHandle<()>>,
    meeting_runtime: Option<MeetingRuntime>,
    meeting_transcription: Option<Arc<LocalBackendMeetingTranscriptionPort>>,
    service: Option<LocalBackendService>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ServeShutdownPhase {
    EventBridge,
    MeetingRuntime,
    MeetingTranscription,
    RuntimeDiagnostics,
    Service,
}

const SERVE_SHUTDOWN_ORDER: [ServeShutdownPhase; 5] = [
    ServeShutdownPhase::EventBridge,
    ServeShutdownPhase::MeetingRuntime,
    ServeShutdownPhase::MeetingTranscription,
    ServeShutdownPhase::RuntimeDiagnostics,
    ServeShutdownPhase::Service,
];

impl ServeResources {
    fn new(service: LocalBackendService) -> Self {
        Self {
            event_bridge: None,
            runtime_diagnostics_task: None,
            meeting_runtime: None,
            meeting_transcription: None,
            service: Some(service),
        }
    }

    fn install_event_bridge(&mut self, event_bridge: EventBridge) {
        self.event_bridge = Some(event_bridge);
    }

    async fn shutdown(mut self) -> Result<(), ServiceError> {
        let mut result = Ok(());
        for phase in SERVE_SHUTDOWN_ORDER {
            match phase {
                ServeShutdownPhase::EventBridge => {
                    if let Some(event_bridge) = self.event_bridge.take() {
                        event_bridge.shutdown().await;
                    }
                }
                ServeShutdownPhase::MeetingRuntime => {
                    if let Some(meeting_runtime) = self.meeting_runtime.take() {
                        meeting_runtime.shutdown().await;
                    }
                }
                ServeShutdownPhase::MeetingTranscription => {
                    if let Some(meeting_transcription) = self.meeting_transcription.take() {
                        meeting_transcription.shutdown().await;
                    }
                }
                ServeShutdownPhase::RuntimeDiagnostics => {
                    if let Some(runtime_diagnostics_task) = self.runtime_diagnostics_task.take() {
                        runtime_diagnostics_task.abort();
                        let _ = runtime_diagnostics_task.await;
                    }
                }
                ServeShutdownPhase::Service => {
                    if let Some(service) = self.service.take() {
                        result = service.shutdown().await;
                    }
                }
            }
        }
        result
    }

    async fn rollback_startup(self, primary: ServeError) -> ServeError {
        match self.shutdown().await {
            Ok(()) => primary,
            Err(cleanup) => {
                // Cleanup failure means the Runtime process ownership is unknown. Preserve the
                // startup cause in diagnostics, but surface cleanup as the fatal return value so
                // the caller cannot treat rollback as complete.
                tracing::error!(
                    code = "local_backend_startup_rollback_failed",
                    primary_error = %primary,
                    cleanup_error = %cleanup,
                    process_ownership = "unknown",
                    "Local Backend startup failed and resource cleanup also failed"
                );
                ServeError::Service(cleanup)
            }
        }
    }
}

impl Deref for ServeResources {
    type Target = LocalBackendService;

    fn deref(&self) -> &Self::Target {
        self.service
            .as_ref()
            .expect("service resource is installed")
    }
}

impl DerefMut for ServeResources {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.service
            .as_mut()
            .expect("service resource is installed")
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProductAccountAuthorityMode {
    Live,
    #[cfg(feature = "mock-product-account")]
    Mock,
}

pub async fn run_serve(options: ServeOptions) -> Result<(), ServeError> {
    #[cfg(feature = "mock-product-account")]
    if options.product_account_authority == ProductAccountAuthorityMode::Mock
        && options.transport != Transport::Stdio
    {
        return Err(ServeError::MockProductAccountTransport);
    }
    #[cfg(feature = "mock-product-account")]
    if options.product_account_authority == ProductAccountAuthorityMode::Mock
        && !mock_product_account_data_root_is_isolated(&options.settings_file)
    {
        return Err(ServeError::MockProductAccountDataRoot);
    }
    let owner_data_root = options.settings_file.parent().map(Path::to_path_buf);
    let startup = StartupProgress::new(options.transport == Transport::Stdio);
    let (runtime_request_observer, runtime_request_observations, runtime_observer_loss) =
        runtime_request_observer(options.transport);
    let runtime_diagnostic_export = runtime_request_observer.clone();
    let service_instance_id = CapabilityToken::generate()?.bootstrap_secret();
    let capability = CapabilityToken::generate()?;
    let capability_token = capability.bootstrap_secret();
    let desktop_host_capability = (options.transport == Transport::Stdio)
        .then(CapabilityToken::generate)
        .transpose()?;
    let desktop_host_capability_token = desktop_host_capability
        .as_ref()
        .map(CapabilityToken::bootstrap_secret);
    // Dev / gradual-rollout switch: CATALYST_DISABLE_PROJECTION_CACHE turns off the on-disk projection
    // cache entirely (the runtime already accepts an Option). Used to verify whether codex-native
    // resume alone preserves reasoning/tool cards — the decision point for removing this layer. One env
    // var, fully reversible (unset to restore).
    let projection_cache = if std::env::var_os("CATALYST_DISABLE_PROJECTION_CACHE").is_some() {
        None
    } else {
        Some(projection_cache_from_selected_channel(
            &options.selected_channel_dir,
        ))
    };
    let usage_database = usage_database_from_settings(&options.settings_file);
    let account_authority_file = account_authority_file_from_settings(&options.settings_file);
    // Taken before the command moves into the service: the meeting transcription
    // launcher needs the very supervisor the host resolved, not one guessed from
    // the core executable's directory.
    let meeting_process_supervisor = options
        .codex_runtime
        .process_supervisor()
        .map(Path::to_path_buf);
    let startup_meeting_root = meeting_root_from_selected_channel(&options.selected_channel_dir);
    let codex_runtime = if options.product_account_authority == ProductAccountAuthorityMode::Live {
        if let Some(data_root) = owner_data_root.as_deref() {
            let resolved = resolve_startup_local_account(data_root, &startup_meeting_root);
            tracing::info!(
                account_id = %resolved.account_id,
                selection_mode = ?resolved.selection_mode,
                discovered_profiles = resolved.discovered_count,
                "resolved local profile for open-source runtime"
            );
            options
                .codex_runtime
                .with_local_account_id(resolved.account_id)
        } else {
            options.codex_runtime
        }
    } else {
        options.codex_runtime
    };
    let service = LocalBackendService::start_command_with_ppt_pro_data_paths_progress_and_observer(
        codex_runtime,
        projection_cache,
        Some(options.conversation_workspace_root.clone()),
        Some(usage_database),
        None,
        Some(account_authority_file),
        options.product_account_authority,
        &startup,
        runtime_request_observer,
    )
    .await?;
    let mut service = ServeResources::new(service);
    let (runtime_diagnostics, runtime_diagnostic_export, runtime_diagnostics_task) =
        runtime_diagnostics(
            runtime_request_observations,
            runtime_observer_loss,
            runtime_diagnostic_export,
        );
    service.runtime_diagnostics_task = runtime_diagnostics_task;
    let journal = EventJournal::with_limits(
        &service_instance_id,
        EVENT_JOURNAL_CAPACITY,
        EventJournalLimits::new(MAX_EVENT_ENVELOPE_BYTES, MAX_RETAINED_EVENT_BYTES),
    );
    let command_port = service.command_port();
    command_port.configure_ppt_pro_root(options.ppt_pro_dir.clone());
    let authority_degraded = command_port.account_authority_degraded();
    if command_port.started_with_degraded_authority() {
        let owner_mount =
            match degraded_owner_mount(owner_data_root.as_deref(), service.active_account_id()) {
                Ok(owner_mount) => owner_mount,
                Err(error) => {
                    let primary = error.into();
                    return Err(service.rollback_startup(primary).await);
                }
            };
        if let Some((data_root, account_id)) = owner_mount {
            let registry = match AccountOwnerRegistry::open_read_only_in_data_root(data_root) {
                Ok(registry) => Arc::new(registry),
                Err(error) => {
                    let primary = error.into();
                    return Err(service.rollback_startup(primary).await);
                }
            };
            let owner = match registry.resolve_existing_owner_for_degraded(account_id) {
                Ok(Some(owner)) => owner,
                Ok(None) => {
                    let primary = AccountOwnerRegistryError::InvalidData.into();
                    return Err(service.rollback_startup(primary).await);
                }
                Err(error) => {
                    let primary = error.into();
                    return Err(service.rollback_startup(primary).await);
                }
            };
            if let Err(error) = command_port.mount_degraded_account_owner_registry(registry, owner)
            {
                let primary = error.into();
                return Err(service.rollback_startup(primary).await);
            }
        }
        let mut state = ApiState::new(
            RequestAuthenticator::new(capability, options.origins),
            service.bootstrap_snapshot(&service_instance_id),
            service.initial_snapshot(),
            journal,
        )
        .with_command_port(command_port)
        .with_product_authority_degraded(authority_degraded.clone());
        if let Some(desktop_host_capability) = desktop_host_capability {
            state = state.with_desktop_host_authenticator(RequestAuthenticator::new(
                desktop_host_capability,
                std::iter::empty::<String>(),
            ));
        }
        return serve_degraded_account_authority(
            service,
            state,
            options.transport,
            options.shutdown_on_stdin_eof,
            service_instance_id,
            capability_token,
            desktop_host_capability_token,
            runtime_diagnostics,
            runtime_diagnostic_export,
            &startup,
        )
        .await;
    }
    let Some(data_root) = owner_data_root else {
        let primary = AccountOwnerRegistryError::InvalidInput.into();
        return Err(service.rollback_startup(primary).await);
    };
    let registry = match AccountOwnerRegistry::open_in_data_root(&data_root) {
        Ok(registry) => Arc::new(registry),
        Err(error) => {
            let primary = error.into();
            return Err(service.rollback_startup(primary).await);
        }
    };
    if let Err(error) = command_port
        .initialize_account_owner_registry(registry)
        .await
    {
        let primary = error.into();
        return Err(service.rollback_startup(primary).await);
    }
    if let Some((ppt_owner, legacy_owner_matches)) = command_port.active_ppt_owner_context() {
        match PptProStore::open_for_owner(options.ppt_pro_dir.clone(), ppt_owner) {
            Ok(store) => {
                let backfill = if legacy_owner_matches {
                    store.backfill_legacy_owner().await.map(|_| ())
                } else {
                    Ok(())
                };
                if let Err(error) = backfill {
                    tracing::warn!(
                        code = "ppt_pro_legacy_owner_unavailable",
                        ?error,
                        "PPT Pro is disabled because legacy ownership could not be established"
                    );
                } else {
                    command_port.replace_ppt_pro_store(Some(Arc::new(store)));
                }
            }
            Err(error) => tracing::warn!(
                code = "ppt_pro_owner_store_unavailable",
                ?error,
                "PPT Pro owner storage is unavailable"
            ),
        }
    }
    // Unreadable stores stay in place until the desktop host supplies one user-confirmed domain.
    // Approved recovery moves only that domain aside and reports the retained location.
    let mut quarantined_stores: Vec<escape::QuarantinedStore> = Vec::new();
    startup.emit(StartupStage::Settings);
    let settings_file = options.settings_file.clone();
    let settings_artifacts = json_store_artifacts(&settings_file);
    let settings_open = if local_store_recovery_approved("settings") {
        escape::open_or_quarantine_async(&data_root, "settings", &settings_artifacts, || {
            FileSettingsStore::open(settings_file.clone())
        })
        .await
    } else {
        FileSettingsStore::open(settings_file.clone())
            .await
            .map(|settings| (settings, None))
    };
    let settings = match settings_open {
        Ok((settings, quarantined)) => {
            quarantined_stores.extend(quarantined);
            std::sync::Arc::new(settings)
        }
        Err(error) => {
            report_local_store_recovery_required("settings");
            escape::try_record_unavailable(&data_root, "settings", &settings_artifacts);
            let primary = error.into();
            return Err(service.rollback_startup(primary).await);
        }
    };
    let todos_file = data_root.join("todos-v1.json");
    let todos_artifacts = json_store_artifacts(&todos_file);
    let todos_recovery_approved = local_store_recovery_approved("todos");
    let todos_open = if todos_recovery_approved {
        escape::open_or_quarantine(&data_root, "todos", &todos_artifacts, || {
            FileTodoService::open(todos_file.clone(), service.runtime().clone())
        })
    } else {
        FileTodoService::open(todos_file.clone(), service.runtime().clone())
            .map(|todos| (todos, None))
    };
    let todos = match classify_optional_store_open(todos_recovery_approved, todos_open) {
        OptionalStoreOpen::Opened((todos, quarantined)) => {
            quarantined_stores.extend(quarantined);
            Some(Arc::new(todos))
        }
        OptionalStoreOpen::RecoveryFailed(error) => {
            report_local_store_recovery_required("todos");
            escape::try_record_unavailable(&data_root, "todos", &todos_artifacts);
            return Err(service.rollback_startup(error.into()).await);
        }
        OptionalStoreOpen::Unavailable(error) => {
            report_local_store_recovery_required("todos");
            escape::try_record_unavailable(&data_root, "todos", &todos_artifacts);
            tracing::warn!(
                code = "todos_storage_unavailable",
                internal_error = ?error,
                "todos are unavailable because their storage could not be opened"
            );
            None
        }
    };
    let mut state = ApiState::new(
        RequestAuthenticator::new(capability, options.origins),
        service.bootstrap_snapshot(&service_instance_id),
        service.initial_snapshot(),
        journal,
    )
    .with_command_port(command_port.clone())
    .with_account_mutation_lease_port(command_port.clone())
    .with_product_authority_degraded(authority_degraded.clone())
    .with_settings_port(settings)
    .with_data_root(data_root.clone());
    if let Some(todos) = todos {
        state = state.with_todo_port(todos);
    }
    #[cfg(feature = "mock-product-account")]
    if options.product_account_authority == ProductAccountAuthorityMode::Mock {
        escape::try_record_quarantine(&data_root, &quarantined_stores);
        state = state.with_mock_product_account_control(command_port.clone());
        if let Some(desktop_host_capability) = desktop_host_capability {
            state = state.with_desktop_host_authenticator(RequestAuthenticator::new(
                desktop_host_capability,
                std::iter::empty::<String>(),
            ));
        }
        return serve_local_only_mock_product_account(
            service,
            state,
            service_instance_id,
            capability_token,
            desktop_host_capability_token,
            runtime_diagnostics,
            runtime_diagnostic_export,
            &startup,
        )
        .await;
    }
    state = state
        .with_desktop_browser_authority_port(command_port.clone())
        .with_ppt_pro_port(command_port);
    if let Some(desktop_host_capability) = desktop_host_capability {
        state = state.with_desktop_host_authenticator(RequestAuthenticator::new(
            desktop_host_capability,
            std::iter::empty::<String>(),
        ));
    }
    let meeting_root =
        meeting_transcription_root_from_selected_channel(&options.selected_channel_dir);
    service.meeting_transcription = match LocalBackendMeetingTranscriptionPort::from_environment(
        meeting_root,
        state.clone(),
        meeting_process_supervisor,
    ) {
        Ok(port) => Some(std::sync::Arc::new(port)),
        Err(error) => {
            tracing::warn!(
                code = error.code(),
                "development meeting transcription is unavailable"
            );
            None
        }
    };
    let meeting_transcription_coordinator = service.meeting_transcription.as_ref().map(|meeting| {
        let raw: std::sync::Arc<dyn MeetingTranscriptionPort> = meeting.clone();
        std::sync::Arc::new(MeetingTranscriptionCoordinator::new(raw))
    });
    let mut state = match &meeting_transcription_coordinator {
        Some(coordinator) => state.with_meeting_transcription_port(coordinator.clone()),
        None => state,
    };
    startup.emit(StartupStage::MeetingRecovery);
    // A failed Meeting store degrades only Meeting. Recovery requires an explicit host approval,
    // after which the complete Meeting directory is retained together and rebuilt.
    let meeting_root = meeting_root_from_selected_channel(&options.selected_channel_dir);
    let meeting_artifacts = vec![meeting_root.clone()];
    let open_meeting = || {
        MeetingRuntime::initialize(
            meeting_root.clone(),
            service.command_port(),
            ConversationWorkspaceStore::new(options.conversation_workspace_root.clone()),
            meeting_transcription_coordinator.clone(),
            service.telemetry(),
            state.clone(),
        )
    };
    let meeting_recovery_approved = local_store_recovery_approved("meeting");
    let meeting_open = if meeting_recovery_approved {
        escape::open_or_quarantine_if(
            &data_root,
            "meeting",
            &meeting_artifacts,
            open_meeting,
            |error| meeting_upgrade_block(error).is_none(),
        )
    } else {
        open_meeting().map(|runtime| (runtime, None))
    };
    match classify_optional_store_open(meeting_recovery_approved, meeting_open) {
        OptionalStoreOpen::Opened((runtime, quarantined)) => {
            record_opened_store(
                &data_root,
                "meeting",
                &meeting_root.join("meeting-v1.sqlite3"),
            );
            quarantined_stores.extend(quarantined);
            service.meeting_runtime = Some(runtime);
        }
        OptionalStoreOpen::RecoveryFailed(error) => {
            record_store_failure(
                &data_root,
                "meeting",
                &meeting_artifacts,
                &meeting_root.join("meeting-v1.sqlite3"),
                meeting_upgrade_block(&error),
            );
            return Err(service.rollback_startup(error.into()).await);
        }
        OptionalStoreOpen::Unavailable(error) => {
            record_store_failure(
                &data_root,
                "meeting",
                &meeting_artifacts,
                &meeting_root.join("meeting-v1.sqlite3"),
                meeting_upgrade_block(&error),
            );
            tracing::warn!(
                code = "meeting_storage_unavailable",
                internal_error = ?error,
                "meetings are unavailable because meeting storage could not be opened"
            );
        }
    }
    if let Some(meeting_runtime) = service.meeting_runtime.as_mut() {
        meeting_runtime.start_recovery();
        state = state.with_meeting(meeting_runtime.api());
    }
    let active_local_account_id = service
        .active_account_id()
        .unwrap_or(DEFAULT_LOCAL_ACCOUNT_ID)
        .to_owned();
    state = state.with_local_profile_port(Arc::new(LocalBackendLocalProfilePort::new(
        data_root.clone(),
        meeting_root.clone(),
        active_local_account_id,
    )));
    // Open-source local edition: Selected Channel, Research Repository, Transfer Station,
    // Automations, and Update Readiness are intentionally disabled.
    // Startup is past every local store, so the customer can now be told which data was moved
    // aside and where to retrieve it.
    escape::try_record_quarantine(&data_root, &quarantined_stores);
    // The event bridge forwards runtime updates into the journal regardless of
    // transport, so it can start before the renderer-facing server is chosen.
    let event_bridge = EventBridge::spawn_with_owner_guard(
        service.runtime().clone(),
        state.clone(),
        service.command_port(),
    );
    service.install_event_bridge(event_bridge);

    let serve_result = match options.transport {
        Transport::Tcp => {
            let server = match LoopbackServer::bind(state.clone()).await {
                Ok(server) => server,
                Err(error) => {
                    let primary = error.into();
                    return Err(service.rollback_startup(primary).await);
                }
            };
            let bootstrap = SidecarBootstrap {
                api_version: API_VERSION.to_owned(),
                address: server.addr(),
                service_instance_id,
                capability_token,
            };
            if let Err(error) = write_bootstrap(&bootstrap) {
                return Err(service.rollback_startup(error).await);
            }
            startup.emit(StartupStage::Ready);
            server
                .serve_until(wait_for_shutdown(options.shutdown_on_stdin_eof))
                .await
        }
        Transport::Stdio => {
            let bootstrap = StdioBootstrap {
                api_version: API_VERSION.to_owned(),
                service_instance_id,
                capability_token,
                desktop_host_capability_token: match desktop_host_capability_token {
                    Some(token) => token,
                    None => {
                        return Err(service
                            .rollback_startup(ServeError::DesktopHostCapability)
                            .await);
                    }
                },
            };
            startup.emit(StartupStage::Ready);
            // stdin carries JSON-RPC frames; EOF (broker closed the pipe) shuts
            // the core down, so shutdown_on_stdin_eof is implicit here.
            serve_stdio(
                state,
                bootstrap,
                runtime_diagnostics,
                runtime_diagnostic_export,
            )
            .await
        }
    };
    finish_transport_shutdown("normal", serve_result, service.shutdown().await)
}

#[cfg(feature = "mock-product-account")]
async fn serve_local_only_mock_product_account(
    service: ServeResources,
    state: ApiState,
    service_instance_id: String,
    capability_token: String,
    desktop_host_capability_token: Option<String>,
    runtime_diagnostics: Option<tokio::sync::mpsc::Receiver<StdioDiagnosticRelayEvent>>,
    runtime_diagnostic_export: Option<tokio::sync::mpsc::Sender<String>>,
    startup: &StartupProgress,
) -> Result<(), ServeError> {
    let bootstrap = StdioBootstrap {
        api_version: API_VERSION.to_owned(),
        service_instance_id,
        capability_token,
        desktop_host_capability_token: match desktop_host_capability_token {
            Some(token) => token,
            None => {
                return Err(service
                    .rollback_startup(ServeError::DesktopHostCapability)
                    .await);
            }
        },
    };
    startup.emit(StartupStage::Ready);
    let serve_result = serve_stdio(
        state,
        bootstrap,
        runtime_diagnostics,
        runtime_diagnostic_export,
    )
    .await;
    finish_transport_shutdown("mock", serve_result, service.shutdown().await)
}

#[allow(
    clippy::too_many_arguments,
    reason = "degraded startup keeps transport, authority, diagnostics, and resource owners explicit"
)]
async fn serve_degraded_account_authority(
    mut service: ServeResources,
    state: ApiState,
    transport: Transport,
    shutdown_on_stdin_eof: bool,
    service_instance_id: String,
    capability_token: String,
    desktop_host_capability_token: Option<String>,
    runtime_diagnostics: Option<tokio::sync::mpsc::Receiver<StdioDiagnosticRelayEvent>>,
    runtime_diagnostic_export: Option<tokio::sync::mpsc::Sender<String>>,
    startup: &StartupProgress,
) -> Result<(), ServeError> {
    let event_bridge = EventBridge::spawn_with_owner_guard(
        service.runtime().clone(),
        state.clone(),
        service.command_port(),
    );
    service.install_event_bridge(event_bridge);
    let serve_result = match transport {
        Transport::Tcp => {
            let server = match LoopbackServer::bind(state).await {
                Ok(server) => server,
                Err(error) => {
                    let primary = error.into();
                    return Err(service.rollback_startup(primary).await);
                }
            };
            let bootstrap = SidecarBootstrap {
                api_version: API_VERSION.to_owned(),
                address: server.addr(),
                service_instance_id,
                capability_token,
            };
            if let Err(error) = write_bootstrap(&bootstrap) {
                return Err(service.rollback_startup(error).await);
            }
            startup.emit(StartupStage::Ready);
            server
                .serve_until(wait_for_shutdown(shutdown_on_stdin_eof))
                .await
        }
        Transport::Stdio => {
            let bootstrap = StdioBootstrap {
                api_version: API_VERSION.to_owned(),
                service_instance_id,
                capability_token,
                desktop_host_capability_token: match desktop_host_capability_token {
                    Some(token) => token,
                    None => {
                        return Err(service
                            .rollback_startup(ServeError::DesktopHostCapability)
                            .await);
                    }
                },
            };
            startup.emit(StartupStage::Ready);
            serve_stdio(
                state,
                bootstrap,
                runtime_diagnostics,
                runtime_diagnostic_export,
            )
            .await
        }
    };
    finish_transport_shutdown("degraded", serve_result, service.shutdown().await)
}

fn finish_transport_shutdown(
    composition: &'static str,
    transport: std::io::Result<()>,
    shutdown: Result<(), ServiceError>,
) -> Result<(), ServeError> {
    match (transport, shutdown) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(primary), Ok(())) => Err(ServeError::Io(primary)),
        (Ok(()), Err(cleanup)) => Err(ServeError::Service(cleanup)),
        (Err(primary), Err(cleanup)) => {
            // A transport failure explains why serving stopped, but failed process cleanup leaves
            // ownership unresolved. Keep the primary cause in diagnostics and return cleanup as
            // fatal so no caller can interpret this generation as fully released.
            tracing::error!(
                code = "local_backend_transport_cleanup_failed",
                composition,
                primary_error = %primary,
                cleanup_error = %cleanup,
                process_ownership = "unknown",
                "Local Backend transport and process cleanup both failed"
            );
            Err(ServeError::Service(cleanup))
        }
    }
}

const LOCAL_STORE_RECOVERY_APPROVAL_ENV: &str = "CATALYST_LOCAL_STORE_RECOVERY_APPROVAL";

fn local_store_recovery_approved(domain: &str) -> bool {
    std::env::var(LOCAL_STORE_RECOVERY_APPROVAL_ENV).as_deref() == Ok(domain)
}

#[derive(Debug, Eq, PartialEq)]
enum OptionalStoreOpen<T, E> {
    Opened(T),
    Unavailable(E),
    RecoveryFailed(E),
}

fn classify_optional_store_open<T, E>(
    recovery_approved: bool,
    result: Result<T, E>,
) -> OptionalStoreOpen<T, E> {
    match result {
        Ok(value) => OptionalStoreOpen::Opened(value),
        Err(error) if recovery_approved => OptionalStoreOpen::RecoveryFailed(error),
        Err(error) => OptionalStoreOpen::Unavailable(error),
    }
}

#[derive(Clone, Copy)]
enum UpgradeBlock {
    SchemaTooNew(i64),
    BackupUnavailable,
}

fn meeting_upgrade_block(error: &MeetingRuntimeError) -> Option<UpgradeBlock> {
    match error {
        MeetingRuntimeError::Domain(catalyst_meeting::MeetingError::SchemaTooNew(version)) => {
            Some(UpgradeBlock::SchemaTooNew(*version))
        }
        MeetingRuntimeError::Domain(catalyst_meeting::MeetingError::Migration(error)) => {
            migration_upgrade_block(error)
        }
        _ => None,
    }
}

fn migration_upgrade_block(error: &migration_support::MigrationError) -> Option<UpgradeBlock> {
    match error {
        migration_support::MigrationError::IntegrityCheckFailed => None,
        _ => Some(UpgradeBlock::BackupUnavailable),
    }
}

fn record_opened_store(data_root: &Path, domain: &str, database: &Path) {
    let version =
        rusqlite::Connection::open_with_flags(database, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .and_then(|connection| {
                connection.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            });
    match version {
        Ok(version) => migration_support::envelope::try_update_manifest(
            data_root,
            domain,
            version,
            migration_support::manifest::DatabaseState::Ready,
        ),
        Err(error) => {
            tracing::warn!(domain, error = %error, "opened store status could not be read")
        }
    }
}

fn record_store_failure(
    data_root: &Path,
    domain: &str,
    artifacts: &[PathBuf],
    database: &Path,
    blocked: Option<UpgradeBlock>,
) {
    let Some(blocked) = blocked else {
        report_local_store_recovery_required(domain);
        escape::try_record_unavailable(data_root, domain, artifacts);
        return;
    };
    let (version, reason) = match blocked {
        UpgradeBlock::SchemaTooNew(version) => (
            version,
            "当前版本不能安全理解此数据格式，请使用兼容版本或联系技术支持。",
        ),
        UpgradeBlock::BackupUnavailable => {
            let version = rusqlite::Connection::open_with_flags(
                database,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .and_then(|connection| {
                connection.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            })
            .unwrap_or(0);
            (
                version,
                "升级前备份未完成，请检查存储空间与访问权限后重试。",
            )
        }
    };
    // This advisory status informs the UI; the typed opener error above is the recovery gate.
    let result = migration_support::manifest::update_manifest(
        data_root,
        env!("CARGO_PKG_VERSION"),
        |manifest| {
            manifest.set_database(
                domain,
                version,
                migration_support::manifest::DatabaseState::Unavailable,
                Some(format!(
                    "数据升级已停止：{reason}原数据保留，不能通过重建空白模块完成升级。"
                )),
            );
        },
    );
    if let Err(error) = result {
        tracing::warn!(domain, error = %error, "blocked data upgrade status could not be recorded");
    }
}

fn report_local_store_recovery_required(domain: &str) {
    eprintln!("CATALYST_LOCAL_STORE_RECOVERY_REQUIRED:{domain}");
}

/// Return the JSON store file plus the `.previous` copy kept for interrupted-write recovery, which
/// must be quarantined together so the retried open starts from a clean slate.
fn json_store_artifacts(path: &std::path::Path) -> Vec<PathBuf> {
    vec![path.to_path_buf(), path.with_extension("json.previous")]
}

fn usage_database_from_settings(settings_file: &std::path::Path) -> PathBuf {
    settings_file.with_file_name("model-usage-v1.sqlite3")
}

fn account_authority_file_from_settings(settings_file: &std::path::Path) -> PathBuf {
    settings_file.with_file_name("product-account-authority-v1.json")
}

#[cfg(feature = "mock-product-account")]
fn mock_product_account_data_root_is_isolated(settings_file: &Path) -> bool {
    let Some(root) = settings_file.parent() else {
        return false;
    };
    let Ok(metadata) = std::fs::symlink_metadata(root) else {
        return false;
    };
    metadata.is_dir()
        && !metadata.file_type().is_symlink()
        && (root
            .file_name()
            .is_some_and(|name| name == "mock-product-account")
            || root.join(".catalyst-e2e-temporary-root.json").is_file())
}

fn projection_cache_from_selected_channel(selected_channel_dir: &std::path::Path) -> PathBuf {
    selected_channel_dir.with_file_name("conversation-projections-v1")
}

fn meeting_transcription_root_from_selected_channel(
    selected_channel_dir: &std::path::Path,
) -> PathBuf {
    selected_channel_dir.with_file_name("meeting-transcriptions-v1")
}

fn write_bootstrap(bootstrap: &SidecarBootstrap) -> Result<(), ServeError> {
    let mut stdout = std::io::stdout().lock();
    serde_json::to_writer(&mut stdout, bootstrap)?;
    stdout.write_all(b"\n")?;
    stdout.flush()?;
    Ok(())
}

async fn wait_for_shutdown(shutdown_on_stdin_eof: bool) {
    if !shutdown_on_stdin_eof {
        let _ = tokio::signal::ctrl_c().await;
        return;
    }
    // Managed mode: the desktop shell owns this process through stdin. Child
    // tooling terminates its own subprocesses with console-group Ctrl+C
    // broadcasts that also reach this process, so only stdin EOF may shut the
    // core down. The Ctrl+C listener must stay installed: without a handler,
    // Windows' default one terminates the process outright.
    let mut stdin = tokio::io::stdin();
    let mut byte = [0_u8; 1];
    loop {
        tokio::select! {
            signal = tokio::signal::ctrl_c() => {
                if signal.is_err() {
                    return;
                }
                eprintln!("ignoring console ctrl_c broadcast");
            }
            read = stdin.read(&mut byte) => match read {
                Ok(0) => {
                    eprintln!("shutdown trigger: stdin_eof");
                    return;
                }
                Err(error) => {
                    eprintln!("shutdown trigger: stdin_error {error}");
                    return;
                }
                Ok(_) => {}
            }
        }
    }
}

#[derive(Debug, Error)]
pub enum ServeError {
    #[error("failed to generate local API capability")]
    Random(#[from] getrandom::Error),
    #[error("desktop host capability is unavailable")]
    DesktopHostCapability,
    #[error("core runtime failed")]
    Service(#[from] ServiceError),
    #[error("account owner registry failed")]
    AccountOwnerRegistry(#[from] AccountOwnerRegistryError),
    #[error("meeting runtime failed")]
    Meeting(#[from] MeetingRuntimeError),
    #[error("local API transport failed")]
    Io(#[from] std::io::Error),
    #[error("bootstrap serialization failed")]
    Serialization(#[from] serde_json::Error),
    #[error("settings service failed")]
    Settings(#[from] catalyst_local_api::SettingsPortError),
    #[error("todo service failed")]
    Todos(#[from] catalyst_local_api::TodoPortError),
    #[cfg(feature = "mock-product-account")]
    #[error("mock Product Account authority requires the desktop stdio transport")]
    MockProductAccountTransport,
    #[cfg(feature = "mock-product-account")]
    #[error("mock Product Account authority requires an isolated development or E2E data root")]
    MockProductAccountDataRoot,
}

impl ServeError {
    pub fn exit_code(&self) -> i32 {
        match self {
            Self::Random(_)
            | Self::DesktopHostCapability
            | Self::Serialization(_)
            | Self::Settings(_)
            | Self::Todos(_) => 2,
            #[cfg(feature = "mock-product-account")]
            Self::MockProductAccountTransport => 2,
            #[cfg(feature = "mock-product-account")]
            Self::MockProductAccountDataRoot => 2,
            Self::Service(_) | Self::AccountOwnerRegistry(_) | Self::Meeting(_) => 3,
            Self::Io(_) => 4,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    #[cfg(feature = "mock-product-account")]
    use super::mock_product_account_data_root_is_isolated;
    use super::{
        OptionalStoreOpen, SERVE_SHUTDOWN_ORDER, ServeError, ServeShutdownPhase,
        account_authority_file_from_settings, classify_optional_store_open, degraded_owner_mount,
        finish_transport_shutdown, meeting_transcription_root_from_selected_channel,
        projection_cache_from_selected_channel, usage_database_from_settings,
    };

    #[test]
    fn composition_shutdown_is_dependency_reverse() {
        assert_eq!(
            SERVE_SHUTDOWN_ORDER,
            [
                ServeShutdownPhase::EventBridge,
                ServeShutdownPhase::MeetingRuntime,
                ServeShutdownPhase::MeetingTranscription,
                ServeShutdownPhase::RuntimeDiagnostics,
                ServeShutdownPhase::Service,
            ]
        );
    }

    #[test]
    fn approved_optional_store_failure_is_fatal_while_normal_failure_degrades() {
        assert_eq!(
            classify_optional_store_open(true, Err::<(), _>("failed")),
            OptionalStoreOpen::RecoveryFailed("failed")
        );
        assert_eq!(
            classify_optional_store_open(false, Err::<(), _>("failed")),
            OptionalStoreOpen::Unavailable("failed")
        );
    }

    #[test]
    fn opened_nested_store_clears_previous_central_upgrade_failure() {
        let root = tempfile::tempdir().unwrap();
        let nested = root.path().join("meetings");
        std::fs::create_dir(&nested).unwrap();
        let database = nested.join("meeting-v1.sqlite3");
        let connection = rusqlite::Connection::open(&database).unwrap();
        connection.execute_batch("CREATE TABLE retained_content(value TEXT); INSERT INTO retained_content VALUES ('keep'); PRAGMA user_version=5;").unwrap();
        super::record_store_failure(
            root.path(),
            "meeting",
            std::slice::from_ref(&nested),
            &database,
            Some(super::UpgradeBlock::BackupUnavailable),
        );
        super::record_opened_store(root.path(), "meeting", &database);
        let manifest = migration_support::manifest::read_manifest(root.path())
            .unwrap()
            .unwrap();
        assert_eq!(
            manifest.databases["meeting"].status,
            migration_support::manifest::DatabaseState::Ready
        );
        assert_eq!(manifest.databases["meeting"].version, 5);
        assert!(manifest.databases["meeting"].reason.is_none());
        assert_eq!(
            connection
                .query_row("SELECT value FROM retained_content", [], |row| row
                    .get::<_, String>(0))
                .unwrap(),
            "keep"
        );
        assert!(
            super::migration_upgrade_block(
                &migration_support::MigrationError::IntegrityCheckFailed
            )
            .is_none()
        );
    }

    fn assert_cleanup_failure_wins(composition: &'static str) {
        let error = finish_transport_shutdown(
            composition,
            Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "transport primary",
            )),
            Err(crate::ServiceError::ProductAccountServiceUnavailable),
        )
        .unwrap_err();

        assert!(matches!(
            &error,
            ServeError::Service(crate::ServiceError::ProductAccountServiceUnavailable)
        ));
        assert_eq!(error.exit_code(), 3);
    }

    #[test]
    fn normal_transport_cleanup_failure_keeps_process_ownership_failure_primary() {
        assert_cleanup_failure_wins("normal");
    }

    #[cfg(feature = "mock-product-account")]
    #[test]
    fn mock_transport_cleanup_failure_keeps_process_ownership_failure_primary() {
        assert_cleanup_failure_wins("mock");
    }

    #[test]
    fn degraded_transport_cleanup_failure_keeps_process_ownership_failure_primary() {
        assert_cleanup_failure_wins("degraded");
    }

    #[test]
    fn signed_out_degraded_startup_does_not_require_an_owner_registry() {
        assert_eq!(degraded_owner_mount(None, None).unwrap(), None);
        assert!(degraded_owner_mount(None, Some("account-a")).is_err());
    }

    #[test]
    fn model_usage_outbox_stays_beside_settings() {
        assert_eq!(
            usage_database_from_settings(Path::new("/app/data/settings-v1.json")),
            Path::new("/app/data/model-usage-v1.sqlite3")
        );
    }

    #[test]
    fn product_account_authority_stays_beside_settings() {
        assert_eq!(
            account_authority_file_from_settings(Path::new("/app/data/settings-v1.json")),
            Path::new("/app/data/product-account-authority-v1.json")
        );
    }

    #[test]
    fn projection_cache_stays_beside_the_isolated_selected_channel_directory() {
        assert_eq!(
            projection_cache_from_selected_channel(Path::new(
                "/app/codex-home/development/worktree/runtime/selected-channel",
            )),
            Path::new("/app/codex-home/development/worktree/runtime/conversation-projections-v1",)
        );
    }

    #[test]
    fn meeting_transcriptions_stay_beside_the_isolated_selected_channel_directory() {
        assert_eq!(
            meeting_transcription_root_from_selected_channel(Path::new(
                "/app/codex-home/development/worktree/runtime/selected-channel",
            )),
            Path::new("/app/codex-home/development/worktree/runtime/meeting-transcriptions-v1",)
        );
    }

    #[cfg(feature = "mock-product-account")]
    #[test]
    fn mock_product_account_rejects_an_ordinary_product_data_root() {
        let directory = tempfile::tempdir().unwrap();
        let product = directory.path().join("catalyst_agent");
        let development = directory.path().join("mock-product-account");
        let e2e = directory.path().join("data");
        std::fs::create_dir_all(&product).unwrap();
        std::fs::create_dir_all(&development).unwrap();
        std::fs::create_dir_all(&e2e).unwrap();
        std::fs::write(e2e.join(".catalyst-e2e-temporary-root.json"), b"{}\n").unwrap();

        assert!(!mock_product_account_data_root_is_isolated(
            &product.join("settings-v1.json")
        ));
        assert!(mock_product_account_data_root_is_isolated(
            &development.join("settings-v1.json")
        ));
        assert!(mock_product_account_data_root_is_isolated(
            &e2e.join("settings-v1.json")
        ));
    }
}

fn degraded_owner_mount<'a>(
    data_root: Option<&'a Path>,
    account_id: Option<&'a str>,
) -> Result<Option<(&'a Path, &'a str)>, AccountOwnerRegistryError> {
    let Some(account_id) = account_id else {
        return Ok(None);
    };
    let data_root = data_root.ok_or(AccountOwnerRegistryError::InvalidInput)?;
    Ok(Some((data_root, account_id)))
}
